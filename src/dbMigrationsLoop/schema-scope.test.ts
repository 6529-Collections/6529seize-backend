import { allowPqChatStatement, PQ_CHAT_ENTITIES } from './e2ee-pq-schema';
import {
  CompetitionScoreResetEntity,
  CompetitionScoreResetStateEntity
} from '@/entities/ICompetitionScoreReset';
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
import { getMetadataArgsStorage } from 'typeorm';
import { pushNotificationCancellationsDb } from '@/notifications/push-notification-cancellations.db';
jest.mock('@/notifications/push-notification-cancellations.db', () => ({
  pushNotificationCancellationsDb: {
    deleteExpired: jest.fn().mockResolvedValue(undefined)
  }
}));
jest.mock('@/waves/viewer-group-sets', () => ({
  deleteUnusedViewerGroupSets: jest.fn().mockResolvedValue(0)
}));
import { doInDbContext } from '@/secrets';
import { deleteUnusedViewerGroupSets } from '@/waves/viewer-group-sets';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { moderationReviewDb } from '@/content-moderation/moderation-review.db';
import * as Entities from '@/entities/entities';
import { MintingClaimEntity } from '@/entities/IMintingClaim';
import {
  WalletTransferAnalysisStateEntity,
  WalletTransferPairDailyEntity,
  WalletTransferWalletDailyEntity
} from '@/entities/IWalletTransferAnalysis';
import { MarketDepthPublicationLockEntity } from '@/entities/IMarketDepthPublicationLock';
import { MarketDepthEventEntity } from '@/entities/IMarketDepth';
import { applyMarketDepthWalletActivityIndexes } from './market-depth-wallet-activity-indexes';
jest.mock('./market-depth-wallet-activity-indexes', () => ({
  ...jest.requireActual('./market-depth-wallet-activity-indexes'),
  applyMarketDepthWalletActivityIndexes: jest.fn().mockResolvedValue(2)
}));
import { applyMarketDepthCollectionActivityIndex } from './market-depth-collection-activity-index';
jest.mock('./market-depth-collection-activity-index', () => ({
  ...jest.requireActual('./market-depth-collection-activity-index'),
  applyMarketDepthCollectionActivityIndex: jest.fn().mockResolvedValue(1)
}));
import { applyMarketDepthTokenKindActivityIndex } from './market-depth-token-kind-activity-index';
jest.mock('./market-depth-token-kind-activity-index', () => ({
  ...jest.requireActual('./market-depth-token-kind-activity-index'),
  applyMarketDepthTokenKindActivityIndex: jest.fn().mockResolvedValue(1)
}));
import { applyMarketDepthKindFirstActivityIndex } from './market-depth-kind-first-activity-index';
jest.mock('./market-depth-kind-first-activity-index', () => ({
  ...jest.requireActual('./market-depth-kind-first-activity-index'),
  applyMarketDepthKindFirstActivityIndex: jest.fn().mockResolvedValue(1)
}));
import { applyProfileRatingRaterIndex } from './profile-rating-rater-index';
jest.mock('./profile-rating-rater-index', () => ({
  ...jest.requireActual('./profile-rating-rater-index'),
  applyProfileRatingRaterIndex: jest.fn().mockResolvedValue(1)
}));
import { IdentityChainRatingEventEntity } from '@/entities/IIdentityChainMirror';
import { applyProfileActivityLogWaveIndex } from './profile-activity-log-wave-index';
jest.mock('./profile-activity-log-wave-index', () => ({
  ...jest.requireActual('./profile-activity-log-wave-index'),
  applyProfileActivityLogWaveIndex: jest.fn().mockResolvedValue(1)
}));
import { ProfileActivityLog } from '@/entities/IProfileActivityLog';
import {
  applyCompetitionOutboxCreatedEntryIndex,
  isCompetitionOutboxCreatedEntryColumnStatement
} from './competition-outbox-created-entry-index';
jest.mock('./competition-outbox-created-entry-index', () => ({
  ...jest.requireActual('./competition-outbox-created-entry-index'),
  applyCompetitionOutboxCreatedEntryIndex: jest.fn().mockResolvedValue(1)
}));
import {
  CompetitionOutboxEntity,
  CompetitionVoteHistoryEntity
} from '@/entities/ICompetitionRuntime';
import { applyTransactionsAddressDateIndexes } from './transactions-address-date-indexes';
jest.mock('./transactions-address-date-indexes', () => ({
  ...jest.requireActual('./transactions-address-date-indexes'),
  applyTransactionsAddressDateIndexes: jest.fn().mockResolvedValue(2)
}));
import { Transaction } from '@/entities/ITransaction';
import { applyCompetitionVoteHistoryRetainedIndexes } from './competition-vote-history-retained-indexes';
jest.mock('./competition-vote-history-retained-indexes', () => ({
  ...jest.requireActual('./competition-vote-history-retained-indexes'),
  applyCompetitionVoteHistoryRetainedIndexes: jest.fn().mockResolvedValue(2)
}));
import { applyDistributionNormalizedPhasesIndex } from './distribution-normalized-phases-index';
jest.mock('./distribution-normalized-phases-index', () => ({
  ...jest.requireActual('./distribution-normalized-phases-index'),
  applyDistributionNormalizedPhasesIndex: jest.fn().mockResolvedValue(1)
}));
import { DistributionNormalized } from '@/entities/IDistribution';
import * as compatibilityFacade from '@/competitions/legacy-competition-get-facade';
jest.mock('@/competitions/legacy-competition-get-facade', () => ({
  installLegacyCompetitionGetFacade: jest.fn()
}));
import { assertCompetitionSchemaSyncSafe } from '@/competitions/retired-competition-storage';
jest.mock('@/competitions/retired-competition-storage', () => ({
  assertCompetitionSchemaSyncSafe: jest.fn()
}));
import { handler } from './index';
import { synchronizeSchemaBounded } from '@/db/bounded-schema-sync';
import { widenGlobalTdhHistoryBeforeSchemaSync } from './global-tdh-history-schema';
jest.mock('./global-tdh-history-schema', () => ({
  widenGlobalTdhHistoryBeforeSchemaSync: jest.fn().mockResolvedValue(undefined)
}));
import { widenConsolidationKeysBeforeSchemaSync } from './consolidation-key-schema';
import { wavePeerOperator } from './wave-peer-operator';
jest.mock('./wave-peer-operator', () => ({
  WAVE_PEER_SCHEMA: 'wave-peer-pilot-schema',
  wavePeerOperator: jest.fn()
}));
import { widenWaveIdColumnsBeforeSchemaSync } from './wave-id-columns-schema';
jest.mock('./wave-id-columns-schema', () => ({
  widenWaveIdColumnsBeforeSchemaSync: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('./consolidation-key-schema', () => ({
  widenConsolidationKeysBeforeSchemaSync: jest.fn().mockResolvedValue(undefined)
}));
// The full run fills legacy group UUIDs after the sync; here it has no
// database to read.
jest.mock('./group-chain-legacy-uuid-backfill', () => ({
  ...jest.requireActual('./group-chain-legacy-uuid-backfill'),
  backfillGroupChainLegacyUuids: jest.fn().mockResolvedValue({
    completed: true,
    filled: 0,
    remaining: 0,
    shared_uuid_groups: 0
  })
}));
import { DropEntity } from '@/entities/IDrop';
import { applyWaveScoreInputIndexSchema } from './wave-score-input-index-schema';
jest.mock('./wave-score-input-index-schema', () => ({
  applyWaveScoreInputIndexSchema: jest.fn().mockResolvedValue(1)
}));
import { getDataSource } from '@/db';
import { CompetitionLifecycleEventEntity } from '@/entities/ICompetition';
jest.mock('./competition-vote-activity-schema', () => ({
  expandCompetitionVoteHistory: jest.fn().mockResolvedValue(undefined)
}));
import { moderationRetentionSchemaDb } from './moderation-retention-schema.db';
import { applyClaimsMediaUploadSchema } from './claims-media-schema';
import { NftLinkEntity } from '@/entities/INftLink';
import { applyNftLinkPageRetrySchema } from './nft-link-page-retry-schema';
jest.mock('@/db', () => {
  const synchronize = jest.fn().mockResolvedValue(undefined);
  return { getDataSource: () => ({ synchronize }) };
});
// The bounded sync has its own tests; here it stands for synchronize().
jest.mock('@/db/bounded-schema-sync', () => ({
  synchronizeSchemaBounded: jest.fn(
    (dataSource: { synchronize: () => Promise<void> }) =>
      dataSource.synchronize()
  )
}));

jest.mock('./nft-link-page-retry-schema', () => ({
  applyNftLinkPageRetrySchema: jest.fn().mockResolvedValue(1)
}));

import { runE2eeBlobMigrationScope } from './e2ee-blob-migration-scope';
import { E2eeBlobChunkEntity, E2eeBlobEntity } from '@/entities/IE2ee';
jest.mock('./e2ee-blob-migration-scope', () => ({
  ...jest.requireActual('./e2ee-blob-migration-scope'),
  runE2eeBlobMigrationScope: jest.fn().mockResolvedValue({
    mode: 'dry-run',
    examined: 0
  })
}));

jest.mock('./claims-media-schema', () => ({
  applyClaimsMediaUploadSchema: jest.fn().mockResolvedValue(2)
}));

jest.mock('@/sentry.context', () => ({
  wrapLambdaHandler: (fn: (event: unknown) => Promise<unknown>) => fn
}));
jest.mock('@/logging', () => {
  const info = jest.fn();
  return { Logger: { get: () => ({ info }) }, info };
});
jest.mock('@/secrets', () => ({
  doInDbContext: jest.fn(async (fn: () => Promise<unknown>) => fn())
}));
jest.mock('@/app-features', () => ({
  appFeatures: { isDbMigrateDisabled: jest.fn(() => false) }
}));
jest.mock('@/content-moderation/content-moderation.db', () => ({
  contentModerationDb: {
    deleteExpiredPrePublicationChecks: jest.fn().mockResolvedValue(0)
  }
}));
jest.mock('@/content-moderation/moderation-review.db', () => ({
  moderationReviewDb: { retain: jest.fn().mockResolvedValue(undefined) }
}));
jest.mock('./moderation-retention-schema.db', () => ({
  moderationRetentionSchemaDb: {
    missingColumns: jest.fn().mockResolvedValue([])
  }
}));
jest.mock('db-migrate', () => {
  const up = jest.fn().mockResolvedValue(undefined);
  return { up, getInstance: jest.fn(() => ({ up })) };
});

const migrations = jest.requireMock('db-migrate') as {
  getInstance: jest.Mock;
  up: jest.Mock;
};
const logInfo = (jest.requireMock('@/logging') as { info: jest.Mock }).info;
const invoke = handler as (event: unknown) => Promise<unknown>;
const scheduledEvent = {
  source: 'aws.events',
  'detail-type': 'Scheduled Event'
};

// jest.clearAllMocks keeps queued once-values. Reset the database context
// mock before every test in this file, so a rejection one test queued but
// never consumed cannot reach the next test.
beforeEach(() => {
  jest
    .mocked(doInDbContext)
    .mockReset()
    .mockImplementation(async (fn) => fn());
});

describe('dbMigrationsLoop explicit schema scope', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(moderationRetentionSchemaDb.missingColumns)
      .mockResolvedValue([]);
  });

  it('limits chat approval to its own additive schema plan', async () => {
    await expect(invoke({ schema_scope: 'e2ee-pq' })).resolves.toEqual({
      schema_scope: 'e2ee-pq'
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: PQ_CHAT_ENTITIES,
      syncEntities: true,
      skipRedis: true,
      schemaSync: { allowStatement: allowPqChatStatement }
    });
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it.each([
    'competition-history-preparation',
    'competition-runtime-schema',
    'competition-runtime-retirement',
    'competition-vote-activity-schema',
    'competition-vote-activity-backfill',
    'competition-vote-activity-enable-reads',
    'competition-vote-activity-retire-writes',
    'competition-vote-activity-resume-writes',
    'wave-hub-configuration-preparation',
    'wave-hub-configuration-finalize',
    'membership-refresh',
    'membership-evaluator-index',
    'membership-runtime-control'
  ])('rejects retired %s before opening the database', async (scope) => {
    await expect(invoke({ schema_scope: scope })).rejects.toThrow(
      'Unsupported database schema scope'
    );
    expect(doInDbContext).not.toHaveBeenCalled();
  });

  it('runs the operator-only E2EE blob migration without synchronization or maintenance', async () => {
    const event = { schema_scope: 'e2ee-blobs-to-s3', live: true };
    await expect(invoke(event)).resolves.toEqual({
      schema_scope: 'e2ee-blobs-to-s3',
      mode: 'dry-run',
      examined: 0
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [E2eeBlobEntity, E2eeBlobChunkEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(runE2eeBlobMigrationScope).toHaveBeenCalledWith(event);
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('never runs the E2EE blob migration from the schedule', async () => {
    await expect(
      invoke({ ...scheduledEvent, schema_scope: 'e2ee-blobs-to-s3' })
    ).rejects.toThrow('Unsupported database schema scope');
    expect(runE2eeBlobMigrationScope).not.toHaveBeenCalled();
  });

  it('adds only the online wave score index without synchronization or maintenance', async () => {
    await expect(
      invoke({ schema_scope: 'wave-score-input-index' })
    ).resolves.toEqual({
      schema_scope: 'wave-score-input-index'
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [DropEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyWaveScoreInputIndexSchema).toHaveBeenCalledTimes(1);
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('propagates an online index failure without acknowledging the schema scope', async () => {
    jest
      .mocked(applyWaveScoreInputIndexSchema)
      .mockRejectedValueOnce(new Error('index busy'));
    await expect(
      invoke({ schema_scope: 'wave-score-input-index' })
    ).rejects.toThrow('index busy');
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
  });

  it('applies only the wallet activity indexes and reports the changes', async () => {
    await expect(
      invoke({ schema_scope: 'market-depth-wallet-activity-indexes' })
    ).resolves.toEqual({
      schema_scope: 'market-depth-wallet-activity-indexes',
      changed_indexes: 2
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [MarketDepthEventEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyMarketDepthWalletActivityIndexes).toHaveBeenCalledTimes(1);
    expect(applyMarketDepthCollectionActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthTokenKindActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthKindFirstActivityIndex).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the collection activity index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'market-depth-collection-activity-index' })
    ).resolves.toEqual({
      schema_scope: 'market-depth-collection-activity-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [MarketDepthEventEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyMarketDepthCollectionActivityIndex).toHaveBeenCalledTimes(1);
    expect(applyMarketDepthWalletActivityIndexes).not.toHaveBeenCalled();
    expect(applyMarketDepthTokenKindActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthKindFirstActivityIndex).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the token kind activity index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'market-depth-token-kind-activity-index' })
    ).resolves.toEqual({
      schema_scope: 'market-depth-token-kind-activity-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [MarketDepthEventEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyMarketDepthTokenKindActivityIndex).toHaveBeenCalledTimes(1);
    expect(applyMarketDepthKindFirstActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthCollectionActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthWalletActivityIndexes).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the profile rating rater index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'profile-rating-rater-index' })
    ).resolves.toEqual({
      schema_scope: 'profile-rating-rater-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [IdentityChainRatingEventEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyProfileRatingRaterIndex).toHaveBeenCalledTimes(1);
    expect(applyTransactionsAddressDateIndexes).not.toHaveBeenCalled();
    expect(applyMarketDepthWalletActivityIndexes).not.toHaveBeenCalled();
    expect(applyWaveScoreInputIndexSchema).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the profile activity log wave index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'profile-activity-log-wave-index' })
    ).resolves.toEqual({
      schema_scope: 'profile-activity-log-wave-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [ProfileActivityLog],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyProfileActivityLogWaveIndex).toHaveBeenCalledTimes(1);
    expect(applyProfileRatingRaterIndex).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('syncs only the outbox, builds its created entry index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'competition-outbox-created-entry-index' })
    ).resolves.toEqual({
      schema_scope: 'competition-outbox-created-entry-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [CompetitionOutboxEntity],
      syncEntities: true,
      skipRedis: true,
      schemaSync: {
        allowStatement: isCompetitionOutboxCreatedEntryColumnStatement
      }
    });
    expect(applyCompetitionOutboxCreatedEntryIndex).toHaveBeenCalledTimes(1);
    expect(applyProfileRatingRaterIndex).not.toHaveBeenCalled();
    expect(applyTransactionsAddressDateIndexes).not.toHaveBeenCalled();
    expect(applyWaveScoreInputIndexSchema).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('passes an approved plan hash to the outbox sync of the created entry index scope', async () => {
    const approved = 'd'.repeat(64);
    await invoke({
      schema_scope: 'competition-outbox-created-entry-index',
      approved_destructive_plan_sha256: approved
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [CompetitionOutboxEntity],
      syncEntities: true,
      skipRedis: true,
      schemaSync: {
        acknowledgedDestructivePlanSha256: approved,
        allowStatement: isCompetitionOutboxCreatedEntryColumnStatement
      }
    });
  });

  it('applies only the transactions address date indexes and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'transactions-address-date-indexes' })
    ).resolves.toEqual({
      schema_scope: 'transactions-address-date-indexes',
      changed_indexes: 2
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [Transaction],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyTransactionsAddressDateIndexes).toHaveBeenCalledTimes(1);
    expect(applyMarketDepthWalletActivityIndexes).not.toHaveBeenCalled();
    expect(applyWaveScoreInputIndexSchema).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the competition vote history retained indexes and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'competition-vote-history-retained-indexes' })
    ).resolves.toEqual({
      schema_scope: 'competition-vote-history-retained-indexes',
      changed_indexes: 2
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [CompetitionVoteHistoryEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyCompetitionVoteHistoryRetainedIndexes).toHaveBeenCalledTimes(1);
    expect(applyTransactionsAddressDateIndexes).not.toHaveBeenCalled();
    expect(applyWaveScoreInputIndexSchema).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the distribution phases index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'distribution-normalized-phases-index' })
    ).resolves.toEqual({
      schema_scope: 'distribution-normalized-phases-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [DistributionNormalized],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyDistributionNormalizedPhasesIndex).toHaveBeenCalledTimes(1);
    expect(applyTransactionsAddressDateIndexes).not.toHaveBeenCalled();
    expect(applyWaveScoreInputIndexSchema).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('applies only the kind-first activity index and reports the change', async () => {
    await expect(
      invoke({ schema_scope: 'market-depth-kind-first-activity-index' })
    ).resolves.toEqual({
      schema_scope: 'market-depth-kind-first-activity-index',
      changed_indexes: 1
    });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [MarketDepthEventEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyMarketDepthKindFirstActivityIndex).toHaveBeenCalledTimes(1);
    expect(applyMarketDepthTokenKindActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthCollectionActivityIndex).not.toHaveBeenCalled();
    expect(applyMarketDepthWalletActivityIndexes).not.toHaveBeenCalled();
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('executes only the inspected NFT retry schema and skips all unrelated work', async () => {
    await expect(
      invoke({ schema_scope: 'nft-link-page-retry' })
    ).resolves.toEqual({ schema_scope: 'nft-link-page-retry' });
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      entities: [NftLinkEntity],
      syncEntities: false,
      skipRedis: true
    });
    expect(applyNftLinkPageRetrySchema).toHaveBeenCalledTimes(1);
    expect(applyClaimsMediaUploadSchema).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(
      contentModerationDb.deleteExpiredPrePublicationChecks
    ).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
    expect(moderationRetentionSchemaDb.missingColumns).not.toHaveBeenCalled();
  });

  it('does not acknowledge an NFT schema guard failure or fall through to maintenance', async () => {
    jest
      .mocked(applyNftLinkPageRetrySchema)
      .mockRejectedValueOnce(new Error('synthetic drift'));
    await expect(
      invoke({ schema_scope: 'nft-link-page-retry' })
    ).rejects.toThrow('synthetic drift');
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it.each([
    {
      scope: 'wallet-transfer-analysis',
      entities: [
        WalletTransferAnalysisStateEntity,
        WalletTransferPairDailyEntity,
        WalletTransferWalletDailyEntity
      ]
    },
    { scope: 'claims-media-upload', entities: [MintingClaimEntity] },
    {
      scope: 'competition-score-resets',
      entities: [CompetitionScoreResetEntity, CompetitionScoreResetStateEntity]
    },
    {
      scope: 'competition-lifecycle-events',
      entities: [CompetitionLifecycleEventEntity]
    },
    {
      scope: 'voting-credit-returns',
      entities: [VotingCreditReleaseEntity, VotingCreditReleaseRecipientEntity]
    },
    {
      scope: 'validator-wallets',
      entities: [
        ValidatorRosterDayEntity,
        ValidatorWalletDayEntity,
        ValidatorWalletEntity
      ]
    },
    {
      scope: 'validator-accounts',
      entities: [
        ValidatorRosterDayEntity,
        ValidatorAccountDayEntity,
        ValidatorAccountEntity
      ]
    },
    {
      scope: 'identity-content',
      entities: [
        IdentityContentPinEntity,
        IdentityContentWatchStateEntity,
        IdentityContentUploadEntity,
        IdentityContentBlockEntity
      ]
    },
    {
      scope: 'market-depth-publication-lock',
      entities: [MarketDepthPublicationLockEntity]
    },
    {
      scope: 'competition-entry-edit-window',
      entities: [CompetitionEntryContentVersionEntity]
    }
  ])(
    'synchronizes only the $scope entities and skips all unrelated work',
    async ({ scope, entities }) => {
      await expect(invoke({ schema_scope: scope })).resolves.toEqual({
        schema_scope: scope
      });
      expect(doInDbContext).toHaveBeenCalledTimes(1);
      expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
        logger: expect.anything(),
        entities,
        syncEntities: scope !== 'claims-media-upload',
        skipRedis: true
      });
      expect(applyClaimsMediaUploadSchema).toHaveBeenCalledTimes(
        scope === 'claims-media-upload' ? 1 : 0
      );
      expect(applyNftLinkPageRetrySchema).not.toHaveBeenCalled();
      expect(migrations.getInstance).not.toHaveBeenCalled();
      expect(
        contentModerationDb.deleteExpiredPrePublicationChecks
      ).not.toHaveBeenCalled();
      expect(moderationReviewDb.retain).not.toHaveBeenCalled();
      expect(moderationRetentionSchemaDb.missingColumns).not.toHaveBeenCalled();
    }
  );

  it('stops full sync before destructive column removal when operator cleanup is pending', async () => {
    jest
      .mocked(assertCompetitionSchemaSyncSafe)
      .mockRejectedValueOnce(new Error('operator cleanup required'));
    await expect(invoke({ schema_scope: 'full' })).rejects.toThrow(
      'operator cleanup required'
    );
    expect(getDataSource().synchronize).not.toHaveBeenCalled();
    expect(
      compatibilityFacade.installLegacyCompetitionGetFacade
    ).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it.each(['wave-id-columns', 'wave-creator-follows'])(
    'stops %s when migrations are disabled',
    async (scope) => {
      jest
        .requireMock('@/app-features')
        .appFeatures.isDbMigrateDisabled.mockReturnValueOnce(true);
      await expect(invoke({ schema_scope: scope })).rejects.toThrow(
        'Wave id migrations are disabled'
      );
      expect(widenWaveIdColumnsBeforeSchemaSync).not.toHaveBeenCalled();
      expect(migrations.getInstance).not.toHaveBeenCalled();
    }
  );

  it('isolates the Wave peer operator from schema synchronization and unrelated work', async () => {
    const event = { schema_scope: 'wave-peer-pilot-schema' };
    jest.mocked(wavePeerOperator).mockResolvedValueOnce(event);
    await expect(invoke(event)).resolves.toEqual(event);
    expect(wavePeerOperator).toHaveBeenCalledWith(event);
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      syncEntities: false,
      skipRedis: true
    });
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });
  it('widens the columns before mirror deployment without backfilling follows', async () => {
    const event = { schema_scope: 'wave-id-columns' };
    await expect(invoke(event)).resolves.toEqual(event);
    expect(widenWaveIdColumnsBeforeSchemaSync).toHaveBeenCalledTimes(1);
    expect(migrations.getInstance).not.toHaveBeenCalled();
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('runs only the packaged wave migrations against the usual ledger', async () => {
    const event = { schema_scope: 'wave-creator-follows' };
    await expect(invoke(event)).resolves.toEqual(event);
    expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
      logger: expect.anything(),
      syncEntities: false,
      skipRedis: true
    });
    expect(migrations.getInstance).toHaveBeenCalledWith(true, {
      config: './database.json',
      env: 'main',
      cmdOptions: { 'migrations-dir': './wave-id-migrations' }
    });
    expect(migrations.up).toHaveBeenCalledTimes(1);
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
  });

  it('propagates wave migration errors without falling back to a full sync', async () => {
    const failure = new Error('column preflight failed');
    migrations.up.mockRejectedValueOnce(failure);
    await expect(invoke({ schema_scope: 'wave-creator-follows' })).rejects.toBe(
      failure
    );
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
  });

  it('stops before TypeORM sync if widening the wave id columns fails', async () => {
    jest
      .mocked(widenWaveIdColumnsBeforeSchemaSync)
      .mockRejectedValueOnce(new Error('wave id column widening failed'));

    await expect(invoke({ schema_scope: 'full' })).rejects.toThrow(
      'wave id column widening failed'
    );
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it('widens the wave id columns after the consolidation keys and before the sync', async () => {
    await expect(invoke({ schema_scope: 'full' })).resolves.toBeUndefined();
    const firstCall = (fn: unknown) =>
      jest.mocked(fn as jest.Mock).mock.invocationCallOrder[0];
    expect(widenWaveIdColumnsBeforeSchemaSync).toHaveBeenCalledTimes(1);
    expect(firstCall(widenConsolidationKeysBeforeSchemaSync)).toBeLessThan(
      firstCall(widenWaveIdColumnsBeforeSchemaSync)
    );
    expect(firstCall(widenWaveIdColumnsBeforeSchemaSync)).toBeLessThan(
      firstCall(getDataSource().synchronize)
    );
  });

  it('stops before TypeORM sync if widening global TDH history fails', async () => {
    jest
      .mocked(widenGlobalTdhHistoryBeforeSchemaSync)
      .mockRejectedValueOnce(new Error('TDH history table busy'));

    await expect(invoke({ schema_scope: 'full' })).rejects.toThrow(
      'TDH history table busy'
    );
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it('stops before TypeORM sync if widening consolidation keys fails', async () => {
    jest
      .mocked(widenConsolidationKeysBeforeSchemaSync)
      .mockRejectedValueOnce(new Error('Specified key was too long'));

    await expect(invoke({ schema_scope: 'full' })).rejects.toThrow(
      'Specified key was too long'
    );
    expect(synchronizeSchemaBounded).not.toHaveBeenCalled();
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { schema_scope: 'full' }])(
    'preserves full manual migration behavior for %j',
    async (event) => {
      await expect(invoke(event)).resolves.toBeUndefined();
      expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
        logger: expect.anything(),
        entities: Object.values(Entities),
        syncEntities: false
      });
      expect(assertCompetitionSchemaSyncSafe).toHaveBeenCalledTimes(1);
      expect(widenGlobalTdhHistoryBeforeSchemaSync).toHaveBeenCalledTimes(1);
      expect(widenConsolidationKeysBeforeSchemaSync).toHaveBeenCalledTimes(1);
      expect(
        jest.mocked(widenConsolidationKeysBeforeSchemaSync).mock
          .invocationCallOrder[0]
      ).toBeLessThan(
        jest.mocked(getDataSource().synchronize).mock.invocationCallOrder[0]
      );
      expect(
        jest.mocked(widenGlobalTdhHistoryBeforeSchemaSync).mock
          .invocationCallOrder[0]
      ).toBeLessThan(
        jest.mocked(getDataSource().synchronize).mock.invocationCallOrder[0]
      );
      expect(getDataSource().synchronize).toHaveBeenCalledTimes(1);
      expect(applyWaveScoreInputIndexSchema).toHaveBeenCalledTimes(1);
      expect(applyMarketDepthWalletActivityIndexes).toHaveBeenCalledTimes(1);
      expect(applyMarketDepthCollectionActivityIndex).toHaveBeenCalledTimes(1);
      expect(applyMarketDepthTokenKindActivityIndex).toHaveBeenCalledTimes(1);
      expect(applyMarketDepthKindFirstActivityIndex).toHaveBeenCalledTimes(1);
      expect(applyProfileRatingRaterIndex).toHaveBeenCalledTimes(1);
      // A large, busy table: only its own scope builds this index.
      expect(applyProfileActivityLogWaveIndex).not.toHaveBeenCalled();
      expect(applyCompetitionOutboxCreatedEntryIndex).toHaveBeenCalledTimes(1);
      expect(
        jest.mocked(getDataSource().synchronize).mock.invocationCallOrder[0]
      ).toBeLessThan(
        jest.mocked(applyCompetitionOutboxCreatedEntryIndex).mock
          .invocationCallOrder[0]
      );
      expect(applyTransactionsAddressDateIndexes).toHaveBeenCalledTimes(1);
      expect(applyCompetitionVoteHistoryRetainedIndexes).toHaveBeenCalledTimes(
        1
      );
      expect(applyDistributionNormalizedPhasesIndex).not.toHaveBeenCalled();
      expect(
        compatibilityFacade.installLegacyCompetitionGetFacade
      ).toHaveBeenCalledTimes(1);
      expect(migrations.getInstance).toHaveBeenCalledWith(true, {
        config: './database.json',
        env: 'main'
      });
      expect(migrations.up).toHaveBeenCalledTimes(1);
      expect(
        jest.mocked(getDataSource().synchronize).mock.invocationCallOrder[0]
      ).toBeLessThan(
        jest.mocked(compatibilityFacade.installLegacyCompetitionGetFacade).mock
          .invocationCallOrder[0]
      );
      expect(
        jest.mocked(compatibilityFacade.installLegacyCompetitionGetFacade).mock
          .invocationCallOrder[0]
      ).toBeLessThan(migrations.up.mock.invocationCallOrder[0]);
      expect(
        contentModerationDb.deleteExpiredPrePublicationChecks
      ).toHaveBeenCalledTimes(1);
      expect(moderationReviewDb.retain).toHaveBeenCalledTimes(1);
      expect(moderationRetentionSchemaDb.missingColumns).toHaveBeenCalledTimes(
        1
      );
    }
  );

  it.each([scheduledEvent, { schema_scope: 'maintenance' }])(
    'preserves maintenance without migrations or schema synchronization for %j',
    async (event) => {
      await expect(invoke(event)).resolves.toEqual(
        'schema_scope' in event ? { schema_scope: 'maintenance' } : undefined
      );
      expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
        logger: expect.anything(),
        entities: Object.values(Entities),
        syncEntities: false
      });
      expect(getDataSource().synchronize).not.toHaveBeenCalled();
      expect(
        pushNotificationCancellationsDb.deleteExpired
      ).toHaveBeenCalledTimes(1);
      // Scheduled maintenance also cleans up unused viewer group sets.
      expect(deleteUnusedViewerGroupSets).toHaveBeenCalledTimes(1);
      expect(widenConsolidationKeysBeforeSchemaSync).not.toHaveBeenCalled();
      expect(widenWaveIdColumnsBeforeSchemaSync).not.toHaveBeenCalled();
      expect(migrations.getInstance).not.toHaveBeenCalled();
      expect(
        contentModerationDb.deleteExpiredPrePublicationChecks
      ).toHaveBeenCalledTimes(1);
      expect(moderationReviewDb.retain).toHaveBeenCalledTimes(1);
      expect(moderationRetentionSchemaDb.missingColumns).toHaveBeenCalledTimes(
        1
      );
    }
  );

  it('keeps existing scheduled maintenance while explicitly skipping moderation retention pending its schema', async () => {
    jest
      .mocked(moderationRetentionSchemaDb.missingColumns)
      .mockResolvedValue([
        'content_moderation_items.id',
        'content_moderation_audit_log.item_id'
      ]);
    await expect(invoke(scheduledEvent)).resolves.toBeUndefined();
    expect(
      contentModerationDb.deleteExpiredPrePublicationChecks
    ).toHaveBeenCalledTimes(1);
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
    expect(moderationRetentionSchemaDb.missingColumns).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith(
      '[SKIPPED MODERATION REVIEW RETENTION: PENDING SCHEMA] content_moderation_items.id, content_moderation_audit_log.item_id'
    );
    expect(migrations.getInstance).not.toHaveBeenCalled();
  });

  it('surfaces schema inspection failures instead of treating them as pending schema', async () => {
    const failure = new Error('Synthetic metadata permission failure');
    jest
      .mocked(moderationRetentionSchemaDb.missingColumns)
      .mockRejectedValueOnce(failure);
    await expect(invoke(scheduledEvent)).rejects.toBe(failure);
    expect(moderationReviewDb.retain).not.toHaveBeenCalled();
    expect(logInfo).not.toHaveBeenCalledWith(
      expect.stringContaining('PENDING SCHEMA')
    );
  });

  describe('destructive schema plan acknowledgement', () => {
    const approved = 'c'.repeat(64);

    it('passes an approved plan hash to the full schema sync', async () => {
      await expect(
        invoke({
          schema_scope: 'full',
          approved_destructive_plan_sha256: approved
        })
      ).resolves.toBeUndefined();
      expect(synchronizeSchemaBounded).toHaveBeenCalledWith(getDataSource(), {
        acknowledgedDestructivePlanSha256: approved
      });
    });

    it('passes no acknowledgement when the payload has none', async () => {
      await invoke({ schema_scope: 'full' });
      expect(synchronizeSchemaBounded).toHaveBeenCalledWith(getDataSource(), {
        acknowledgedDestructivePlanSha256: null
      });
    });

    it('passes an approved plan hash to an entity-scoped sync', async () => {
      await expect(
        invoke({
          schema_scope: 'voting-credit-returns',
          approved_destructive_plan_sha256: approved
        })
      ).resolves.toEqual({ schema_scope: 'voting-credit-returns' });
      expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
        logger: expect.anything(),
        entities: [
          VotingCreditReleaseEntity,
          VotingCreditReleaseRecipientEntity
        ],
        syncEntities: true,
        skipRedis: true,
        schemaSync: { acknowledgedDestructivePlanSha256: approved }
      });
    });

    it('passes an approved plan hash to the entry edit window sync', async () => {
      await expect(
        invoke({
          schema_scope: 'competition-entry-edit-window',
          approved_destructive_plan_sha256: approved
        })
      ).resolves.toEqual({ schema_scope: 'competition-entry-edit-window' });
      expect(doInDbContext).toHaveBeenCalledWith(expect.any(Function), {
        logger: expect.anything(),
        entities: [CompetitionEntryContentVersionEntity],
        syncEntities: true,
        skipRedis: true,
        schemaSync: { acknowledgedDestructivePlanSha256: approved }
      });
    });

    it.each(['', 'C'.repeat(64), 'c'.repeat(63), null, 42, {}])(
      'rejects acknowledgement %j before opening a database context',
      async (value) => {
        await expect(
          invoke({
            schema_scope: 'full',
            approved_destructive_plan_sha256: value
          })
        ).rejects.toThrow('approved_destructive_plan_sha256 must be');
        expect(doInDbContext).not.toHaveBeenCalled();
      }
    );

    it('rejects an acknowledgement on a scheduled event', async () => {
      await expect(
        invoke({
          ...scheduledEvent,
          approved_destructive_plan_sha256: approved
        })
      ).rejects.toThrow('approved_destructive_plan_sha256 must be');
      expect(doInDbContext).not.toHaveBeenCalled();
    });
  });

  it.each(['', 'unknown', null, undefined, {}, 42])(
    'rejects unknown explicit scope %j before opening a database context',
    async (scope) => {
      await expect(invoke({ schema_scope: scope })).rejects.toThrow(
        'Unsupported database schema scope'
      );
      expect(doInDbContext).not.toHaveBeenCalled();
    }
  );

  it('accepts the entry edit window scope only by its exact name', async () => {
    await expect(
      invoke({ schema_scope: 'competition-entry-edit-window' })
    ).resolves.toEqual({ schema_scope: 'competition-entry-edit-window' });
    expect(doInDbContext).toHaveBeenCalledTimes(1);
    for (const scope of [
      'Competition-Entry-Edit-Window',
      ' competition-entry-edit-window',
      'competition-entry-edit-window\n',
      'competition-entry-edit',
      'competition-entry-edit-window-full'
    ]) {
      await expect(invoke({ schema_scope: scope })).rejects.toThrow(
        'Unsupported database schema scope'
      );
    }
    expect(doInDbContext).toHaveBeenCalledTimes(1);
  });

  it.each([
    'full',
    'maintenance',
    'nft-history-events',
    'nft-history-replay',
    'competition-score-resets',
    'competition-score-resets-backfill',
    'wallet-transfer-analysis',
    'claims-media-upload',
    'nft-link-page-retry',
    'market-depth-publication-lock',
    'market-depth-wallet-activity-indexes',
    'market-depth-collection-activity-index',
    'market-depth-token-kind-activity-index',
    'market-depth-kind-first-activity-index',
    'transactions-address-date-indexes',
    'competition-vote-history-retained-indexes',
    'distribution-normalized-phases-index',
    'profile-activity-log-wave-index',
    'voting-credit-returns',
    'competition-entry-edit-window',
    'validator-wallets',
    'validator-accounts',
    'identity-content',
    'wave-peer-pilot-schema',
    'wave-id-columns',
    'wave-creator-follows',
    'wave-hub-configuration-preparation',
    'wave-hub-configuration-finalize',
    'membership-refresh',
    'membership-evaluator-index',
    'membership-runtime-control'
  ])('rejects explicit %s scope on scheduled events', async (scope) => {
    await expect(
      invoke({ ...scheduledEvent, schema_scope: scope })
    ).rejects.toThrow('Unsupported database schema scope');
    expect(doInDbContext).not.toHaveBeenCalled();
  });

  it.each([
    'wallet-transfer-analysis',
    'claims-media-upload',
    'market-depth-publication-lock',
    'voting-credit-returns',
    'competition-entry-edit-window',
    'validator-wallets',
    'validator-accounts',
    'identity-content'
  ])(
    'propagates %s schema synchronization failure without starting maintenance',
    async (scope) => {
      const failure = new Error('Synthetic schema failure');
      jest.mocked(doInDbContext).mockRejectedValueOnce(failure);
      await expect(invoke({ schema_scope: scope })).rejects.toBe(failure);
      expect(doInDbContext).toHaveBeenCalledTimes(1);
      expect(migrations.getInstance).not.toHaveBeenCalled();
    }
  );
});

it('syncs only the additive NFT history event table in its explicit scope', async () => {
  jest.clearAllMocks();
  await invoke({ schema_scope: 'nft-history-events' });
  expect(doInDbContext).toHaveBeenCalledWith(
    expect.any(Function),
    expect.objectContaining({
      entities: [Entities.NFTHistoryEventEntity],
      syncEntities: true,
      skipRedis: true
    })
  );
  expect(getDataSource().synchronize).not.toHaveBeenCalled();
});

it('syncs only the replay job table in the explicit NFT history replay scope', async () => {
  jest.clearAllMocks();
  await invoke({ schema_scope: 'nft-history-replay' });
  expect(doInDbContext).toHaveBeenCalledWith(
    expect.any(Function),
    expect.objectContaining({
      entities: [Entities.NFTHistoryReplayJobEntity],
      syncEntities: true,
      skipRedis: true
    })
  );
  expect(getDataSource().synchronize).not.toHaveBeenCalled();
});

it('leaves the identity content tables to their own scope, out of the full sync', () => {
  // The full scope and the test and rebuild schemas sync every entity
  // entities.ts exports; only the identity-content scope may create these.
  const fullSync = new Set<unknown>(Object.values(Entities));
  const fullSyncTables = getMetadataArgsStorage()
    .tables.filter((table) => fullSync.has(table.target))
    .map((table) => table.name ?? '');
  expect(fullSyncTables.length).toBeGreaterThan(0);
  expect(
    fullSyncTables.filter((name) => name.startsWith('identity_content_'))
  ).toEqual([]);
  for (const entity of [
    IdentityContentPinEntity,
    IdentityContentWatchStateEntity,
    IdentityContentUploadEntity,
    IdentityContentBlockEntity
  ]) {
    expect(fullSync.has(entity)).toBe(false);
  }
});
