import { IdentityNotificationCause } from '@/entities/IIdentityNotification';
import { inSequence } from '@/db/in-sequence';
import { memeCollaborationsService } from '@/meme-collaborations/meme-collaborations.service';
import {
  recordWebSocketEvent,
  recordWebSocketEvents
} from '@/websocket-outbox/outbox.db';
import {
  movingWaveRefusal,
  WAVES_FROZEN_POLL_MESSAGE
} from '@/waves-freeze/waves-freeze';
import {
  assertDecisionWritable,
  assertEntriesWritable,
  isWaveFrozen
} from '@/waves-freeze/waves-freeze-scope';
import {
  withLegacyPrimaryMutation,
  readLegacyMutationSource
} from '@/competitions/legacy-competition-mutation';
import { dropsDb, DropsDb } from './drops.db';
import { Time, Timer } from '../time';
import { ConnectionWrapper } from '../sql-executor';
import { DeleteDropModel } from './delete-drop.model';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '../exceptions';
import {
  reactionsService,
  ReactionsService
} from '../api-serverless/src/drops/reactions.service';
import {
  dropVotingService,
  DropVotingService
} from '../api-serverless/src/drops/drop-voting.service';
import {
  dropBookmarksDb,
  DropBookmarksDb
} from '../api-serverless/src/drops/drop-bookmarks.db';
import {
  CurationsDb,
  curationsDb
} from '../api-serverless/src/curations/curations.db';
import { userGroupsService } from '../api-serverless/src/community-members/user-groups.service';
import { WaveEntity } from '../entities/IWave';
import { DropEntity, DropType } from '../entities/IDrop';
import { identityFetcher } from '../api-serverless/src/identities/identity.fetcher';
import {
  artCurationTokenWatchService,
  ArtCurationTokenWatchService
} from '@/art-curation/art-curation-token-watch.service';
import { attachmentsDb, AttachmentsDb } from '@/attachments/attachments.db';
import {
  dropPollsDb,
  DropPollsDb
} from '@/api-serverless/src/drops/drop-polls.db';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';
import {
  waveDropMetricsRefreshService,
  WaveDropMetricsDirtyRefreshReason
} from '@/drops/wave-drop-metrics-refresh.service';
import {
  wavesApiDb,
  WavesApiDb
} from '@/api-serverless/src/waves/waves.api.db';
import { RequestContext } from '@/request.context';
import {
  CompetitionEntryDropHooks,
  competitionEntryDropHooks
} from '@/competitions/competition-entry-drop-hooks';
import {
  chatHistoryPurgeDb,
  ChatHistoryPurgeDb,
  ChatHistoryPurgeScope
} from '@/drops/chat-history-purge.db';
import { canDeleteRepliesInWave } from '@/waves/wave-chat-replies.helpers';
import { invalidateWaveUnreadCacheForWaveAfterCommit } from '@/api/waves/wave-unread-cache';
import { invalidateWaveOverviewStaticCacheForDropsAfterCommit } from '@/api/waves/wave-overview-static-cache';

/** The notifications an entry content edit removes: about removed state. */
const ENTRY_CONTENT_EDIT_CLEARED_CAUSES: readonly IdentityNotificationCause[] =
  [
    IdentityNotificationCause.DROP_REACTED,
    IdentityNotificationCause.DROP_VOTED
  ];

export class DeleteDropUseCase {
  public constructor(
    private readonly reactionsService: ReactionsService,
    _dropVotingService: DropVotingService,
    private readonly dropsDb: DropsDb,
    private readonly dropBookmarksDb: DropBookmarksDb,
    private readonly curationsDb: CurationsDb,
    private readonly artCurationTokenWatchService: ArtCurationTokenWatchService,
    private readonly attachmentsDb: AttachmentsDb,
    private readonly dropPollsDb: DropPollsDb,
    private readonly wavesApiDb: WavesApiDb,
    private readonly purgeDb: ChatHistoryPurgeDb = chatHistoryPurgeDb,
    private readonly entryHooks: CompetitionEntryDropHooks = competitionEntryDropHooks
  ) {}

  private async resolveDeleterId(
    model: DeleteDropModel,
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<string | undefined> {
    const deleterId = model.deleter_id;
    if (model.deletion_purpose === 'SYSTEM_DELETE' || deleterId) {
      return deleterId;
    }

    const deleterIdentity = model.deleter_identity;
    if (!deleterIdentity) {
      throw new BadRequestException(`deleter_identity is required`);
    }
    const resolvedDeleterIdentity =
      await identityFetcher.getProfileIdByIdentityKey(
        {
          identityKey: deleterIdentity
        },
        { timer, connection }
      );
    if (!resolvedDeleterIdentity) {
      throw new NotFoundException(`${deleterIdentity} doesn't have a profile`);
    }
    return resolvedDeleterIdentity;
  }

  private async findCurrentDmReaderIds(
    wave: WaveEntity,
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<string[]> {
    if (!wave.chat_group_id) {
      return [];
    }
    const readerIds = await userGroupsService.findIdentitiesInGroups(
      [wave.chat_group_id],
      { timer, connection }
    );
    const visibilityGroupIds = [wave.visibility_group_id].filter(
      (groupId): groupId is string => groupId !== null
    );
    if (wave.parent_wave_id) {
      const parentWave = await this.wavesApiDb.findWaveById(
        wave.parent_wave_id,
        connection
      );
      if (!parentWave) {
        return [];
      }
      if (parentWave.visibility_group_id) {
        visibilityGroupIds.push(parentWave.visibility_group_id);
      }
    }
    let eligibleReaderIds = new Set(readerIds);
    for (const groupId of Array.from(new Set(visibilityGroupIds))) {
      const groupReaderIds = await userGroupsService.findIdentitiesInGroups(
        [groupId],
        { timer, connection }
      );
      const groupReaderIdSet = new Set(groupReaderIds);
      eligibleReaderIds = new Set(
        Array.from(eligibleReaderIds).filter((readerId) =>
          groupReaderIdSet.has(readerId)
        )
      );
    }
    return Array.from(eligibleReaderIds);
  }

  public async executeChatHistoryBatch(
    scope: ChatHistoryPurgeScope,
    drops: DropEntity[],
    wave: WaveEntity,
    ctx: RequestContext & { connection: ConnectionWrapper<unknown> }
  ): Promise<string[]> {
    if (!drops.length) return [];
    if (
      drops.some(
        (drop) =>
          drop.wave_id !== scope.waveId ||
          drop.author_id !== scope.authorId ||
          drop.drop_type !== 'CHAT' ||
          drop.serial_no > scope.cutoffSerialNo ||
          drop.id === wave.description_drop_id
      )
    ) {
      throw new Error('Invalid chat history purge batch');
    }
    // Purging deletes the drops' polls. While waves are frozen the batch of a
    // moving wave is chosen without poll drops; check again under the poll
    // rows' locks, in case the freeze started since. Direct messages and
    // staying waves purge polls as usual.
    if (
      !wave.is_direct_message &&
      (await isWaveFrozen(wave.id, ctx)) &&
      (
        await this.dropPollsDb.findDropIdsWithPollForUpdate(
          drops.map((drop) => drop.id),
          ctx
        )
      ).length
    )
      throw movingWaveRefusal(WAVES_FROZEN_POLL_MESSAGE);
    await this.purgeDb.deleteBatch(
      scope,
      drops.map((drop) => drop.id),
      ctx
    );
    // The description drop is never in a purge batch, so only unread moves.
    await invalidateWaveUnreadCacheForWaveAfterCommit(wave.id, ctx.connection);
    await waveDropMetricsRefreshService.markWaveDropMetricsDirtyBestEffort(
      [wave.id],
      WaveDropMetricsDirtyRefreshReason.DROP_DELETED,
      ctx
    );
    await waveScoreService.markWaveScoresDirtyBestEffort(
      [wave.id],
      WaveScoreDirtyRefreshReason.DROP_DELETED,
      ctx
    );
    await recordWebSocketEvents(
      drops.map((drop) => ({
        type: 'drop-delete',
        dropId: drop.id,
        waveId: drop.wave_id,
        serialNo: drop.serial_no
      })),
      ctx
    );
    if (!wave.is_direct_message) return [];
    const readerIds = await this.findCurrentDmReaderIds(wave, ctx);
    return this.wavesApiDb.incrementDmUnreadStateVersionsForWaveReaders(
      { waveId: wave.id, readerIds },
      ctx
    );
  }

  public async execute(
    model: DeleteDropModel,
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<{
    id: string;
    visibility_group_id: string | null;
    serial_no: number;
    wave_id: string;
    dm_unread_recipient_ids: string[];
  } | null> {
    const isBackendDelete = model.deletion_purpose === 'SYSTEM_DELETE';
    const isPermanentDelete = model.deletion_purpose !== 'UPDATE';
    const deleterId = await this.resolveDeleterId(model, {
      timer,
      connection
    });
    if (!isBackendDelete && !model.deleter_id) {
      return await this.execute(
        { ...model, deleter_id: deleterId },
        { timer, connection }
      );
    }
    if (!isBackendDelete && !deleterId) {
      throw new Error('Expected deleter_id to be resolved');
    }
    const resolvedDeleterId = deleterId ?? null;
    const ownershipDrop = await readLegacyMutationSource(() =>
      this.dropsDb.findDropById(model.drop_id, connection)
    );
    if (!ownershipDrop) return null;
    // Chat edits replace their rows through this cleanup path. The caller has
    // already checked entry memberships; permanent deletions stay fenced.
    // A native entry's content edit (a COMPETITION drop) runs under its own
    // decision lock, as its create does.
    const isEntryContentEdit =
      !isPermanentDelete && ownershipDrop.drop_type === DropType.COMPETITION;
    const withDropOwnershipMutation: typeof withLegacyPrimaryMutation =
      (!isPermanentDelete && ownershipDrop.drop_type === DropType.CHAT) ||
      isEntryContentEdit
        ? async (_waveId, _ctx, action) => action(null)
        : withLegacyPrimaryMutation;
    return withDropOwnershipMutation(
      ownershipDrop.wave_id,
      { timer, connection },
      async (originalPrimary) => {
        const dropId = model.drop_id;
        const nativeEntries = isPermanentDelete
          ? await this.entryHooks.lockForDelete(dropId, { timer, connection })
          : [];
        const current = await this.dropsDb.findDropById(dropId, connection);
        if (current === null) return null;
        const primaryEntry = nativeEntries.find(
          (entry) => entry.competition_id === originalPrimary?.id
        );
        const drop = !isPermanentDelete
          ? current
          : {
              ...current,
              drop_type:
                primaryEntry?.status === 'WINNER'
                  ? DropType.WINNER
                  : primaryEntry?.status === 'ACTIVE'
                    ? DropType.PARTICIPATORY
                    : nativeEntries.length
                      ? DropType.COMPETITION
                      : ownershipDrop.drop_type
            };
        const waveId = drop.wave_id;
        // Deleting an entry withdraws it, and editing one deletes its old
        // rows first: while waves move to the 6529 chain, entries of a moving
        // wave are held as they stood at the freeze. Checked here, after this
        // step's locks and before its writes, against each locked entry's own
        // decision (the Main Stage's pass when the freeze keeps it running);
        // a legacy entry with no native row is checked by its wave. Chat
        // deletes and edits stay open, and so do the backend's own deletes
        // (SYSTEM_DELETE, today only the cleanup of duplicate identity
        // nominations).
        if (!isBackendDelete && drop.drop_type !== DropType.CHAT) {
          if (nativeEntries.length)
            await assertEntriesWritable(nativeEntries, { timer, connection });
          else
            await assertDecisionWritable(
              { wave_id: waveId },
              { timer, connection }
            );
        }
        const wave = await this.dropsDb.findWaveByIdOrNull(waveId, connection);
        if (!isBackendDelete) {
          if (!resolvedDeleterId) {
            throw new Error('Expected deleter_id to be resolved');
          }
          await this.assertDeleterIsAllowedToDeleteDrop({
            drop,
            deleterId: resolvedDeleterId,
            wave,
            model,
            timer
          });
        }
        if (wave?.description_drop_id === dropId && isPermanentDelete) {
          throw new BadRequestException('Cannot delete the description drop');
        }
        if (isPermanentDelete)
          await this.entryHooks.beforeDelete(
            drop,
            nativeEntries,
            isBackendDelete ? null : resolvedDeleterId,
            { timer, connection }
          );
        // Deleting or editing a drop deletes its poll, the poll's options and
        // their votes. Polls of a moving wave move to the 6529 chain with it,
        // so while frozen that is refused, under the poll row's lock and right
        // before the deletion, for a wave admin's delete too. Direct messages
        // and staying waves are not exported, and the backend's own deletes
        // (SYSTEM_DELETE, today only the cleanup of duplicate identity
        // nominations) stay open.
        // A message naming a poll made on the chain counts as having it
        // before the mirror shows the poll (src/drops/chain-poll-pointer.ts),
        // for an edit only: anyone who can post can name a poll, so a delete
        // of such a message goes through until the poll is linked, and the
        // poll then shows only if its maker names it again.
        if (
          !isBackendDelete &&
          !wave?.is_direct_message &&
          (await isWaveFrozen(waveId, { timer, connection })) &&
          ((await this.dropPollsDb.findPollByDropIdForUpdate(dropId, {
            timer,
            connection
          })) ||
            (!isPermanentDelete &&
              (await this.dropsDb.hasChainPollPointer(dropId, {
                timer,
                connection
              }))))
        )
          throw movingWaveRefusal(WAVES_FROZEN_POLL_MESSAGE);
        await inSequence([
          // An entry content edit keeps its collaboration: the collaboration
          // service checks the new artwork against collaborator consent.
          ...(isEntryContentEdit
            ? []
            : [
                () =>
                  memeCollaborationsService.closeDeleted(dropId, {
                    timer,
                    connection
                  })
              ]),
          () => this.dropsDb.deleteDropParts(dropId, { timer, connection }),
          () => this.dropsDb.deleteDropMentions(dropId, { timer, connection }),
          () =>
            this.dropsDb.deleteDropMentionedWaves(dropId, {
              timer,
              connection
            }),
          () =>
            this.dropsDb.deleteDropGroupMentions(dropId, { timer, connection }),
          () => this.dropsDb.deleteDropMedia(dropId, { timer, connection }),
          () =>
            this.attachmentsDb.deleteDropAttachments(dropId, {
              timer,
              connection
            }),
          () =>
            this.dropsDb.deleteDropReferencedNfts(dropId, {
              timer,
              connection
            }),
          () => this.dropsDb.deleteDropMetadata(dropId, { timer, connection }),
          () => this.dropsDb.deleteDropEntity(dropId, { timer, connection }),
          () =>
            this.reactionsService.deleteReactionsByDrop(dropId, {
              timer,
              connection
            }),
          () => this.dropPollsDb.deleteByDropId(dropId, { timer, connection }),
          () =>
            this.curationsDb.deleteDropCurationsByDropId(dropId, {
              timer,
              connection
            }),
          ...(isPermanentDelete
            ? [
                () =>
                  this.artCurationTokenWatchService.unregisterDrop(dropId, {
                    timer,
                    connection
                  })
              ]
            : []),
          () => this.dropsDb.deleteDropFeedItems(dropId, { timer, connection }),
          () =>
            this.dropsDb.deleteDropNotifications(
              dropId,
              { timer, connection },
              // An entry content edit removes only notices about state it
              // removes (reactions, votes). Collaboration invitations, artwork
              // alerts and mentions stay, with their pushes; the rewrite
              // notifies only newly mentioned people.
              isEntryContentEdit ? ENTRY_CONTENT_EDIT_CLEARED_CAUSES : undefined
            ),
          () =>
            this.dropsDb.deleteDropSubscriptions(dropId, { timer, connection }),
          () => this.dropBookmarksDb.deleteBookmarksByDropId(dropId, connection)
        ]);
        if (isPermanentDelete) {
          await this.dropsDb.applyDeletedDropMetricsDelta(drop, {
            timer,
            connection
          });
          await waveDropMetricsRefreshService.markWaveDropMetricsDirtyBestEffort(
            [drop.wave_id],
            WaveDropMetricsDirtyRefreshReason.DROP_DELETED,
            { timer, connection }
          );
          await waveScoreService.markWaveScoresDirtyBestEffort(
            [drop.wave_id],
            WaveScoreDirtyRefreshReason.DROP_DELETED,
            { timer, connection }
          );
          await this.dropsDb.insertDeletedDrop(
            {
              id: dropId,
              wave_id: waveId,
              author_id: drop.author_id,
              created_at: drop.created_at,
              deleted_at: Time.currentMillis()
            },
            { timer, connection }
          );
        }
        // Edits also delete (then re-insert): both cached unread summaries and
        // overviews built on this drop's content move once this commits.
        await Promise.all([
          invalidateWaveUnreadCacheForWaveAfterCommit(waveId, connection),
          invalidateWaveOverviewStaticCacheForDropsAfterCommit(
            [dropId],
            connection
          )
        ]);
        let dmUnreadRecipientIds: string[] = [];
        if (isPermanentDelete && wave?.is_direct_message === true) {
          const currentReaderIds = await this.findCurrentDmReaderIds(wave, {
            timer,
            connection
          });
          dmUnreadRecipientIds =
            await this.wavesApiDb.incrementDmUnreadStateVersionsForWaveReaders(
              { waveId, readerIds: currentReaderIds },
              { timer, connection }
            );
        }
        if (isPermanentDelete)
          await recordWebSocketEvent(
            {
              type: 'drop-delete',
              dropId,
              waveId: drop.wave_id,
              serialNo: drop.serial_no
            },
            { connection, timer }
          );
        return {
          id: dropId,
          serial_no: drop.serial_no,
          visibility_group_id: wave?.visibility_group_id ?? null,
          wave_id: drop.wave_id,
          dm_unread_recipient_ids: dmUnreadRecipientIds
        };
      }
    );
  }

  private async assertDeleterIsAllowedToDeleteDrop({
    drop,
    deleterId,
    wave,
    model,
    timer
  }: {
    drop: DropEntity;
    deleterId: string;
    wave: WaveEntity | null;
    model: DeleteDropModel;
    timer?: Timer;
  }) {
    if (drop.author_id === deleterId) {
      return;
    }
    if (model.deletion_purpose !== 'DELETE' || !wave) {
      throw new ForbiddenException('User is not allowed to delete this drop');
    }
    if (wave.admin_drop_deletion_enabled && wave.created_by === deleterId) {
      return;
    }
    const groupsUserIsEligibleIn =
      await userGroupsService.getGroupsUserIsEligibleFor(deleterId, timer);
    if (
      drop.reply_to_drop_id &&
      canDeleteRepliesInWave({
        wave,
        authenticatedProfileId: deleterId,
        groupIdsUserIsEligibleFor: groupsUserIsEligibleIn
      })
    ) {
      return;
    }
    const adminGroupId = wave.admin_group_id;
    if (
      !wave.admin_drop_deletion_enabled ||
      !adminGroupId ||
      !groupsUserIsEligibleIn.includes(adminGroupId)
    ) {
      throw new ForbiddenException('User is not allowed to delete this drop');
    }
  }
}

export const deleteDrop = new DeleteDropUseCase(
  reactionsService,
  dropVotingService,
  dropsDb,
  dropBookmarksDb,
  curationsDb,
  artCurationTokenWatchService,
  attachmentsDb,
  dropPollsDb,
  wavesApiDb
);
