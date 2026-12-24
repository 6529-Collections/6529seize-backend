import {
  botDeviceSigner,
  signedBodyOfDropModel
} from '@/api/device-signing/bot-device-signer';
import { sendIdentityPushNotifications } from '@/api/push-notifications/push-notifications.service';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';
import { dropsDb } from '@/drops/drops.db';
import { createOrUpdateDrop } from '@/drops/create-or-update-drop.use-case';
import { CreateOrUpdateDropModel } from '@/drops/create-or-update-drop.model';
import { DropType } from '@/entities/IDrop';
import { SubscriptionTopUp } from '@/entities/ISubscription';
import { env } from '@/env';
import { identitiesDb } from '@/identities/identities.db';
import { Logger } from '@/logging';
import * as sentryContext from '@/sentry.context';
import { PROFILE_HANDLE_REGEX } from '@/constants';
import { DEVS_6529_MENTION } from '@/constants/mentions';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';

const logger = Logger.get('SUBSCRIPTION_WAVE_NOTIFIER');

const SUBSCRIPTIONS_WAVE_ID_ENV = 'SUBSCRIPTIONS_WAVE_ID';
const SUBSCRIPTIONS_BOT_PROFILE_ID_ENV = 'SUBSCRIPTIONS_BOT_PROFILE_ID';
function sanitizeMentionHandle(handle: string): string {
  const trimmed = handle.trim();
  const bracketMention = /^@?\[([^\]]+)]$/.exec(trimmed);
  const withoutMentionSyntax = bracketMention?.[1] ?? trimmed.replace(/^@/, '');
  const sanitized = withoutMentionSyntax.trim();
  return PROFILE_HANDLE_REGEX.test(sanitized) ? sanitized : '';
}

function normalizeMentionHandles(handles: string[]): string[] {
  const normalizedHandles: string[] = [];
  const seenHandles = new Set<string>();
  for (const handle of handles) {
    const sanitized = sanitizeMentionHandle(handle);
    const normalizedHandle = sanitized.toLowerCase();
    if (!sanitized || seenHandles.has(normalizedHandle)) {
      continue;
    }
    seenHandles.add(normalizedHandle);
    normalizedHandles.push(sanitized);
  }
  return normalizedHandles;
}

function withDeveloperMention(message: string): string {
  return `${message}\n\n${DEVS_6529_MENTION}`;
}

function buildSubscriptionsUrl(seizeDomain: string, wallet: string): string {
  return `https://${seizeDomain}.io/${wallet}/subscriptions`;
}

function buildMarkdownLink(label: string, url: string): string {
  return `[${label}](${url})`;
}

function buildViewLinksLine(
  primaryUrl: string,
  secondaryLabel: string,
  secondaryUrl: string
): string {
  return `View on ${buildMarkdownLink('6529.io', primaryUrl)} | ${buildMarkdownLink(secondaryLabel, secondaryUrl)}`;
}

function buildTransactionLine(transactionLink: string): string {
  return `Transaction: ${buildMarkdownLink('Etherscan', transactionLink)}`;
}

export function buildDailySubscriptionsWaveMessage({
  memeId,
  seizeDomain,
  uploadLink
}: {
  memeId: number;
  seizeDomain: string;
  uploadLink: string;
}): string {
  return [
    `📋 Published provisional list of Subscriptions for [The Memes #${memeId}](https://${seizeDomain}.io/the-memes/${memeId})`,
    '',
    buildViewLinksLine(
      `https://${seizeDomain}.io/open-data/meme-subscriptions`,
      'Arweave',
      uploadLink
    )
  ].join('\n');
}

export function buildProcessedTopUpWaveMessage({
  hash
}: {
  hash: string;
}): string {
  return withDeveloperMention(`⚠️ Top up ${hash} already processed`);
}

export function buildSubscriptionTopUpWaveMessage({
  topUp,
  seizeDomain,
  etherscanLink,
  profileHandle
}: {
  topUp: Pick<SubscriptionTopUp, 'amount' | 'from_wallet'>;
  seizeDomain: string;
  etherscanLink: string;
  profileHandle?: string | null;
}): string {
  const lines = [
    `💰 Subscription Top Up of ${topUp.amount} ETH from ${topUp.from_wallet}.`
  ];
  if (profileHandle) {
    lines.push('', `Profile: @[${profileHandle}]`);
  }
  lines.push(
    '',
    buildViewLinksLine(
      buildSubscriptionsUrl(seizeDomain, topUp.from_wallet),
      'Etherscan',
      etherscanLink
    )
  );
  return lines.join('\n');
}

export function buildNoSubscriptionFoundWaveMessage({
  airdropAddress,
  transactionLink
}: {
  airdropAddress: string;
  transactionLink: string;
}): string {
  return withDeveloperMention(
    [
      '🚨 No subscription found for airdrop address:',
      '',
      airdropAddress,
      '',
      buildTransactionLine(transactionLink)
    ].join('\n')
  );
}

export function buildNoBalanceFoundWaveMessage({
  consolidationKey,
  transactionLink
}: {
  consolidationKey: string;
  transactionLink: string;
}): string {
  return withDeveloperMention(
    [
      '🚨 No balance found for consolidation key:',
      '',
      consolidationKey,
      '',
      buildTransactionLine(transactionLink)
    ].join('\n')
  );
}

export function buildInsufficientBalanceWaveMessage({
  consolidationKey,
  transactionLink
}: {
  consolidationKey: string;
  transactionLink: string;
}): string {
  return withDeveloperMention(
    [
      '🚨 Insufficient balance for consolidation key:',
      '',
      consolidationKey,
      '',
      buildTransactionLine(transactionLink)
    ].join('\n')
  );
}

async function postSubscriptionWaveDropBestEffort({
  message,
  mentionedUsers = []
}: {
  message: string;
  mentionedUsers?: string[];
}): Promise<void> {
  const waveId = env.getStringOrNull(SUBSCRIPTIONS_WAVE_ID_ENV);
  const botProfileId = env.getStringOrNull(SUBSCRIPTIONS_BOT_PROFILE_ID_ENV);
  if (!waveId || !botProfileId) {
    logger.info(
      `[SKIPPING WAVE NOTIFICATION] [${SUBSCRIPTIONS_WAVE_ID_ENV} OR ${SUBSCRIPTIONS_BOT_PROFILE_ID_ENV} NOT CONFIGURED]`
    );
    return;
  }

  try {
    const normalizedMentionedUsers = normalizeMentionHandles(mentionedUsers);
    const botIdentity = await identitiesDb.getIdentityByProfileId(botProfileId);
    if (!botIdentity) {
      logger.warn(
        `[SKIPPING WAVE NOTIFICATION] [BOT PROFILE ${botProfileId} NOT FOUND]`
      );
      return;
    }
    const authorIdentity = botIdentity.handle ?? botIdentity.primary_address;
    if (!authorIdentity) {
      logger.warn(
        `[SKIPPING WAVE NOTIFICATION] [BOT PROFILE ${botProfileId} HAS NO AUTHOR IDENTITY]`
      );
      return;
    }
    const model: CreateOrUpdateDropModel = {
      drop_id: null,
      wave_id: waveId,
      reply_to: null,
      title: null,
      parts: [
        {
          content: message,
          quoted_drop: null,
          media: []
        }
      ],
      referenced_nfts: [],
      // CreateOrUpdateDropUseCase derives global group metadata and
      // recipients from part content. This list is only for dynamic
      // person-specific mentions such as the top-up profile.
      mentioned_users: normalizedMentionedUsers.map((handle) => ({
        handle
      })),
      mentioned_waves: [],
      metadata: [],
      author_identity: authorIdentity,
      author_id: botProfileId,
      drop_type: DropType.CHAT,
      mentioned_groups: [],
      signature: null,
      is_additional_action_promised: null
    };
    const { pendingPushNotificationIds } = await botDeviceSigner.createDrop(
      botProfileId,
      {
        waveId,
        replyToDropId: null,
        body: { ...signedBodyOfDropModel(model), hide_link_preview: true }
      },
      () =>
        sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
          const ctx: RequestContext = { connection };
          const { drop_id, pending_push_notification_ids } =
            await createOrUpdateDrop.execute(model, false, {
              connection,
              prePublication: { trustedSystem: true },
              bypassChatLinkRestrictions: true,
              bypassChatSlowModeRestrictions: true
            });
          await dropsDb.updateHideLinkPreview(
            {
              drop_id,
              hide_link_preview: true
            },
            { connection }
          );
          await waveScoreService.requestWaveScoreRefreshBestEffort(
            [waveId],
            WaveScoreDirtyRefreshReason.DROP_CHANGED,
            ctx
          );
          return {
            id: drop_id,
            pendingPushNotificationIds: pending_push_notification_ids
          };
        }),
      {}
    );

    await sendIdentityPushNotifications(pendingPushNotificationIds);
  } catch (error) {
    logger.error(`[WAVE NOTIFICATION ERROR] [${error}]`);
    sentryContext.captureException(error);
  }
}

async function resolveTopUpProfileHandle(
  wallet: string
): Promise<string | null> {
  try {
    const identity = await identitiesDb.getIdentityByWallet(wallet);
    return identity?.handle ?? null;
  } catch (error) {
    logger.warn(`[TOP UP PROFILE LOOKUP FAILED] [WALLET ${wallet}] [${error}]`);
    return null;
  }
}

export async function sendDailySubscriptionsWaveUpdate(params: {
  memeId: number;
  seizeDomain: string;
  uploadLink: string;
}): Promise<void> {
  await postSubscriptionWaveDropBestEffort({
    message: buildDailySubscriptionsWaveMessage(params)
  });
}

export async function sendProcessedTopUpWaveWarning(
  hash: string
): Promise<void> {
  await postSubscriptionWaveDropBestEffort({
    message: buildProcessedTopUpWaveMessage({ hash })
  });
}

export async function sendSubscriptionTopUpWaveUpdate({
  topUp,
  seizeDomain,
  etherscanLink
}: {
  topUp: SubscriptionTopUp;
  seizeDomain: string;
  etherscanLink: string;
}): Promise<void> {
  const profileHandle = await resolveTopUpProfileHandle(topUp.from_wallet);
  await postSubscriptionWaveDropBestEffort({
    message: buildSubscriptionTopUpWaveMessage({
      topUp,
      seizeDomain,
      etherscanLink,
      profileHandle
    }),
    mentionedUsers: profileHandle ? [profileHandle] : []
  });
}

export async function sendNoSubscriptionFoundWaveWarning({
  airdropAddress,
  transactionLink
}: {
  airdropAddress: string;
  transactionLink: string;
}): Promise<void> {
  await postSubscriptionWaveDropBestEffort({
    message: buildNoSubscriptionFoundWaveMessage({
      airdropAddress,
      transactionLink
    })
  });
}

export async function sendNoBalanceFoundWaveError({
  consolidationKey,
  transactionLink
}: {
  consolidationKey: string;
  transactionLink: string;
}): Promise<void> {
  await postSubscriptionWaveDropBestEffort({
    message: buildNoBalanceFoundWaveMessage({
      consolidationKey,
      transactionLink
    })
  });
}

export async function sendInsufficientBalanceWaveError({
  consolidationKey,
  transactionLink
}: {
  consolidationKey: string;
  transactionLink: string;
}): Promise<void> {
  await postSubscriptionWaveDropBestEffort({
    message: buildInsufficientBalanceWaveMessage({
      consolidationKey,
      transactionLink
    })
  });
}
