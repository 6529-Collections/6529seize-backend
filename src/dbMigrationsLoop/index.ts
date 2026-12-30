import { allowPqChatStatement, PQ_CHAT_ENTITIES } from './e2ee-pq-schema';
import {
  CompetitionScoreResetEntity,
  CompetitionScoreResetStateEntity
} from '@/entities/ICompetitionScoreReset';
import { WAVE_PEER_SCHEMA, wavePeerOperator } from './wave-peer-operator';
import { expandCompetitionVoteHistory } from './competition-vote-activity-schema';
import {
  COMPETITION_SCORE_RESETS_SCOPE,
  runCompetitionScoreResetsScope
} from './competition-score-resets-scope';
import {
  VotingCreditReleaseEntity,
  VotingCreditReleaseRecipientEntity
} from '@/entities/IVotingCreditRelease';
import { CompetitionEntryContentVersionEntity } from '@/entities/ICompetitionEntryContentVersion';
import {
  ValidatorAccountDayEntity,
  ValidatorAccountEntity,
  ValidatorRosterDayEntity,
  ValidatorWalletDayEntity,
  ValidatorWalletEntity
} from '@/entities/IValidatorWallet';
import {
  IdentityContentBlockEntity,
  IdentityContentPinEntity,
  IdentityContentUploadEntity,
  IdentityContentWatchStateEntity
} from '@/entities/IIdentityContent';
import { pushNotificationCancellationsDb } from '@/notifications/push-notification-cancellations.db';
import * as sentryContext from '../sentry.context';
import { Logger } from '../logging';
import * as Entities from '../entities/entities';
import { doInDbContext } from '../secrets';
import { appFeatures } from '../app-features';
import { contentModerationDb } from '../content-moderation/content-moderation.db';
import { Time } from '../time';
import { moderationReviewDb } from '@/content-moderation/moderation-review.db';
import {
  WalletTransferAnalysisStateEntity,
  WalletTransferPairDailyEntity,
  WalletTransferWalletDailyEntity
} from '@/entities/IWalletTransferAnalysis';
import { moderationRetentionSchemaDb } from './moderation-retention-schema.db';
import { MintingClaimEntity } from '@/entities/IMintingClaim';
import { applyClaimsMediaUploadSchema } from './claims-media-schema';
import { NftLinkEntity } from '@/entities/INftLink';
import { applyNftLinkPageRetrySchema } from './nft-link-page-retry-schema';
import { getDataSource } from '@/db';
import { synchronizeSchemaBounded } from '@/db/bounded-schema-sync';
import { isDestructivePlanAcknowledgement } from '@/db/schema-sync-plan-check';
import { CompetitionLifecycleEventEntity } from '@/entities/ICompetition';
import { installLegacyCompetitionGetFacade } from '@/competitions/legacy-competition-get-facade';
import { dbSupplier } from '@/sql-executor';
import { deleteUnusedViewerGroupSets } from '@/waves/viewer-group-sets';
import { assertCompetitionSchemaSyncSafe } from '@/competitions/retired-competition-storage';
import { MarketDepthPublicationLockEntity } from '@/entities/IMarketDepthPublicationLock';
import { MarketDepthEventEntity } from '@/entities/IMarketDepth';
import {
  applyMarketDepthWalletActivityIndexes,
  MARKET_DEPTH_WALLET_ACTIVITY_INDEXES_SCOPE
} from './market-depth-wallet-activity-indexes';
import {
  applyMarketDepthCollectionActivityIndex,
  MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX_SCOPE
} from './market-depth-collection-activity-index';
import {
  applyMarketDepthTokenKindActivityIndex,
  MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX_SCOPE
} from './market-depth-token-kind-activity-index';
import {
  applyMarketDepthKindFirstActivityIndex,
  MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX_SCOPE
} from './market-depth-kind-first-activity-index';
import {
  applyProfileRatingRaterIndex,
  PROFILE_RATING_RATER_INDEX_SCOPE
} from './profile-rating-rater-index';
import { IdentityChainRatingEventEntity } from '@/entities/IIdentityChainMirror';
import {
  applyProfileActivityLogWaveIndex,
  PROFILE_ACTIVITY_LOG_WAVE_INDEX_SCOPE
} from './profile-activity-log-wave-index';
import { ProfileActivityLog } from '@/entities/IProfileActivityLog';
import {
  applyCompetitionOutboxCreatedEntryIndex,
  COMPETITION_OUTBOX_CREATED_ENTRY_INDEX_SCOPE,
  isCompetitionOutboxCreatedEntryColumnStatement
} from './competition-outbox-created-entry-index';
import {
  CompetitionOutboxEntity,
  CompetitionVoteHistoryEntity
} from '@/entities/ICompetitionRuntime';
import {
  applyCompetitionVoteHistoryRetainedIndexes,
  COMPETITION_VOTE_HISTORY_RETAINED_INDEXES_SCOPE
} from './competition-vote-history-retained-indexes';
import {
  applyTransactionsAddressDateIndexes,
  TRANSACTIONS_ADDRESS_DATE_INDEXES_SCOPE
} from './transactions-address-date-indexes';
import { Transaction } from '@/entities/ITransaction';
import {
  applyDistributionNormalizedPhasesIndex,
  DISTRIBUTION_NORMALIZED_PHASES_INDEX_SCOPE
} from './distribution-normalized-phases-index';
import { DistributionNormalized } from '@/entities/IDistribution';
import { NFTHistoryReplayJobEntity } from '@/entities/INFTHistoryReplayJob';
import { NFTHistoryEventEntity } from '@/entities/INFTHistoryEvent';
import { DropEntity } from '@/entities/IDrop';
import { applyWaveScoreInputIndexSchema } from './wave-score-input-index-schema';
import { widenGlobalTdhHistoryBeforeSchemaSync } from './global-tdh-history-schema';
import { widenConsolidationKeysBeforeSchemaSync } from './consolidation-key-schema';
import { widenWaveIdColumnsBeforeSchemaSync } from './wave-id-columns-schema';
import { E2eeBlobChunkEntity, E2eeBlobEntity } from '@/entities/IE2ee';
import {
  E2EE_BLOB_MIGRATION_SCOPE,
  runE2eeBlobMigrationScope
} from './e2ee-blob-migration-scope';
import { PinnedWaveEntity } from '@/entities/IPinnedWaveEntity';
import {
  backfillPinnedWaveOrder,
  PINNED_WAVE_ORDER_BACKFILL_SCOPE,
  PINNED_WAVE_ORDER_SCHEMA_SCOPE
} from './pinned-wave-order-backfill';
import {
  backfillDeadlineMs,
  backfillGroupChainLegacyUuids,
  DEPLOY_BACKFILL_DEADLINE_MS,
  DEPLOY_BACKFILL_RESERVE_MS,
  GROUP_CHAIN_LEGACY_UUID_BACKFILL_SCOPE,
  SCOPE_BACKFILL_DEADLINE_MS,
  SCOPE_BACKFILL_RESERVE_MS
} from './group-chain-legacy-uuid-backfill';
const DBMigrate = require('db-migrate');

const logger = Logger.get('DB_MIGRATIONS_LOOP');
export const CONTENT_MODERATION_RETENTION_BATCH_SIZE = 1000;
export const CONTENT_MODERATION_RETENTION_MAX_BATCHES = 10;

type ContentModerationRetentionDb = Pick<
  typeof contentModerationDb,
  'deleteExpiredPrePublicationChecks'
>;

export async function deleteExpiredContentModerationChecksInBatches(
  olderThan: number,
  moderationDb: ContentModerationRetentionDb = contentModerationDb
): Promise<number> {
  let totalDeleted = 0;
  for (
    let batch = 0;
    batch < CONTENT_MODERATION_RETENTION_MAX_BATCHES;
    batch++
  ) {
    const deleted = await moderationDb.deleteExpiredPrePublicationChecks(
      olderThan,
      CONTENT_MODERATION_RETENTION_BATCH_SIZE
    );
    totalDeleted += deleted;
    if (deleted < CONTENT_MODERATION_RETENTION_BATCH_SIZE) {
      break;
    }
  }
  return totalDeleted;
}

export function isScheduledInvocation(event: unknown): boolean {
  if (!event || typeof event !== 'object') {
    return false;
  }
  const record = event as Record<string, unknown>;
  return (
    record.source === 'aws.events' &&
    record['detail-type'] === 'Scheduled Event'
  );
}

function schemaScope(event: unknown, scheduledInvocation: boolean) {
  if (
    !event ||
    typeof event !== 'object' ||
    !Object.prototype.hasOwnProperty.call(event, 'schema_scope')
  ) {
    return 'full';
  }
  const scope = (event as { schema_scope: unknown }).schema_scope;
  if (
    scheduledInvocation ||
    (scope !== 'full' &&
      scope !== 'maintenance' &&
      scope !== 'competition-lifecycle-events' &&
      scope !== 'e2ee-pq' &&
      scope !== 'competition-score-resets' &&
      scope !== COMPETITION_SCORE_RESETS_SCOPE &&
      scope !== 'wallet-transfer-analysis' &&
      scope !== 'claims-media-upload' &&
      scope !== 'nft-link-page-retry' &&
      scope !== 'market-depth-publication-lock' &&
      scope !== MARKET_DEPTH_WALLET_ACTIVITY_INDEXES_SCOPE &&
      scope !== MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX_SCOPE &&
      scope !== MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX_SCOPE &&
      scope !== MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX_SCOPE &&
      scope !== PROFILE_RATING_RATER_INDEX_SCOPE &&
      scope !== PROFILE_ACTIVITY_LOG_WAVE_INDEX_SCOPE &&
      scope !== COMPETITION_OUTBOX_CREATED_ENTRY_INDEX_SCOPE &&
      scope !== TRANSACTIONS_ADDRESS_DATE_INDEXES_SCOPE &&
      scope !== COMPETITION_VOTE_HISTORY_RETAINED_INDEXES_SCOPE &&
      scope !== DISTRIBUTION_NORMALIZED_PHASES_INDEX_SCOPE &&
      scope !== 'voting-credit-returns' &&
      scope !== 'competition-entry-edit-window' &&
      scope !== 'validator-wallets' &&
      scope !== 'validator-accounts' &&
      scope !== 'identity-content' &&
      scope !== WAVE_PEER_SCHEMA &&
      scope !== 'wave-id-columns' &&
      scope !== 'wave-creator-follows' &&
      scope !== 'nft-history-events' &&
      scope !== 'nft-history-replay' &&
      scope !== 'wave-score-input-index' &&
      scope !== E2EE_BLOB_MIGRATION_SCOPE &&
      scope !== PINNED_WAVE_ORDER_SCHEMA_SCOPE &&
      scope !== PINNED_WAVE_ORDER_BACKFILL_SCOPE &&
      scope !== GROUP_CHAIN_LEGACY_UUID_BACKFILL_SCOPE)
  ) {
    throw new Error('Unsupported database schema scope for this invocation');
  }
  return scope;
}

export const DESTRUCTIVE_PLAN_ACKNOWLEDGEMENT_FIELD =
  'approved_destructive_plan_sha256';

/**
 * The SHA-256 of a destructive schema sync plan an operator approved, from
 * the invocation payload. Only explicit invocations may carry one, and it
 * must be a lowercase SHA-256 hex digest.
 */
export function destructivePlanAcknowledgement(
  event: unknown,
  scheduledInvocation: boolean
): string | null {
  if (
    !event ||
    typeof event !== 'object' ||
    !Object.prototype.hasOwnProperty.call(
      event,
      DESTRUCTIVE_PLAN_ACKNOWLEDGEMENT_FIELD
    )
  ) {
    return null;
  }
  const value = (event as Record<string, unknown>)[
    DESTRUCTIVE_PLAN_ACKNOWLEDGEMENT_FIELD
  ];
  if (scheduledInvocation || !isDestructivePlanAcknowledgement(value)) {
    throw new Error(
      `${DESTRUCTIVE_PLAN_ACKNOWLEDGEMENT_FIELD} must be the SHA-256 reported for the plan, on an explicit invocation`
    );
  }
  return value as string;
}

export const handler = sentryContext.wrapLambdaHandler(async (event, aws) => {
  const remainingMs = () => aws?.getRemainingTimeInMillis?.();
  const scheduledInvocation = isScheduledInvocation(event);
  const scope = schemaScope(event, scheduledInvocation);
  const acknowledgedDestructivePlanSha256 = destructivePlanAcknowledgement(
    event,
    scheduledInvocation
  );
  // Only added when present, so ordinary invocations keep their options.
  const schemaSync = acknowledgedDestructivePlanSha256
    ? { schemaSync: { acknowledgedDestructivePlanSha256 } }
    : {};
  logger.info(`[RUNNING]`);
  if (scope === WAVE_PEER_SCHEMA) {
    return doInDbContext(
      () => wavePeerOperator(event as Record<string, unknown>),
      { logger, syncEntities: false, skipRedis: true }
    );
  }
  if (scope === 'wave-id-columns' || scope === 'wave-creator-follows') {
    await doInDbContext(
      async () => {
        if (appFeatures.isDbMigrateDisabled()) {
          throw new Error('Wave id migrations are disabled');
        }
        if (scope === 'wave-id-columns') {
          await widenWaveIdColumnsBeforeSchemaSync();
          return;
        }
        // After the mirror rolls out, include waves it created during the copy.
        // This directory holds only the width check and the creator backfill.
        // Keep the usual ledger so a later full run respects unfollows.
        const migrations = await DBMigrate.getInstance(true, {
          config: './database.json',
          env: 'main',
          cmdOptions: { 'migrations-dir': './wave-id-migrations' }
        });
        await migrations.up();
      },
      { logger, syncEntities: false, skipRedis: true }
    );
    return { schema_scope: scope };
  }
  if (scope === 'e2ee-pq') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: PQ_CHAT_ENTITIES,
      syncEntities: true,
      skipRedis: true,
      schemaSync: { allowStatement: allowPqChatStatement }
    });
    return { schema_scope: scope };
  }
  if (scope === 'competition-score-resets') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [CompetitionScoreResetEntity, CompetitionScoreResetStateEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }
  if (scope === COMPETITION_SCORE_RESETS_SCOPE) {
    const report = await doInDbContext(
      () => runCompetitionScoreResetsScope(event as Record<string, unknown>),
      { logger, syncEntities: false, skipRedis: true }
    );
    return { schema_scope: scope, ...report };
  }
  if (scope === PINNED_WAVE_ORDER_SCHEMA_SCOPE) {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [PinnedWaveEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }
  if (scope === PINNED_WAVE_ORDER_BACKFILL_SCOPE) {
    const report = await doInDbContext(backfillPinnedWaveOrder, {
      logger,
      syncEntities: false
    });
    return { schema_scope: scope, ...report };
  }
  if (scope === GROUP_CHAIN_LEGACY_UUID_BACKFILL_SCOPE) {
    const report = await doInDbContext(
      () =>
        backfillGroupChainLegacyUuids(
          backfillDeadlineMs(
            SCOPE_BACKFILL_DEADLINE_MS,
            SCOPE_BACKFILL_RESERVE_MS,
            remainingMs()
          )
        ),
      { logger, syncEntities: false, skipRedis: true }
    );
    return { schema_scope: scope, ...report };
  }
  if (scope === 'competition-lifecycle-events') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [CompetitionLifecycleEventEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === 'nft-history-replay') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [NFTHistoryReplayJobEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === 'nft-history-events') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [NFTHistoryEventEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === E2EE_BLOB_MIGRATION_SCOPE) {
    // Operator-only data job; the deploy workflow never sends this scope.
    const report = await doInDbContext(
      () => runE2eeBlobMigrationScope(event as Record<string, unknown>),
      {
        logger,
        entities: [E2eeBlobEntity, E2eeBlobChunkEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(`[FINISHED E2EE BLOB MIGRATION] ${JSON.stringify(report)}`);
    return { schema_scope: scope, ...report };
  }
  if (scope === 'wave-score-input-index') {
    const addedIndexes = await doInDbContext(applyWaveScoreInputIndexSchema, {
      logger,
      entities: [DropEntity],
      syncEntities: false,
      skipRedis: true
    });
    logger.info(
      `[FINISHED WAVE SCORE INPUT INDEX] added_indexes=${addedIndexes}`
    );
    return { schema_scope: scope };
  }
  if (scope === 'voting-credit-returns') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [VotingCreditReleaseEntity, VotingCreditReleaseRecipientEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }
  if (scope === 'competition-entry-edit-window') {
    // Synchronizes only the entry content version table (it adds votes_reset).
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [CompetitionEntryContentVersionEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === 'validator-wallets') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [
        ValidatorRosterDayEntity,
        ValidatorWalletDayEntity,
        ValidatorWalletEntity
      ],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === 'validator-accounts') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [
        ValidatorRosterDayEntity,
        ValidatorAccountDayEntity,
        ValidatorAccountEntity
      ],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === 'identity-content') {
    await doInDbContext(() => Promise.resolve(), {
      logger,
      entities: [
        IdentityContentPinEntity,
        IdentityContentWatchStateEntity,
        IdentityContentUploadEntity,
        IdentityContentBlockEntity
      ],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    return { schema_scope: scope };
  }

  if (scope === 'market-depth-publication-lock') {
    await doInDbContext(() => Promise.resolve(undefined), {
      logger,
      entities: [MarketDepthPublicationLockEntity],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    logger.info('[FINISHED MARKET DEPTH PUBLICATION LOCK SCHEMA]');
    return { schema_scope: scope };
  }
  if (scope === MARKET_DEPTH_WALLET_ACTIVITY_INDEXES_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyMarketDepthWalletActivityIndexes,
      {
        logger,
        entities: [MarketDepthEventEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED MARKET DEPTH WALLET ACTIVITY INDEXES] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyMarketDepthCollectionActivityIndex,
      {
        logger,
        entities: [MarketDepthEventEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED MARKET DEPTH COLLECTION ACTIVITY INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyMarketDepthTokenKindActivityIndex,
      {
        logger,
        entities: [MarketDepthEventEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED MARKET DEPTH TOKEN KIND ACTIVITY INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyMarketDepthKindFirstActivityIndex,
      {
        logger,
        entities: [MarketDepthEventEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED MARKET DEPTH KIND-FIRST ACTIVITY INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === PROFILE_RATING_RATER_INDEX_SCOPE) {
    const changedIndexes = await doInDbContext(applyProfileRatingRaterIndex, {
      logger,
      entities: [IdentityChainRatingEventEntity],
      syncEntities: false,
      skipRedis: true
    });
    logger.info(
      `[FINISHED PROFILE RATING RATER INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === PROFILE_ACTIVITY_LOG_WAVE_INDEX_SCOPE) {
    // Operator-run only: a full run never builds this index.
    const changedIndexes = await doInDbContext(
      applyProfileActivityLogWaveIndex,
      {
        logger,
        entities: [ProfileActivityLog],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED PROFILE ACTIVITY LOG WAVE INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === COMPETITION_OUTBOX_CREATED_ENTRY_INDEX_SCOPE) {
    // Syncing the outbox entity adds the virtual created_entry_id column (a
    // metadata-only change, with TypeORM's own bookkeeping); the step then
    // builds its index online. A plan with any other statement is refused
    // before anything is applied.
    const changedIndexes = await doInDbContext(
      applyCompetitionOutboxCreatedEntryIndex,
      {
        logger,
        entities: [CompetitionOutboxEntity],
        syncEntities: true,
        skipRedis: true,
        schemaSync: {
          ...(acknowledgedDestructivePlanSha256
            ? { acknowledgedDestructivePlanSha256 }
            : {}),
          allowStatement: isCompetitionOutboxCreatedEntryColumnStatement
        }
      }
    );
    logger.info(
      `[FINISHED COMPETITION OUTBOX CREATED ENTRY INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === TRANSACTIONS_ADDRESS_DATE_INDEXES_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyTransactionsAddressDateIndexes,
      {
        logger,
        entities: [Transaction],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED TRANSACTIONS ADDRESS DATE INDEXES] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === COMPETITION_VOTE_HISTORY_RETAINED_INDEXES_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyCompetitionVoteHistoryRetainedIndexes,
      {
        logger,
        entities: [CompetitionVoteHistoryEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED COMPETITION VOTE HISTORY RETAINED INDEXES] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === DISTRIBUTION_NORMALIZED_PHASES_INDEX_SCOPE) {
    const changedIndexes = await doInDbContext(
      applyDistributionNormalizedPhasesIndex,
      {
        logger,
        entities: [DistributionNormalized],
        syncEntities: false,
        skipRedis: true
      }
    );
    logger.info(
      `[FINISHED DISTRIBUTION NORMALIZED PHASES INDEX] changed_indexes=${changedIndexes}`
    );
    return { schema_scope: scope, changed_indexes: changedIndexes };
  }
  if (scope === 'nft-link-page-retry') {
    await doInDbContext(
      async () => {
        const added = await applyNftLinkPageRetrySchema();
        logger.info(`[NFT RETRY SCHEMA COLUMNS ADDED] ${added}`);
      },
      {
        logger,
        entities: [NftLinkEntity],
        syncEntities: false,
        skipRedis: true
      }
    );
    return { schema_scope: scope };
  }
  if (scope === 'claims-media-upload') {
    const addedColumns = await doInDbContext(applyClaimsMediaUploadSchema, {
      logger,
      entities: [MintingClaimEntity],
      syncEntities: false,
      skipRedis: true
    });
    logger.info(
      `[FINISHED CLAIM MEDIA UPLOAD SCHEMA] added_columns=${addedColumns}`
    );
    return { schema_scope: scope };
  }
  if (scope === 'wallet-transfer-analysis') {
    await doInDbContext(async () => undefined, {
      logger,
      entities: [
        WalletTransferAnalysisStateEntity,
        WalletTransferPairDailyEntity,
        WalletTransferWalletDailyEntity
      ],
      syncEntities: true,
      skipRedis: true,
      ...schemaSync
    });
    logger.info('[FINISHED WALLET TRANSFER ANALYSIS SCHEMA]');
    return { schema_scope: scope };
  }
  await doInDbContext(
    async () => {
      // Synchronization ignores tables outside the current entity registry; retirement is operator-only.
      if (!scheduledInvocation && scope === 'full') {
        await assertCompetitionSchemaSyncSafe(dbSupplier());
        // TypeORM would drop and re-add these columns to change their types
        // or lengths.
        await widenGlobalTdhHistoryBeforeSchemaSync();
        await widenConsolidationKeysBeforeSchemaSync();
        await widenWaveIdColumnsBeforeSchemaSync();
        await expandCompetitionVoteHistory();
        await synchronizeSchemaBounded(getDataSource(), {
          acknowledgedDestructivePlanSha256
        });
        await applyWaveScoreInputIndexSchema();
        await applyMarketDepthWalletActivityIndexes();
        await applyMarketDepthCollectionActivityIndex();
        await applyMarketDepthTokenKindActivityIndex();
        await applyMarketDepthKindFirstActivityIndex();
        await applyProfileRatingRaterIndex();
        await applyCompetitionOutboxCreatedEntryIndex();
        await applyTransactionsAddressDateIndexes();
        await applyCompetitionVoteHistoryRetainedIndexes();
        // Not idx_distribution_normalized_phases: its build blocks writes
        // (LOCK=SHARED), so it runs only through its own scope, when chosen.
      }
      if (scope === 'full') {
        // After the schema sync adds the column. Scheduled runs pick up
        // groups an older API inserted without it. Leaves the later steps
        // their time; whatever it doesn't reach, the scope run fills.
        await backfillGroupChainLegacyUuids(
          backfillDeadlineMs(
            DEPLOY_BACKFILL_DEADLINE_MS,
            DEPLOY_BACKFILL_RESERVE_MS,
            remainingMs()
          )
        );
      }
      if (
        !scheduledInvocation &&
        (scope === 'full' || scope === 'maintenance')
      ) {
        await installLegacyCompetitionGetFacade(dbSupplier());
      }
      if (
        !scheduledInvocation &&
        scope === 'full' &&
        !appFeatures.isDbMigrateDisabled()
      ) {
        const dbmigrate = await DBMigrate.getInstance(true, {
          config: './database.json',
          env: 'main'
        });
        await dbmigrate.up();
      }
      await pushNotificationCancellationsDb.deleteExpired();
      const deletedViewerGroupSets =
        await deleteUnusedViewerGroupSets(dbSupplier());
      if (deletedViewerGroupSets)
        logger.info(
          `Deleted ${deletedViewerGroupSets} unused viewer group sets`
        );
      const deletedModerationChecks =
        await deleteExpiredContentModerationChecksInBatches(
          Time.currentMillis() - Time.days(30).toMillis()
        );
      const missingRetentionColumns =
        await moderationRetentionSchemaDb.missingColumns({});
      if (missingRetentionColumns.length) {
        logger.info(
          `[SKIPPED MODERATION REVIEW RETENTION: PENDING SCHEMA] ${missingRetentionColumns.join(', ')}`
        );
      } else {
        await moderationReviewDb.retain({});
      }
      logger.info(
        `Deleted ${deletedModerationChecks} expired content moderation pre-publication checks`
      );
    },
    {
      logger,
      entities: Object.values(Entities),
      syncEntities: false
    }
  );

  logger.info(`[FINISHED]`);
  if (scope === 'maintenance') return { schema_scope: scope };
});
