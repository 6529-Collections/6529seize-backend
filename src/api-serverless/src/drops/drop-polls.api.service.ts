import { recordWebSocketEvent } from '@/websocket-outbox/outbox.db';
import { randomUUID } from 'node:crypto';
import { AuthenticationContext } from '@/auth-context';
import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import { dropsService, DropsApiService } from '@/api/drops/drops.api.service';
import {
  DropPollsDb,
  DropPollsOrderBy,
  DropPollState,
  dropPollsDb,
  isChainPollId
} from '@/api/drops/drop-polls.db';
import { ApiDropPollsPage } from '@/api/generated/models/ApiDropPollsPage';
import { ApiDropPollVotersPage } from '@/api/generated/models/ApiDropPollVotersPage';
import { ApiDropV2 } from '@/api/generated/models/ApiDropV2';
import { ApiIdentityOverview } from '@/api/generated/models/ApiIdentityOverview';
import {
  identityFetcher,
  IdentityFetcher
} from '@/api/identities/identity.fetcher';
import {
  assertWaveAndParentVisibleOrThrow,
  getGroupsUserIsEligibleForReadContext,
  getWaveReadContextProfileId
} from '@/api/waves/wave-access.helpers';
import { wavesApiDb, WavesApiDb } from '@/api/waves/waves.api.db';
import { DropType } from '@/entities/IDrop';
import { DropPollEntity, DropPollOptionEntity } from '@/entities/IDropPoll';
import { WaveEntity } from '@/entities/IWave';
import { assertWaveWritable } from '@/waves-freeze/waves-freeze-scope';
import { WavesOnChainException } from '@/waves-freeze/waves-freeze';
import { assertPollCreationOpen } from '@/waves-freeze/waves-chain-polls';
import {
  assertBallotNotClosedAtMove,
  movedPollsCloseAt,
  wavePollsCloseAt
} from '@/waves-freeze/waves-moved-polls';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { isWaveCreatorOrAdmin } from '@/waves/wave-admin.helpers';
import { dropsDb, DropsDb } from '@/drops/drops.db';
import { PageSortDirection } from '@/api/page-request';
import { RequestContext } from '@/request.context';
import { Time } from '@/time';
import {
  wsListenersNotifier,
  WsListenersNotifier
} from '@/api/ws/ws-listeners-notifier';
import { DROP_UPDATE_REASON_POLL_RESPONSE } from '@/api/ws/ws-message';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { userNotifier, UserNotifier } from '@/notifications/user.notifier';

type SelectedPollOption = {
  readonly option_no: number;
  readonly option_string: string;
};

export type CreateDropPollRequest = {
  readonly options: string[];
  readonly multichoice: boolean;
  readonly anonymous?: boolean;
  readonly only_droppers_can_respond?: boolean;
  readonly closing_time: number;
};

export type FindWavePollsRequest = {
  readonly wave_id: string;
  readonly page: number;
  readonly page_size: number;
  readonly sort_direction: PageSortDirection;
  readonly sort: DropPollsOrderBy;
  readonly state: DropPollState | null;
};

export class DropPollsApiService {
  constructor(
    private readonly dropPollsDb: DropPollsDb,
    private readonly dropsDb: DropsDb,
    private readonly wavesApiDb: WavesApiDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly identityFetcher: IdentityFetcher,
    private readonly dropsService: DropsApiService,
    private readonly wsListenersNotifier: WsListenersNotifier,
    private readonly userNotifier: UserNotifier
  ) {}

  public async createPollForDrop(
    {
      poll,
      dropId,
      waveId,
      authorId,
      dropType
    }: {
      readonly poll: CreateDropPollRequest | null | undefined;
      readonly dropId: string;
      readonly waveId: string;
      readonly authorId: string;
      readonly dropType: DropType;
    },
    ctx: RequestContext
  ): Promise<void> {
    if (!poll) {
      return;
    }
    // Polls move to the 6529 chain with their wave: none are made in a
    // moving wave once waves are frozen, nor from the switch-on until
    // 6529.io shows the chain's polls. A staying wave takes them.
    await assertPollCreationOpen(waveId, ctx);
    if (dropType !== DropType.CHAT) {
      throw new BadRequestException(`Polls can only be created on chat drops`);
    }
    if (poll.closing_time <= Time.currentMillis()) {
      throw new BadRequestException(`Poll closing_time must be in the future`);
    }
    const [wave, groupIdsUserIsEligibleFor] = await Promise.all([
      this.wavesApiDb.findById(waveId, ctx.connection),
      this.userGroupsService.getGroupsUserIsEligibleFor(authorId, ctx.timer)
    ]);
    if (!wave) {
      throw new BadRequestException(`Wave ${waveId} not found`);
    }
    if (
      !isWaveCreatorOrAdmin({
        authenticatedProfileId: authorId,
        wave,
        groupIdsUserIsEligibleFor
      })
    ) {
      throw new ForbiddenException(
        `Only wave creators and admins can create polls`
      );
    }
    if ((poll.only_droppers_can_respond ?? false) && !wave.chat_enabled) {
      throw new BadRequestException(
        `Poll responses can only be restricted to droppers when chat is enabled`
      );
    }
    // In the drop's transaction, after its writes and locks: the freeze or
    // the switch-on may have come meanwhile, so check again right before the
    // poll is made.
    await assertPollCreationOpen(waveId, ctx);
    await this.dropPollsDb.createPoll(
      {
        id: randomUUID(),
        wave_id: waveId,
        drop_id: dropId,
        closing_time: poll.closing_time,
        multichoice: poll.multichoice,
        anonymous: poll.anonymous ?? false,
        only_droppers_can_respond: poll.only_droppers_can_respond ?? false,
        options: poll.options.map((option, index) => ({
          option_no: index + 1,
          option_string: option.trim()
        }))
      },
      ctx
    );
  }

  public async findOptionVoters(
    {
      dropId,
      optionNo,
      page,
      pageSize
    }: {
      readonly dropId: string;
      readonly optionNo: number;
      readonly page: number;
      readonly pageSize: number;
    },
    ctx: RequestContext
  ): Promise<ApiDropPollVotersPage> {
    await this.findVisibleDropOrThrow(dropId, ctx);
    const poll = (await this.dropPollsDb.findPollsByDropIds([dropId], ctx))[
      dropId
    ];
    if (!poll) {
      throw new NotFoundException(`Drop ${dropId} does not have a poll`);
    }
    if (!poll.options.some((option) => option.option_no === optionNo)) {
      throw new NotFoundException(
        `Poll option ${optionNo} not found for drop ${dropId}`
      );
    }
    if (poll.anonymous) {
      throw new ForbiddenException(`Poll is anonymous`);
    }
    const offset = (page - 1) * pageSize;
    const [count, voterIds] = await Promise.all([
      this.dropPollsDb.countOptionVoters({ dropId, optionNo }, ctx),
      this.dropPollsDb.findOptionVoterIds(
        { dropId, optionNo, limit: pageSize, offset },
        ctx
      )
    ]);
    const votersById = voterIds.length
      ? await this.identityFetcher.getApiIdentityOverviewsByIds(voterIds, ctx)
      : {};
    return {
      count,
      page,
      next: count > page * pageSize,
      data: voterIds
        .map((voterId) => votersById[voterId])
        .filter((voter): voter is ApiIdentityOverview => voter !== undefined)
    };
  }

  public async vote(
    {
      dropId,
      voterId,
      options
    }: {
      readonly dropId: string;
      readonly voterId: string;
      readonly options: number[];
    },
    ctx: RequestContext
  ): Promise<ApiDropV2> {
    if (ctx.authenticationContext?.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxy is not allowed to vote in polls`);
    }
    const drop = await this.findVisibleDropOrThrow(dropId, {
      ...ctx,
      authenticationContext: AuthenticationContext.fromProfileId(voterId)
    });
    // From the switch-on, a poll still open at the freeze in a moved wave
    // closed at the freeze: said before the freeze's own refusal.
    await this.assertNotClosedAtMove(drop, ctx);
    // Poll votes in a moving wave are held while waves are frozen.
    await assertWaveWritable(drop.wave_id, ctx);
    const uniqueOptions = Array.from(new Set(options));
    if (uniqueOptions.length !== options.length) {
      throw new BadRequestException(`Poll options must be unique`);
    }
    if (!uniqueOptions.length) {
      throw new BadRequestException(`At least one poll option is required`);
    }
    const wave = await this.wavesApiDb.findById(drop.wave_id, ctx.connection);
    if (!wave) {
      throw new NotFoundException(`Wave ${drop.wave_id} not found`);
    }
    let selectedPollOptions: SelectedPollOption[] = [];
    let pollVoteChanged = false;
    let pollAnonymous = false;
    await this.dropPollsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const txCtx = { ...ctx, connection };
        const poll = await this.dropPollsDb.findPollByDropIdForUpdate(
          dropId,
          txCtx
        );
        if (!poll) {
          throw new NotFoundException(`Drop ${dropId} does not have a poll`);
        }
        if (poll.closing_time <= Time.currentMillis()) {
          throw new BadRequestException(`Poll is closed`);
        }
        // Only the mirror writes these ballots, even if the freeze is lifted.
        // Use the locked row so a separate lookup cannot race the mirror.
        if (isChainPollId(poll.id)) {
          throw new WavesOnChainException(
            'Vote in this poll on the 6529 Network.'
          );
        }
        if (!poll.multichoice && uniqueOptions.length > 1) {
          throw new BadRequestException(`Poll does not allow multiple options`);
        }
        await this.assertPollRespondentCanVote({
          poll,
          wave,
          voterId,
          ctx
        });
        pollAnonymous = poll.anonymous;
        const pollOptions = await this.dropPollsDb.findOptionsByPollId(
          poll.id,
          txCtx
        );
        const validOptionNos = new Set(
          pollOptions.map((option) => option.option_no)
        );
        const invalidOption = uniqueOptions.find(
          (optionNo) => !validOptionNos.has(optionNo)
        );
        if (invalidOption !== undefined) {
          throw new BadRequestException(
            `Poll option ${invalidOption} not found`
          );
        }
        selectedPollOptions = this.getSelectedPollOptions(
          pollOptions,
          uniqueOptions
        );
        // The poll row lock can wait past the freeze: check again here.
        await assertWaveWritable(drop.wave_id, txCtx);
        pollVoteChanged = await this.dropPollsDb.replaceVoterVotes(
          {
            pollId: poll.id,
            waveId: drop.wave_id,
            dropId,
            voterId,
            optionNos: uniqueOptions,
            voteTime: Time.currentMillis()
          },
          txCtx
        );
        if (pollVoteChanged)
          await recordWebSocketEvent(
            {
              type: 'drop',
              dropId,
              updateType: 'DROP_UPDATE',
              reason: DROP_UPDATE_REASON_POLL_RESPONSE
            },
            txCtx
          );
      }
    );
    if (pollVoteChanged) {
      if (!pollAnonymous) {
        await this.userNotifier.notifyOfDropPollVote(
          {
            voter_id: voterId,
            drop_id: dropId,
            drop_author_id: drop.author_id,
            poll_options: selectedPollOptions,
            wave_id: drop.wave_id
          },
          wave.visibility_group_id
        );
      }
      await giveReadReplicaTimeToCatchUp();
      const legacyDrop = await this.dropsService.findDropByIdOrThrow(
        { dropId, skipEligibilityCheck: true },
        ctx
      );
      await this.wsListenersNotifier.notifyAboutDropUpdate(legacyDrop, ctx, {
        reason: DROP_UPDATE_REASON_POLL_RESPONSE
      });
    }
    const dropsById = await this.dropsService.findDropsV2ByIds([dropId], ctx);
    const apiDrop = dropsById[dropId];
    if (!apiDrop) {
      throw new NotFoundException(`Drop ${dropId} not found`);
    }
    return apiDrop;
  }

  private async assertPollRespondentCanVote({
    poll,
    wave,
    voterId,
    ctx
  }: {
    readonly poll: DropPollEntity;
    readonly wave: WaveEntity;
    readonly voterId: string;
    readonly ctx: RequestContext;
  }): Promise<void> {
    if (!poll.only_droppers_can_respond) {
      return;
    }
    if (wave.chat_enabled && wave.chat_group_id === null) {
      return;
    }
    if (wave.created_by === voterId) {
      return;
    }
    const groupIdsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        voterId,
        ctx.timer
      );
    const userCanChatInGroup =
      wave.chat_enabled &&
      wave.chat_group_id !== null &&
      groupIdsUserIsEligibleFor.includes(wave.chat_group_id);
    const userCanManageWave = isWaveCreatorOrAdmin({
      authenticatedProfileId: voterId,
      wave,
      groupIdsUserIsEligibleFor
    });
    if (!userCanChatInGroup && !userCanManageWave) {
      throw new ForbiddenException(`Only wave chat participants can vote`);
    }
  }

  private getSelectedPollOptions(
    pollOptions: DropPollOptionEntity[],
    selectedOptionNos: number[]
  ): SelectedPollOption[] {
    const selectedOptionNoSet = new Set(selectedOptionNos);
    return pollOptions
      .filter((option) => selectedOptionNoSet.has(option.option_no))
      .map((option) => ({
        option_no: option.option_no,
        option_string: option.option_string
      }));
  }

  public async findWavePolls(
    request: FindWavePollsRequest,
    ctx: RequestContext
  ): Promise<ApiDropPollsPage> {
    const groupsUserIsEligibleFor = await getGroupsUserIsEligibleForReadContext(
      this.userGroupsService,
      ctx
    );
    const wave = await this.wavesApiDb.findWaveById(
      request.wave_id,
      ctx.connection
    );
    await assertWaveAndParentVisibleOrThrow({
      wave,
      groupsUserIsEligibleFor,
      message: `Wave ${request.wave_id} not found`,
      wavesApiDb: this.wavesApiDb,
      ctx
    });
    const now = Time.currentMillis();
    const offset = (request.page - 1) * request.page_size;
    // In a moved wave from the switch-on, polls still open at the freeze
    // count and sort as closed at it; otherwise the reads are as before.
    const closesAt = await wavePollsCloseAt(request.wave_id, ctx);
    const closing = closesAt === null ? {} : { closesAt };
    const [count, openUnanswered, polls] = await Promise.all([
      this.dropPollsDb.countWavePolls(
        {
          waveId: request.wave_id,
          state: request.state,
          now,
          ...closing
        },
        ctx
      ),
      this.dropPollsDb.countOpenUnansweredWavePolls(
        {
          waveId: request.wave_id,
          now,
          ...closing
        },
        ctx
      ),
      this.dropPollsDb.findWavePolls(
        {
          waveId: request.wave_id,
          limit: request.page_size,
          offset,
          order: request.sort_direction,
          orderBy: request.sort,
          state: request.state,
          now,
          ...closing
        },
        ctx
      )
    ]);
    const dropIds = polls.map((poll) => poll.drop_id);
    const dropsById = dropIds.length
      ? await this.dropsService.findDropsV2ByIds(dropIds, ctx)
      : {};
    return {
      count,
      open_unanswered: openUnanswered,
      page: request.page,
      next: count > request.page * request.page_size,
      data: dropIds
        .map((dropId) => dropsById[dropId])
        .filter((drop): drop is ApiDropV2 => drop !== undefined)
    };
  }

  /**
   * Throws WavesPollClosedAtMoveException, from the switch-on, for a ballot
   * on a poll still open at the freeze in a moved wave. The poll is read
   * only for a drop made by the freeze. Once switched on the freeze holds
   * a moved wave too, so its check inside the vote's transaction covers a
   * request that started before.
   */
  private async assertNotClosedAtMove(
    drop: { readonly id: string; readonly wave_id: string; created_at: number },
    ctx: RequestContext
  ): Promise<void> {
    const closesAt = movedPollsCloseAt();
    if (closesAt === null || Number(drop.created_at) > closesAt) return;
    const closingTime = (
      await this.dropPollsDb.findPollsByDropIds([drop.id], ctx)
    )[drop.id]?.closing_time;
    if (closingTime === undefined) return;
    await assertBallotNotClosedAtMove(
      {
        wave_id: drop.wave_id,
        closing_time: Number(closingTime),
        created_at: Number(drop.created_at)
      },
      ctx
    );
  }

  private async findVisibleDropOrThrow(dropId: string, ctx: RequestContext) {
    const contextProfileId = getWaveReadContextProfileId(
      ctx.authenticationContext
    );
    const groupIdsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        contextProfileId,
        ctx.timer
      );
    const drop = await this.dropsDb.findDropByIdWithEligibilityCheck(
      dropId,
      groupIdsUserIsEligibleFor,
      ctx.connection
    );
    if (!drop) {
      throw new NotFoundException(`Drop ${dropId} not found`);
    }
    return drop;
  }
}

export const dropPollsApiService = new DropPollsApiService(
  dropPollsDb,
  dropsDb,
  wavesApiDb,
  userGroupsService,
  identityFetcher,
  dropsService,
  wsListenersNotifier,
  userNotifier
);
