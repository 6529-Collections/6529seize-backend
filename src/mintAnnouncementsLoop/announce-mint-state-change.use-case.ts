import { getMintSchedule } from '@/memes-calendar';
import { mintWindow, selloutTime } from './sellout';
import { CommittedDropSignatures } from '@/api/device-signing/bot-device-signer';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import { Time } from '@/time';
import { DeployerDropper, deployerDropper } from '@/deployer-dropper';
import { Env, env } from '@/env';
import {
  ManifoldClaimService,
  manifoldClaimService
} from './manifold-claim.service';
import { getNewestMeme } from '@/nftsLoop/db.nfts';
import { sqlExecutor } from '@/sql-executor';
import {
  MINT_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE,
  MINT_END_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE,
  PUBLIC_PHASE_ENDING_SOON_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE
} from '@/constants';
import { sendIdentityPushNotifications } from '@/api/push-notifications/push-notifications.service';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';

type AnnouncementWindow =
  | {
      readonly type: 'PHASE';
      readonly phase: ReturnType<typeof getMintSchedule>['phases'][number];
    }
  | { readonly type: 'PUBLIC_PHASE_ENDING_SOON' }
  | { readonly type: 'MINT_END' }
  | { readonly type: 'CHECK' };

function announcementAt(now: number, card: number): AnnouncementWindow {
  const { phases, mintEnd } = getMintSchedule(card);
  const inWindow = (at: number) =>
    now >= at && now - at < Time.minutes(5).toMillis();
  if (now >= +mintEnd) return { type: 'MINT_END' };
  const phase = phases.find((p) => inWindow(+p.start));
  if (phase) return { type: 'PHASE', phase };
  if (inWindow(+mintEnd - Time.minutes(60).toMillis()))
    return { type: 'PUBLIC_PHASE_ENDING_SOON' };
  return { type: 'CHECK' };
}

function closeTime(end: Date) {
  return `at ${end.toISOString().slice(11, 16)} UTC`;
}

export class AnnounceMintStateChangeUseCase {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly deployerDropper: DeployerDropper,
    private readonly manifoldClaimService: ManifoldClaimService,
    private readonly env: Env
  ) {}

  async handle(ctx: RequestContext): Promise<void> {
    try {
      ctx.timer?.start(`${this.constructor.name}->handle`);
      const now = Time.nowInTimezone('UTC');
      const window = mintWindow(now);
      if (!window) return;
      const announcementWindow = announcementAt(now.valueOf(), window.id);
      const mintingMeme = await getNewestMeme();
      if (!mintingMeme?.id) {
        throw new Error('No meme tokens found');
      }
      if (mintingMeme.id !== window.id) {
        this.logger.warn(
          'Skipping mint announcement: newest card ' +
            mintingMeme.id +
            ' does not match calendar card ' +
            window.id
        );
        return;
      }
      const phaseAnnouncementsDoneForThisToken = await this.isAnnouncementDone(
        MINT_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE,
        mintingMeme.id
      );
      const mintEndAnnouncementDoneForThisToken = await this.isAnnouncementDone(
        MINT_END_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE,
        mintingMeme.id
      );
      if (
        phaseAnnouncementsDoneForThisToken ||
        mintEndAnnouncementDoneForThisToken
      )
        return;
      if (
        announcementWindow.type === 'PUBLIC_PHASE_ENDING_SOON' &&
        (await this.isAnnouncementDone(
          PUBLIC_PHASE_ENDING_SOON_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE,
          mintingMeme.id
        ))
      )
        return;
      const { minted, total, remaining } =
        await this.manifoldClaimService.getMintStatsFromMemeClaim(
          mintingMeme.id,
          ctx
        );
      const waves = this.env.getStringArray('DEPLOYER_ANNOUNCEMENTS_WAVE_IDS');
      if (!waves.length) {
        this.logger.warn('No mint announcement waves configured');
        return;
      }
      const capped = total > 0 && minted === total && remaining === 0;
      const elapsed = capped
        ? await selloutTime(
            mintingMeme.id,
            total,
            window,
            this.manifoldClaimService,
            ctx
          )
        : null;
      if (
        !elapsed &&
        (announcementWindow.type === 'CHECK' ||
          (capped &&
            (announcementWindow.type !== 'MINT_END' ||
              now.unix() < window.close + 1200)))
      )
        return;
      let message = `Meme #${mintingMeme.id}`;
      if (mintingMeme.name) {
        message += ` - ${mintingMeme.name}`;
      }
      const mentionedUsers: string[] = [];
      const cardPage = (
        this.env.getStringOrNull(`FE_MEMES_CARD_PAGE_URL_TEMPLATE`) ??
        'https://6529.io/the-memes/{cardNo}'
      ).replace('{cardNo}', mintingMeme.id.toString());
      message += `\n\n${cardPage}`;
      if (elapsed) {
        message +=
          '\n\nMinted out!\nEdition Size: ' +
          total +
          '\nTime from Phase 0: ' +
          elapsed;
        const handles = (mintingMeme.artist_seize_handle ?? '')
          .split(',')
          .map((h) => h.trim())
          .filter(Boolean);
        if (mintingMeme.artist) message += '\nArtist: ' + mintingMeme.artist;
        if (handles.length) {
          message +=
            '\nGG ' +
            handles.map((h) => '@[' + h + ']').join(', ') +
            ' and all the minters :sgt_pinched_fingers:';
          mentionedUsers.push(...handles);
        }
      } else if (announcementWindow.type === 'PUBLIC_PHASE_ENDING_SOON') {
        message += `\n\nPublic Phase ends in 1 hour!`;
        message += `\nEdition Size: ${total}`;
        message += `\nRemaining: ${remaining}`;
        message += `\n\nMinting closes ${closeTime(new Date(window.close * 1000))}`;
      } else if (announcementWindow.type === 'MINT_END') {
        message += `\n\nMinting Completed`;
        message += `\nClosing Edition Size: ${minted}`;
      } else if (announcementWindow.type === 'PHASE') {
        message += `\n\n${announcementWindow.phase.isPublic ? 'Public Phase' : announcementWindow.phase.name} is Live!`;
        message += `\nEdition Size: ${total}`;
        message += `\nRemaining: ${remaining}`;
        message += `\n\nMinting for this phase closes ${announcementWindow.phase.isPublic ? 'tomorrow ' : ''}${closeTime(announcementWindow.phase.end)}`;
      }
      this.logger.info(message);
      // The announcements are signed after the commit, so a rollback leaves
      // no signed event behind.
      const signatures = new CommittedDropSignatures();
      const pendingPushNotificationIds =
        await sqlExecutor.executeNativeQueriesInTransaction(
          async (connection) => {
            const ctxWithConnection = { ...ctx, connection };
            const pendingPushNotificationIds = await this.deployerDropper.drop(
              { message, mentionedUsers, waves },
              ctxWithConnection,
              signatures
            );
            if (elapsed) {
              await sqlExecutor.execute(
                `insert into ${MINT_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE} (id) values (:id)`,
                { id: mintingMeme.id },
                { wrappedConnection: connection }
              );
            }
            if (elapsed || announcementWindow.type === 'MINT_END') {
              await sqlExecutor.execute(
                `insert into ${MINT_END_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE} (id) values (:id)`,
                { id: mintingMeme.id },
                { wrappedConnection: connection }
              );
            } else if (announcementWindow.type === 'PUBLIC_PHASE_ENDING_SOON') {
              await sqlExecutor.execute(
                `insert into ${PUBLIC_PHASE_ENDING_SOON_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE} (id) values (:id)`,
                { id: mintingMeme.id },
                { wrappedConnection: connection }
              );
            }
            return pendingPushNotificationIds;
          }
        );
      await signatures.signCommitted(ctx);
      await waveScoreService.requestWaveScoreRefreshBestEffort(
        waves,
        WaveScoreDirtyRefreshReason.DROP_CHANGED,
        ctx
      );
      await sendIdentityPushNotifications(pendingPushNotificationIds);
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->handle`);
    }
  }

  private async isAnnouncementDone(
    table: string,
    memeTokenId: number
  ): Promise<boolean> {
    return (
      (await sqlExecutor.oneOrNull<{ id: number }>(
        `select id from ${table} where id = :id`,
        { id: memeTokenId }
      )) != null
    );
  }
}

export const announceMintStateChangeUseCase =
  new AnnounceMintStateChangeUseCase(
    deployerDropper,
    manifoldClaimService,
    env
  );
