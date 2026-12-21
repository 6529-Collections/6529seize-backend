import 'reflect-metadata';
import { buildTransaction } from '@/tests/test.transactions.helpers';
import { TransactionsDiscoveryDb } from '@/transactions/transactions.discovery.db';
import {
  ADDRESS_CONSOLIDATION_KEY,
  CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE,
  MEMES_SEASONS_TABLE,
  NFT_OWNERS_CONSOLIDATION_TABLE,
  NFT_OWNERS_SYNC_STATE_TABLE,
  DISTRIBUTION_NORMALIZED_TABLE,
  DISTRIBUTION_TABLE,
  DROP_FORGE_JOBS_TABLE,
  DROP_FORGE_PREPARATIONS_TABLE,
  IDENTITIES_TABLE,
  SUBSCRIPTIONS_ID_KEY_MAP_TABLE,
  SUBSCRIPTION_DEFERRED_WRITES_TABLE,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  MINT_LOG_CARD_HEADS_TABLE,
  MINT_LOG_HEAD_TABLE,
  MINTING_MERKLE_PROOFS_TABLE,
  MINTING_MERKLE_ROOTS_TABLE,
  NULL_ADDRESS,
  SUBSCRIPTIONS_ADDRESS,
  SUBSCRIPTIONS_BALANCES_TABLE,
  SUBSCRIPTIONS_ID_BALANCES_TABLE,
  SUBSCRIPTIONS_ID_LOGS_TABLE,
  SUBSCRIPTIONS_ID_MODE_TABLE,
  SUBSCRIPTIONS_ID_NFTS_TABLE,
  SUBSCRIPTIONS_ID_CURSORS_TABLE,
  SUBSCRIPTIONS_ID_STATE_TABLE,
  SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
  SUBSCRIPTIONS_ID_REDEEMED_TABLE,
  SUBSCRIPTIONS_ID_REPORTS_TABLE,
  SUBSCRIPTIONS_ID_TOP_UP_TABLE,
  SIGNED_RECORD_HEADS_TABLE,
  SIGNED_RECORD_LOG_ENTRIES_TABLE,
  SUBSCRIPTIONS_MODE_TABLE,
  SUBSCRIPTIONS_NFTS_FINAL_TABLE,
  SUBSCRIPTIONS_NFTS_TABLE,
  SUBSCRIPTIONS_TOP_UP_TABLE,
  TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE,
  TRANSACTIONS_TABLE
} from '@/constants';
import { connect, disconnect } from '@/db';
import * as nftsDb from '@/nftsLoop/db.nfts';
import { Logger } from '@/logging';
import * as Entities from '@/entities/entities';
import { sqlExecutor } from '@/sql-executor';
import {
  deferSubscriptionWrites,
  executorSink
} from '@/subscription-key-width/subscription-deferred-writes';
import {
  getPublicSubscriptions,
  resetAllowlist
} from '@/api/subscriptions/api.subscriptions.allowlist';
import { dropForgeJobsRepository } from '@/drop-forge/drop-forge.jobs.repository';
import { dropForgePreparationRepository } from '@/drop-forge/drop-forge.preparation.repository';
import * as journalModule from '../timeline/journal';
import { updateSubscriptions } from '@/subscriptionsDaily/subscriptions';
import { describeWithSeed } from '@/tests/_setup/seed';
import { redeemSubscriptions } from '@/transactionsProcessingLoop/subscriptions';
import { mirrorIdentityDirectory } from '../identity/identity-directory';
import { makeChoice } from '../identity/identity-choices';
import {
  claimSubscriptionWrites,
  closeSubscriptionWrites,
  openSubscriptionWrites,
  releaseSubscriptionWrites,
  renewSubscriptionWrites,
  scheduleIdentitySwitch,
  SHADOW_ENV,
  SubscriptionsIdentitySwitch,
  subscriptionsIdentitySwitch,
  suspendIdentityTables,
  SWITCH_CUT_WINDOW_MS,
  subscriptionWritePathNow
} from '../identity/identity-switch';
import { cutOpeningFiles } from '../opening/opening-build';
import { compareAndMarkVerified } from '../opening/opening-compare';
import {
  IDENTITY_DATA_TABLES,
  loadOpeningFiles,
  parseOpeningFiles,
  REDEMPTION_CURSOR_ID
} from '../opening/opening-load';
import { suspendWithJournal } from '../opening/suspend';
import {
  JournalSource,
  rebuildIdentityTables,
  setJournalSource,
  verifyPostedJournal
} from '../opening/rebuild';
import type { EthereumFacts } from '../timeline/journal-verify';
import {
  identityTablesHash,
  journal,
  journalBefore,
  journalBodyOf,
  journalCheckpoint,
  JOURNAL_PART_MAX_BYTES,
  journalPosting,
  JOURNAL_POSTING_MAX_AGE_MS,
  journalPostingProbe
} from '../timeline/journal';
import { recordLogDb } from '@/signed-records/record-log/record-log.db';
import {
  RecordLogSegmenter,
  RecordsWavePoster
} from '@/signed-records/record-log/record-log.service';
import { creditIdentityTopUps } from './identity-top-ups';
import {
  fetchDetailsForConsolidationKey,
  fetchMemeSubscriptionCount,
  fetchUpcomingMemeSubscriptions,
  fetchUpcomingMemeSubscriptionStatusForConsolidationKey,
  fetchUpcomingMemeSubscriptionCounts,
  updateSubscription,
  updateSubscriptionCount,
  fetchFinalSubscription,
  fetchLogsForConsolidationKey,
  fetchRankedFinalSubscriptions,
  fetchRedeemedSubscriptionsForConsolidationKey,
  fetchSubscriptionUploads,
  fetchTopUpsForConsolidationKey,
  hasUnassignedFinalSubscriptions
} from '@/api/subscriptions/api.subscriptions.db';
import { readinessAllocations } from '@/drop-forge/drop-forge.readiness.repository';
import { walletDistributionAllocationsDb } from '@/api/distributions/wallet-distribution-allocations.db';
import { fetchMintingAirdrops } from '@/api/minting-claims/api.minting-claims.db';
import { resetAllowlistRows } from '@/api/subscriptions/api.subscriptions.allowlist';
import { MintStateReader } from '@/mint-log/mint-log-capture';
import { mintCard } from '@/mint-log/mint-log-parts';
import type {
  MintRecordLogEntry,
  MintRecordLogPort
} from '@/mint-log/mint-log-ports';
import {
  loggedPreparationReset,
  loggedPreparationWrite
} from '@/mint-log/mint-log-preparation';
import { MintLogRebuilder } from '@/mint-log/mint-log-rebuild';
import { MintLogRecorder, MintWriteSpec } from '@/mint-log/mint-log-recorder';
import type { MintLogEntryBody, MintLogKind } from '@/mint-log/mint-log.types';
import {
  runIdentityRedemptionWriters,
  runIdentityTopUpWriters
} from './identity-loop-hooks';
import {
  GO_LIVE_MAX_REFUSED_PERCENT_ENV,
  GO_LIVE_MIN_SIGNED_MATCHES_ENV,
  saveReport,
  shadowReportsMatch
} from './identity-reports';
import { buildIdentityList, SHADOW_ONLY_ID_FROM } from './identity-daily-build';
import { goLive } from '../opening/go-live';
import { subscriptionChangeWriter } from '../records/subscription-writes';

const uploadFile = jest.fn();
jest.mock('@/arweave', () => ({
  arweaveFileUploader: {
    uploadFile: (...args: unknown[]) => uploadFile(...args)
  }
}));
jest.mock('@/notifier-discord', () => ({ sendDiscordUpdate: jest.fn() }));
const noSubscriptionWarning = jest.fn();
jest.mock('@/subscription-wave-notifier', () => ({
  sendDailySubscriptionsWaveUpdate: jest.fn(),
  sendProcessedTopUpWaveWarning: jest.fn(),
  sendSubscriptionTopUpWaveUpdate: jest.fn(),
  sendNoSubscriptionFoundWaveWarning: (...args: unknown[]) =>
    noSubscriptionWarning(...args),
  sendNoBalanceFoundWaveError: jest.fn(),
  sendInsufficientBalanceWaveError: jest.fn()
}));
jest.mock('@/subscriptionsDaily/subscription-cache', () => ({
  invalidateUpcomingSubscriptionCaches: jest.fn()
}));

const wallet = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

const P1 = `0x${'b1'.padStart(64, '0')}`;
/** Bound to P1; its key is itself. */
const A = wallet(1);
const C = wallet(3);
const LONE = wallet(4);
const CARD = 1;
const NOV_20 = '2026-11-20 10:00:00.000000';
const NOV_21 = '2026-11-21 11:00:00.000000';

const execute = (sql: string, params?: Record<string, unknown>) =>
  sqlExecutor.execute(sql, params);

/** An unsigned unsubscribe from the open card, as the write route makes it. */
const unsignedUnsubscribe = (key: string) =>
  subscriptionChangeWriter.write({
    routeKey: key,
    wallet: key,
    walletInKey: true,
    signedRecords: undefined,
    change: {
      type: 'subs.card',
      contract: MEMES_CONTRACT,
      tokenId: CARD,
      subscribed: false
    }
  });

/** What the (mocked) uploader has published, by URL. */
const published = new Map<string, string>();

/** The legacy state, with the redemption loop's cursor at block 1. */
async function seedLegacy() {
  await execute(`CREATE TABLE IF NOT EXISTS identity_chain_principals (
    principal_id varchar(66) NOT NULL PRIMARY KEY,
    profile_id varchar(50) NOT NULL UNIQUE,
    origin varchar(20) NOT NULL,
    created_at bigint NOT NULL)`);
  await execute(
    `INSERT INTO ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key) VALUES (:a, :a)`,
    { a: A }
  );
  await execute(
    `INSERT INTO ${IDENTITIES_TABLE} (consolidation_key, profile_id, primary_address, tdh, rep, cic, level_raw)
      VALUES (:a, 'profile-1', :a, 0, 0, 0, 0)`,
    { a: A }
  );
  await execute(
    `INSERT INTO identity_chain_principals (principal_id, profile_id, origin, created_at) VALUES (:p, 'profile-1', 'LEGACY', 0)`,
    { p: P1 }
  );
  await execute(
    `INSERT INTO ${SUBSCRIPTIONS_BALANCES_TABLE} (consolidation_key, balance, created_at, updated_at)
      VALUES (:a, 0.5, :t1, :t1), (:lone, 0.2, :t1, :t1)`,
    { a: A, lone: LONE, t1: NOV_20 }
  );
  await execute(
    `INSERT INTO ${SUBSCRIPTIONS_MODE_TABLE} (consolidation_key, automatic, subscribe_all_editions, created_at, updated_at)
      VALUES (:a, true, false, :t1, :t1)`,
    { a: A, t1: NOV_20 }
  );
  await execute(
    `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
      (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription, created_at, updated_at)
      VALUES (:lone, :c, :card, true, 1, false, :t2, :t2)`,
    { lone: LONE, c: MEMES_CONTRACT, card: CARD, t2: NOV_21 }
  );
  await execute(
    `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
      VALUES ('0xa0', 5, '2026-11-01 00:00:00', :a, 0.5), ('0xa1', 6, '2026-11-01 00:00:00', :lone, 0.2)`,
    { a: A, lone: LONE }
  );
  await execute(
    `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
      VALUES (NOW(), 1, 0)`
  );
}

/**
 * An identity of 15 wallets bound to one principal: its consolidation key
 * (644 characters) fits address_consolidation_keys but not the narrowest
 * legacy key column, so the key-width guard holds every write of it back
 * and the key never has a legacy row.
 */
async function seedWideIdentity(): Promise<{
  W: string;
  P9: string;
  wideKey: string;
}> {
  const W = wallet(9);
  const P9 = `0x${'b9'.padStart(64, '0')}`;
  const wallets = [W, ...Array.from({ length: 14 }, (_, i) => wallet(400 + i))];
  const wideKey = wallets.join('-');
  for (const address of wallets) {
    await execute(
      `INSERT INTO ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key) VALUES (:address, :k)`,
      { address, k: wideKey }
    );
  }
  await execute(
    `INSERT INTO ${IDENTITIES_TABLE} (consolidation_key, profile_id, primary_address, tdh, rep, cic, level_raw)
      VALUES (:k, 'profile-9', :w, 0, 0, 0, 0)`,
    { k: wideKey, w: W }
  );
  await execute(
    `INSERT INTO identity_chain_principals (principal_id, profile_id, origin, created_at) VALUES (:p, 'profile-9', 'LEGACY', 0)`,
    { p: P9 }
  );
  return { W, P9, wideKey };
}

/** The opening's fixed cut time; every fixture time after it is after the cut. */
const CUT_AT_MS = Date.parse('2026-11-26T12:00:00Z');

/**
 * Cut, load and verify; with `goLive`, set the switch just after the cut. A
 * switch must come within the cut window, and the cut is a fixed time, so
 * the switch can't be "now": it is a time that has passed whenever this runs.
 */
async function cutAndLoad(goLive: boolean) {
  const files = await cutOpeningFiles(mirrorIdentityDirectory, CUT_AT_MS);
  const parsed = parseOpeningFiles(files.openingBytes, files.historyBytes);
  await loadOpeningFiles(parsed);
  const g4 = await compareAndMarkVerified(parsed, mirrorIdentityDirectory);
  expect(g4.ok).toBe(true);
  if (goLive) {
    expect(
      await scheduleIdentitySwitch(CUT_AT_MS + 5, parsed.openingSha256)
    ).toBe(true);
  }
  subscriptionsIdentitySwitch.invalidate();
  return files;
}

async function seed() {
  await seedLegacy();
  await cutAndLoad(true);
}

async function finalIds(table: string, keyColumn: string) {
  return sqlExecutor.execute<{ id: number; key: string; phase: string | null }>(
    `SELECT id, ${keyColumn} AS \`key\`, phase FROM ${table}
      WHERE contract = :c AND token_id = :card ORDER BY id`,
    { c: MEMES_CONTRACT, card: CARD }
  );
}

async function balance(table: string, column: string, key: string) {
  const [row] = await sqlExecutor.execute<{ balance: number }>(
    `SELECT balance FROM ${table} WHERE ${column} = :key`,
    { key }
  );
  return row ? Number(row.balance) : null;
}

/** The record log's public chain, in log order, as a rebuild reads it. */
const journalSource: JournalSource = {
  async *walk() {
    const rows = await sqlExecutor.execute<{ entry: string }>(
      `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE chain = 'public' ORDER BY id`
    );
    for (const row of rows) {
      yield { entry: JSON.parse(row.entry) };
    }
  }
};

/** Ethereum as the legacy loops recorded it: their top-up and airdrop rows, read now. */
async function ethereumAsRecorded(): Promise<EthereumFacts> {
  const topUps = await sqlExecutor.execute<{
    hash: string;
    block: number;
    from_wallet: string;
    amount: number;
  }>(
    `SELECT hash, block, from_wallet, amount FROM ${SUBSCRIPTIONS_TOP_UP_TABLE}`
  );
  const mints = await sqlExecutor.execute<{
    transaction: string;
    contract: string;
    token_id: number;
    to_address: string;
    token_count: number;
  }>(
    `SELECT \`transaction\`, contract, token_id, to_address, token_count
       FROM ${TRANSACTIONS_TABLE} WHERE from_address = :nullAddress`,
    { nullAddress: NULL_ADDRESS }
  );
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return {
    topUp: async (hash) => {
      const row = topUps.find((t) => same(t.hash, hash));
      return row
        ? {
            from: row.from_wallet,
            to: SUBSCRIPTIONS_ADDRESS,
            valueEth: Number(row.amount),
            block: Number(row.block)
          }
        : null;
    },
    mintedTo: async (hash, contract, tokenId, to) =>
      mints
        .filter(
          (m) =>
            same(m.transaction, hash) &&
            same(m.contract, contract) &&
            Number(m.token_id) === tokenId &&
            same(m.to_address, to)
        )
        .reduce((sum, m) => sum + Number(m.token_count), 0)
  };
}

async function fetchPublished(uri: string): Promise<string> {
  const bytes = published.get(uri);
  if (bytes === undefined) {
    throw new Error(`not published: ${uri}`);
  }
  return bytes;
}

function goLiveForTest() {
  return goLive({
    signedWritesLive: true,
    acceptReportDiffs: true,
    mintedCard: 0,
    postingProbe,
    settleMs: 0
  });
}

/** The record log's closer, as go-live's probe sees it in these tests. */
let closerPosts = true;
const postingProbe = async () => closerPosts;

/** Every identity table, its state and its cursors are lost. */
async function loseIdentityTables() {
  for (const table of [
    ...IDENTITY_DATA_TABLES,
    SUBSCRIPTIONS_ID_STATE_TABLE,
    SUBSCRIPTIONS_ID_CURSORS_TABLE
  ]) {
    await execute(`DELETE FROM ${table}`);
  }
  subscriptionsIdentitySwitch.invalidate();
}

async function identityBalances(): Promise<Record<string, number>> {
  const rows = await sqlExecutor.execute<{
    identity_key: string;
    balance: number;
  }>(`SELECT identity_key, balance FROM ${SUBSCRIPTIONS_ID_BALANCES_TABLE}`);
  return Object.fromEntries(
    rows.map((r) => [r.identity_key, Number(r.balance)])
  );
}

beforeAll(async () => {
  await connect(
    Object.values(Entities).filter((e) => typeof e === 'function') as never
  );
});

afterAll(async () => {
  await disconnect();
});

describeWithSeed('identity writers after the switch', [], () => {
  beforeEach(() => {
    published.clear();
    uploadFile.mockReset().mockImplementation(async (bytes: Buffer) => {
      const url = `https://example.test/file-${published.size}`;
      published.set(url, bytes.toString('utf8'));
      return { url };
    });
  });
  beforeEach(() => {
    closerPosts = true;
  });
  afterEach(() => {
    delete process.env[SHADOW_ENV];
    subscriptionsIdentitySwitch.invalidate();
  });

  it.each(['legacy', 'identity'])(
    'honors One edition despite an older automatic quantity in the %s path',
    async (path) => {
      await seedLegacy();
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
          (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription, created_at, updated_at)
          VALUES (:a, :c, 590, true, 5, true, :time, :time)`,
        { a: A, c: MEMES_CONTRACT, time: NOV_21 }
      );
      if (path === 'identity') await cutAndLoad(true);
      await execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id, start_index, end_index, \`count\`, name, display, boost)
         VALUES (17,556,589,34,'S17','S17',1)`
      );
      await execute(
        `INSERT INTO ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE} (consolidation_key, season, balance, \`unique\`, sets)
         VALUES (:a,17,170,34,5)`,
        { a: A }
      );
      const max = jest.spyOn(nftsDb, 'getMaxMemeId').mockResolvedValue(589);
      try {
        expect(
          (await fetchUpcomingMemeSubscriptions(A, 1))[0].subscribed_count
        ).toBe(1);
        await expect(
          fetchUpcomingMemeSubscriptionStatusForConsolidationKey(A, 590)
        ).resolves.toMatchObject({ eligibility: 5, count: 1 });
        await expect(fetchMemeSubscriptionCount(590)).resolves.toMatchObject({
          count: 1
        });
        await updateSubscriptions();
        await expect(
          fetchFinalSubscription(A, MEMES_CONTRACT, 590)
        ).resolves.toMatchObject({ subscribed_count: 1 });
      } finally {
        max.mockRestore();
      }
    }
  );

  it.each(['manual', 'automatic'])(
    'waits before publishing when only the legacy %s subscriber has stale totals',
    async (source) => {
      await seedLegacy();
      await cutAndLoad(true);
      // Introduce a subscriber only on the rollback side after the identity snapshot.
      if (source === 'manual') {
        await execute(
          `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
           (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription, created_at, updated_at)
           VALUES (:key, :contract, 595, true, 5, false, :time, :time)`,
          { key: C, contract: MEMES_CONTRACT, time: NOV_21 }
        );
      } else {
        await execute(
          `INSERT INTO ${SUBSCRIPTIONS_MODE_TABLE}
           (consolidation_key, automatic, subscribe_all_editions, created_at, updated_at)
           VALUES (:key, true, true, :time, :time)`,
          { key: C, time: NOV_21 }
        );
      }
      await execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id, start_index, end_index, \`count\`, name, display, boost)
         VALUES (17, 556, 594, 39, 'S17', 'S17', 1)`
      );
      await execute(
        `INSERT INTO ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE}
         (consolidation_key, season, balance, \`unique\`, sets) VALUES (:key, 17, 190, 38, 5)`,
        { key: C }
      );
      const max = jest.spyOn(nftsDb, 'getMaxMemeId').mockResolvedValue(594);
      try {
        await expect(updateSubscriptions()).rejects.toThrow(
          'ownership index is not ready for subscription list #595'
        );
        expect(uploadFile).not.toHaveBeenCalled();
        expect(
          await execute(
            `SELECT id FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE token_id = 595`
          )
        ).toEqual([]);
      } finally {
        max.mockRestore();
      }
    }
  );

  it.each(['legacy', 'identity'])(
    'verifies incomplete season totals before publishing in the %s path without lowering the saved request',
    async (path) => {
      await seedLegacy();
      await execute(
        `UPDATE ${SUBSCRIPTIONS_BALANCES_TABLE} SET balance = 1 WHERE consolidation_key = :a`,
        { a: A }
      );
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
          (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription, created_at, updated_at)
         VALUES (:a, :c, 595, true, 10, false, :time, :time)`,
        { a: A, c: MEMES_CONTRACT, time: NOV_21 }
      );
      if (path === 'identity') await cutAndLoad(true);
      await execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id, start_index, end_index, \`count\`, name, display, boost)
         VALUES (17, 556, 594, 39, 'S17', 'S17', 1)`
      );
      await execute(
        `INSERT INTO ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE} (consolidation_key, season, balance, \`unique\`, sets)
         VALUES (:a, 17, 380, 38, 10)`,
        { a: A }
      );
      const holdings = Array.from({ length: 38 }, (_, i) => ({
        consolidation_key: A,
        contract: MEMES_CONTRACT,
        token_id: 556 + i,
        balance: 10
      }));
      await sqlExecutor.bulkInsert(
        NFT_OWNERS_CONSOLIDATION_TABLE,
        holdings,
        Object.keys(holdings[0])
      );
      const maxMemeId = jest
        .spyOn(nftsDb, 'getMaxMemeId')
        .mockResolvedValue(594);
      try {
        // A missing card in the owner's holdings cannot be trusted until
        // the index has processed the mint, even if somebody else minted it.
        await execute(
          `INSERT INTO ${TRANSACTIONS_TABLE}
            (transaction, block, created_at, transaction_date, from_address, to_address, contract, token_id, token_count,
             value, primary_proceeds, royalties, gas_gwei, gas_price, gas_price_gwei, gas)
           VALUES ('closing-mint', 500, :time, :time, :zeroAddress, :recipient, :c, 594, 5, 0, 0, 0, 0, 0, 0, 0)`,
          {
            recipient: C,
            c: MEMES_CONTRACT,
            zeroAddress: NULL_ADDRESS,
            time: NOV_21
          }
        );
        await execute(
          `INSERT INTO ${NFT_OWNERS_SYNC_STATE_TABLE} (id, block_reference) VALUES (1, 499)`
        );
        await expect(updateSubscriptions()).rejects.toThrow(
          'ownership index is not ready for subscription list #595'
        );
        expect(uploadFile).not.toHaveBeenCalled();
        for (const table of [
          SUBSCRIPTIONS_NFTS_FINAL_TABLE,
          SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE
        ]) {
          expect(
            await execute(`SELECT id FROM ${table} WHERE token_id = 595`)
          ).toEqual([]);
        }
        await execute(
          `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference = 500 WHERE id = 1`
        );
        const checkList = async (expected: number) => {
          const details = await fetchDetailsForConsolidationKey(A);
          expect(details.subscription_eligibility_count).toBe(expected);
          const upcoming = await fetchUpcomingMemeSubscriptions(A, 3);
          expect(upcoming.map((row) => row.eligibility_count)).toEqual([
            expected,
            expected,
            expected
          ]);
          expect(upcoming[0].subscribed_count).toBe(10);
          const count = expected + 1;
          const edit =
            path === 'identity'
              ? makeChoice(
                  {
                    identityKey: P1,
                    consolidationKey: A,
                    atText: NOV_21,
                    options: {},
                    rules: true
                  },
                  {
                    type: 'subs.count',
                    contract: MEMES_CONTRACT,
                    tokenId: 595,
                    count
                  }
                )
              : updateSubscriptionCount(A, MEMES_CONTRACT, 595, count);
          await expect(edit).rejects.toMatchObject({
            code: 'OVER_ELIGIBILITY'
          });
          await updateSubscriptions();
          const [final] = await execute(
            `SELECT subscribed_count FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE} WHERE token_id = 595 AND consolidation_key = :a`,
            { a: A }
          );
          expect(Number(final?.subscribed_count)).toBe(expected);
          const [manual] = await execute(
            `SELECT subscribed_count FROM ${SUBSCRIPTIONS_NFTS_TABLE} WHERE token_id = 595 AND consolidation_key = :a`,
            { a: A }
          );
          expect(Number(manual?.subscribed_count)).toBe(10);
          if (path === 'identity') {
            const [identityFinal] = await execute(
              `SELECT subscribed_count FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE token_id = 595 AND identity_key = :identityKey`,
              { identityKey: P1 }
            );
            expect(Number(identityFinal?.subscribed_count)).toBe(expected);
          }
        };
        await checkList(1);
        await execute(
          `INSERT INTO ${NFT_OWNERS_CONSOLIDATION_TABLE} (consolidation_key, contract, token_id, balance)
           VALUES (:a, :c, 594, 5)`,
          { a: A, c: MEMES_CONTRACT }
        );
        await checkList(5);
      } finally {
        maxMemeId.mockRestore();
      }
    }
  );

  it.each(['legacy', 'identity'])(
    'caps public estimates without changing manual requests during rollover in the %s path',
    async (path) => {
      await seedLegacy();
      await execute(
        `UPDATE ${SUBSCRIPTIONS_MODE_TABLE} SET subscribe_all_editions = true WHERE consolidation_key = :a`,
        { a: A }
      );
      await execute(
        `UPDATE ${SUBSCRIPTIONS_BALANCES_TABLE} SET balance = 1 WHERE consolidation_key = :a`,
        { a: A }
      );
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
          (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription, created_at, updated_at)
         VALUES (:a, :c, 596, true, 3, true, :time, :time),
                (:a, :c, 598, true, 10, true, :time, :time),
                (:a, :c, 600, false, 1, false, :time, :time),
                (:a, :c, 601, true, 4, false, :time, :time),
                (:a, :c, 602, true, 7, false, :time, :time)`,
        { a: A, c: MEMES_CONTRACT, time: NOV_21 }
      );
      if (path === 'identity') await cutAndLoad(true);
      await execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id, start_index, end_index, \`count\`, name, display, boost)
         VALUES (17,556,594,39,'S17','S17',1), (18,595,595,1,'S18','S18',1)`
      );
      await execute(
        `INSERT INTO ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE} (consolidation_key, season, balance, \`unique\`, sets)
         VALUES (:a,17,390,39,10)`,
        { a: A }
      );
      await execute(
        `INSERT INTO ${TRANSACTIONS_TABLE}
          (transaction, block, created_at, transaction_date, from_address, to_address, contract, token_id, token_count,
           value, primary_proceeds, royalties, gas_gwei, gas_price, gas_price_gwei, gas)
         VALUES ('opening-mint',500,:time,:time,:zeroAddress,:recipient,:c,595,5,0,0,0,0,0,0,0)`,
        {
          recipient: C,
          c: MEMES_CONTRACT,
          zeroAddress: NULL_ADDRESS,
          time: NOV_21
        }
      );
      await execute(
        `INSERT INTO ${NFT_OWNERS_SYNC_STATE_TABLE} (id, block_reference) VALUES (1,500)`
      );
      await execute(
        `INSERT INTO ${NFT_OWNERS_CONSOLIDATION_TABLE} (consolidation_key, contract, token_id, balance)
         VALUES (:a,:c,595,5)`,
        { a: A, c: MEMES_CONTRACT }
      );
      const maxMemeId = jest
        .spyOn(nftsDb, 'getMaxMemeId')
        .mockResolvedValue(595);
      try {
        const check = async (quantity: number) => {
          const report = await fetchUpcomingMemeSubscriptionCounts(7);
          const rows = await fetchUpcomingMemeSubscriptions(A, 7);
          const expected = [10, 10, quantity, quantity, 0, 4];
          expect(report.map((row) => row.count)).toEqual([
            ...expected,
            Math.min(7, quantity)
          ]);
          expect(
            rows.map((row) => (row.subscribed ? row.subscribed_count : 0))
          ).toEqual([...expected, 7]);
        };
        await check(5);
        await execute(
          `UPDATE ${NFT_OWNERS_CONSOLIDATION_TABLE} SET balance = 12 WHERE token_id = 595 AND consolidation_key = :a`,
          { a: A }
        );
        await check(12);
        await execute(
          `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference = 499 WHERE id = 1`
        );
        await check(10);
        const balances =
          path === 'identity'
            ? SUBSCRIPTIONS_ID_BALANCES_TABLE
            : SUBSCRIPTIONS_BALANCES_TABLE;
        await execute(`UPDATE ${balances} SET balance = 0.14`);
        const capped = await fetchUpcomingMemeSubscriptionCounts(7);
        expect(capped.map((row) => row.count)).toEqual([2, 2, 2, 2, 0, 2, 2]);
      } finally {
        maxMemeId.mockRestore();
      }
    }
  );

  it.each(['legacy', 'identity'])(
    'keeps the card 4 opt-in and final count when another minter trades a Meme Lab token (%s)',
    async (path) => {
      await seedLegacy();
      await execute(
        `UPDATE ${SUBSCRIPTIONS_MODE_TABLE} SET subscribe_all_editions=true WHERE consolidation_key=:a`,
        { a: A }
      );
      if (path === 'identity') await cutAndLoad(true);
      await execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id,start_index,end_index,\`count\`,name,display,boost)
         VALUES (17,556,594,39,'S17','S17',1),(18,595,597,3,'S18','S18',1)`
      );
      const mints = [595, 596, 597].map((id) => ({
        ...buildTransaction(NULL_ADDRESS, C, MEMES_CONTRACT, id, 5),
        block: id
      }));
      await sqlExecutor.bulkInsert(
        TRANSACTIONS_TABLE,
        mints,
        Object.keys(mints[0])
      );
      await execute(
        `INSERT INTO ${NFT_OWNERS_SYNC_STATE_TABLE} (id,block_reference) VALUES (1,597)`
      );
      await execute(
        `INSERT INTO ${NFT_OWNERS_CONSOLIDATION_TABLE} (consolidation_key,contract,token_id,balance)
        VALUES (:a,:c,595,5),(:a,:c,596,5),(:a,:c,597,2)`,
        { a: A, c: MEMES_CONTRACT }
      );
      const toggle = (subscribed: boolean) =>
        path === 'legacy'
          ? updateSubscription(A, MEMES_CONTRACT, 598, subscribed)
          : sqlExecutor.executeNativeQueriesInTransaction(
              async (wrappedConnection) =>
                makeChoice(
                  {
                    identityKey: P1,
                    consolidationKey: A,
                    atText: NOV_21,
                    options: { wrappedConnection },
                    rules: true
                  },
                  {
                    type: 'subs.card',
                    contract: MEMES_CONTRACT,
                    tokenId: 598,
                    subscribed
                  }
                )
            );
      const max = jest.spyOn(nftsDb, 'getMaxMemeId').mockResolvedValue(597);
      try {
        await toggle(false);
        // No indexed holdings is different from owning no sets. Keep the opt-out.
        await execute(
          `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference=594 WHERE id=1`
        );
        await expect(toggle(true)).rejects.toThrow(
          'Eligibility is still updating'
        );
        expect(
          (await fetchUpcomingMemeSubscriptions(A, 1))[0].subscribed
        ).toBeFalsy();
        await execute(
          `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference=597 WHERE id=1`
        );
        await new TransactionsDiscoveryDb(
          () => sqlExecutor
        ).batchUpsertTransactions([
          {
            ...buildTransaction(C, wallet(11), MEMELAB_CONTRACT, 71),
            block: 598
          }
        ]);
        expect(
          (await fetchDetailsForConsolidationKey(A))
            .subscription_eligibility_count
        ).toBe(2);
        await toggle(true);
        expect(
          (await fetchUpcomingMemeSubscriptions(A, 1))[0].subscribed_count
        ).toBe(2);
        await updateSubscriptions();
        expect(uploadFile).toHaveBeenCalledTimes(1);
        const [final] =
          path === 'legacy'
            ? await execute(
                `SELECT subscribed_count FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE} WHERE token_id = 598 AND consolidation_key=:key`,
                { key: A }
              )
            : await execute(
                `SELECT subscribed_count FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE token_id = 598 AND identity_key=:key`,
                { key: P1 }
              );
        expect(Number(final?.subscribed_count)).toBe(2);
      } finally {
        max.mockRestore();
      }
    }
  );

  it.each(['legacy', 'identity'])(
    'publishes card 4 with the new set count in the %s path and preserves manual intent',
    async (path) => {
      await seedLegacy();
      await execute(
        `UPDATE ${SUBSCRIPTIONS_BALANCES_TABLE} SET balance = 1 WHERE consolidation_key = :a`,
        { a: A }
      );
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
          (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription, created_at, updated_at)
         VALUES (:a, :c, 104, true, 12, false, :time, :time)`,
        { a: A, c: MEMES_CONTRACT, time: NOV_21 }
      );
      if (path === 'identity') await cutAndLoad(true);
      await execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id, start_index, end_index, \`count\`, name, display, boost)
         VALUES (17, 101, 103, 3, 'S17', 'S17', 1)`
      );
      await execute(
        `INSERT INTO ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE} (consolidation_key, season, balance, \`unique\`, sets)
         VALUES (:a, 17, 24, 2, 12)`,
        { a: A }
      );
      await execute(
        `INSERT INTO ${NFT_OWNERS_CONSOLIDATION_TABLE} (consolidation_key, contract, token_id, balance)
         VALUES (:a, :c, 101, 12), (:a, :c, 102, 12), (:a, :c, 103, 8)`,
        { a: A, c: MEMES_CONTRACT }
      );
      await execute(
        `INSERT INTO ${TRANSACTIONS_TABLE}
          (transaction, block, created_at, transaction_date, from_address, to_address, contract, token_id, token_count,
           value, primary_proceeds, royalties, gas_gwei, gas_price, gas_price_gwei, gas)
         VALUES ('rollover-mint-1', 100, :time, :time, :zeroAddress, :a, :c, 101, 12, 0, 0, 0, 0, 0, 0, 0),
                ('rollover-mint-2', 200, :time, :time, :zeroAddress, :a, :c, 102, 12, 0, 0, 0, 0, 0, 0, 0),
                ('rollover-mint-3', 300, :time, :time, :zeroAddress, :a, :c, 103, 8, 0, 0, 0, 0, 0, 0, 0)`,
        { a: A, c: MEMES_CONTRACT, zeroAddress: NULL_ADDRESS, time: NOV_21 }
      );
      await execute(
        `INSERT INTO ${NFT_OWNERS_SYNC_STATE_TABLE} (id, block_reference) VALUES (1, 299)`
      );

      const maxMemeId = jest
        .spyOn(nftsDb, 'getMaxMemeId')
        .mockResolvedValue(103);
      try {
        await expect(updateSubscriptions()).rejects.toThrow(
          'ownership index is not ready'
        );
        expect(uploadFile).not.toHaveBeenCalled();
        await execute(
          `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference = 300 WHERE id = 1`
        );
        await expect(fetchMemeSubscriptionCount(104)).resolves.toMatchObject({
          count: 8
        });
        await updateSubscriptions();
        expect(uploadFile).toHaveBeenCalledTimes(1);
        const [final] = await execute(
          `SELECT subscribed_count FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE} WHERE token_id = 104 AND consolidation_key = :a`,
          { a: A }
        );
        const [manual] = await execute(
          `SELECT subscribed_count, automatic_subscription FROM ${SUBSCRIPTIONS_NFTS_TABLE} WHERE token_id = 104 AND consolidation_key = :a`,
          { a: A }
        );
        expect(Number(final?.subscribed_count)).toBe(8);
        expect(Number(manual?.subscribed_count)).toBe(12);
        expect(Number(manual?.automatic_subscription)).toBe(0);
        if (path === 'identity') {
          const [identityFinal] = await execute(
            `SELECT subscribed_count FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE token_id = 104 AND identity_key = :identityKey`,
            { identityKey: P1 }
          );
          expect(Number(identityFinal?.subscribed_count)).toBe(8);
        }
      } finally {
        maxMemeId.mockRestore();
      }
    }
  );

  it('builds and publishes the list from the identity tables, with the same row ids in both tables', async () => {
    await seed();
    await updateSubscriptions();

    // Published once, with an identity column.
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(String(uploadFile.mock.calls[0][0])).toContain('identity');
    const identityRows = await finalIds(
      SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
      'identity_key'
    );
    const legacyRows = await finalIds(
      SUBSCRIPTIONS_NFTS_FINAL_TABLE,
      'consolidation_key'
    );
    expect(identityRows.map((r) => r.key).sort()).toEqual([P1, LONE].sort());
    expect(legacyRows.map((r) => Number(r.id))).toEqual(
      identityRows.map((r) => Number(r.id))
    );
    const idOfLegacy = new Map(legacyRows.map((r) => [r.key, Number(r.id)]));
    const idOfIdentity = new Map(
      identityRows.map((r) => [r.key, Number(r.id)])
    );
    expect(idOfLegacy.get(A)).toBe(idOfIdentity.get(P1));
    expect(idOfLegacy.get(LONE)).toBe(idOfIdentity.get(LONE));

    const [report] = await sqlExecutor.execute<{ verdict: string }>(
      `SELECT verdict FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'LIST'`
    );
    expect(report.verdict).toBe('MATCH');

    // A phase pull splits the identity rows and writes both tables by id.
    const { airdrops } = await getPublicSubscriptions(MEMES_CONTRACT, CARD);
    expect(airdrops.map((a) => a.wallet).sort()).toEqual([A, LONE].sort());
    expect(
      (await finalIds(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')).map(
        (r) => [Number(r.id), r.phase]
      )
    ).toEqual(
      (await finalIds(SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key')).map(
        (r) => [Number(r.id), r.phase]
      )
    );
  });

  it('in shadow, publishes the legacy list and builds the identity list beside it with the same ids', async () => {
    await seedLegacy();
    await cutAndLoad(false);
    process.env[SHADOW_ENV] = 'true';
    subscriptionsIdentitySwitch.invalidate();
    try {
      await updateSubscriptions();
      expect(uploadFile).toHaveBeenCalledTimes(1);
      // The published file is the legacy one: no identity column.
      expect(String(uploadFile.mock.calls[0][0])).not.toContain('identity');
      expect(
        (await finalIds(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')).map(
          (r) => Number(r.id)
        )
      ).toEqual(
        (
          await finalIds(SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key')
        ).map((r) => Number(r.id))
      );
      const [report] = await sqlExecutor.execute<{
        verdict: string;
        mode: string;
      }>(
        `SELECT verdict, mode FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'LIST'`
      );
      expect(report).toEqual({ verdict: 'MATCH', mode: 'SHADOW' });
      // A list alone doesn't back the switch: the mint's phases and
      // redemptions must have been compared too.
      expect((await shadowReportsMatch(CARD)).problems).toEqual([
        `no phase comparison for card ${CARD}`,
        `no redemption comparison for card ${CARD}`,
        `0 signed records matched since card ${CARD}'s first list; the switch needs 3`
      ]);
    } finally {
      delete process.env[SHADOW_ENV];
    }
  });

  it('gives one shared id to one legacy row of an identity whose re-key was held back', async () => {
    await seedLegacy();
    // C joined A's identity, but the legacy re-key was held back: C's own
    // key still holds a balance and an automatic mode.
    await execute(
      `INSERT INTO ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key) VALUES (:c, :k)`,
      { c: C, k: `${A}-${C}` }
    );
    await execute(
      `UPDATE ${ADDRESS_CONSOLIDATION_KEY} SET consolidation_key = :k WHERE address = :a`,
      { k: `${A}-${C}`, a: A }
    );
    await execute(
      `UPDATE ${IDENTITIES_TABLE} SET consolidation_key = :k WHERE profile_id = 'profile-1'`,
      { k: `${A}-${C}` }
    );
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_BALANCES_TABLE} (consolidation_key, balance) VALUES (:c, 0.5)`,
      { c: C }
    );
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_MODE_TABLE} (consolidation_key, automatic, subscribe_all_editions)
        VALUES (:c, true, false)`,
      { c: C }
    );
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xc0', 4, '2026-11-01 00:00:00', :c, 0.5)`,
      { c: C }
    );
    // The airdrop rule needs a TDH wallet for a two-wallet key.
    const required = await sqlExecutor.execute<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = 'tdh'
          AND is_nullable = 'NO' AND column_default IS NULL`
    );
    const columns = required.map((r) => r.c);
    await execute(
      `INSERT INTO tdh (${columns.map((n) => `\`${n}\``).join(', ')})
        VALUES (${columns
          .map((n) =>
            n === 'wallet'
              ? `'${A}'`
              : n === 'date'
                ? 'NOW()'
                : n === 'boosted_tdh'
                  ? '10'
                  : '0'
          )
          .join(', ')})`
    );
    await cutAndLoad(true);

    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    await updateSubscriptions();
    // A known structural difference: no alert.
    expect(
      alert.mock.calls.filter(
        (call) => call[0] === 'SUBSCRIPTIONS_TRUTH_COMPARISON_DIFF'
      )
    ).toHaveLength(0);
    alert.mockRestore();

    const identityRows = await finalIds(
      SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
      'identity_key'
    );
    const legacyRows = await finalIds(
      SUBSCRIPTIONS_NFTS_FINAL_TABLE,
      'consolidation_key'
    );
    const p1Id = identityRows.find((r) => r.key === P1)?.id;
    expect(p1Id).toBeDefined();
    // One of A's and C's legacy rows shares P1's id; the other is left out.
    expect(
      legacyRows.filter((r) => Number(r.id) === Number(p1Id))
    ).toHaveLength(1);
    expect(legacyRows.filter((r) => r.key === A || r.key === C)).toHaveLength(
      1
    );
    expect(uploadFile).toHaveBeenCalledTimes(1);
    const [report] = await sqlExecutor.execute<{
      verdict: string;
      report: string;
    }>(
      `SELECT verdict, report FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'LIST'`
    );
    expect(report.verdict).toBe('DIFF');
    expect(String(report.report)).toContain(
      'second legacy row of one identity'
    );

    // The mint: P1's airdrop, charged on both sides. P1's balance is its
    // two legacy keys' together, so its redemption comparison raises no
    // alert either.
    const [p1Row] = await sqlExecutor.execute<{ airdrop_address: string }>(
      `SELECT airdrop_address FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE identity_key = :p1`,
      { p1: P1 }
    );
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xmerged', 50, '2026-11-26 15:00:00', :null, :to, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      {
        null: NULL_ADDRESS,
        to: p1Row.airdrop_address,
        c: MEMES_CONTRACT,
        card: CARD
      }
    );
    await redeemSubscriptions();
    const mintAlert = jest.spyOn(Logger.prototype, 'errorWithCode');
    await runIdentityRedemptionWriters();
    expect(
      mintAlert.mock.calls.filter(
        (call) => call[0] === 'SUBSCRIPTIONS_TRUTH_COMPARISON_DIFF'
      )
    ).toHaveLength(0);
    mintAlert.mockRestore();
    const [redemptions] = await sqlExecutor.execute<{ report: string }>(
      `SELECT report FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'REDEMPTIONS'`
    );
    expect(String(redemptions.report)).toContain('compared as the sum');
  });

  it('alerts when the identity list drops someone the legacy list has', async () => {
    await seedLegacy();
    await cutAndLoad(true);
    // LONE's choice is lost on the identity side only.
    await execute(
      `DELETE FROM ${SUBSCRIPTIONS_ID_NFTS_TABLE} WHERE identity_key = :lone`,
      { lone: LONE }
    );
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    await updateSubscriptions();
    expect(
      alert.mock.calls.filter(
        (call) => call[0] === 'SUBSCRIPTIONS_TRUTH_COMPARISON_DIFF'
      )
    ).toHaveLength(1);
    alert.mockRestore();
    const [report] = await sqlExecutor.execute<{ report: string }>(
      `SELECT report FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'LIST'`
    );
    const parsed = JSON.parse(String(report.report)) as {
      diffs: { key: string; identity: string | null }[];
      unexplained: number;
    };
    expect(parsed.unexplained).toBe(1);
    expect(parsed.diffs).toEqual([
      expect.objectContaining({ key: LONE, identity: null })
    ]);
  });

  it('rebuilds lost identity tables from the opening and the journal alone, giving the same API answers', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    // After the switch: a top-up, a daily build, a phase pull and an
    // airdrop charged.
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa5', 30, '2026-11-26 13:00:00', :lone, 0.05)`,
      { lone: LONE }
    );
    await runIdentityTopUpWriters();
    await updateSubscriptions();
    await getPublicSubscriptions(MEMES_CONTRACT, CARD);
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xmint', 50, '2026-11-26 15:00:00', :null, :lone, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      { null: NULL_ADDRESS, lone: LONE, c: MEMES_CONTRACT, card: CARD }
    );
    await redeemSubscriptions();
    await runIdentityRedemptionWriters();

    const answers = async () => {
      const out: Record<string, unknown> = {};
      for (const key of [A, P1, LONE]) {
        const strip = (rows: any[], fields: string[]) =>
          rows.map((r) => fields.map((f) => String(r[f])).join('|')).sort();
        out[key] = {
          details: await fetchDetailsForConsolidationKey(key),
          final: (({
            id,
            identity_key,
            subscribed_count,
            airdrop_address,
            balance
          }: any) => ({
            id,
            identity_key,
            subscribed_count,
            airdrop_address,
            balance
          }))((await fetchFinalSubscription(key, MEMES_CONTRACT, CARD)) ?? {}),
          redeemed: strip(
            (await fetchRedeemedSubscriptionsForConsolidationKey(key, 50, 1))
              .data,
            ['transaction', 'count', 'value', 'balance_after']
          ),
          topUps: strip(
            (await fetchTopUpsForConsolidationKey(key, 50, 1)).data,
            ['hash', 'amount']
          ),
          logs: strip((await fetchLogsForConsolidationKey(key, 200, 1)).data, [
            'log',
            'additional_info'
          ])
        };
      }
      out.uploads = (
        await fetchSubscriptionUploads(MEMES_CONTRACT, 10, 1)
      ).data.map((u: any) => u.upload_url);
      return out;
    };
    const before = await answers();
    const tablesBefore = await identityTablesHash({});
    const ethereum = await ethereumAsRecorded();

    // Lose every identity table and the MySQL sources the live writers read
    // (top-ups, transactions, the legacy loop's block), then rebuild.
    await loseIdentityTables();
    for (const table of [
      SUBSCRIPTIONS_TOP_UP_TABLE,
      TRANSACTIONS_TABLE,
      TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE
    ]) {
      await execute(`DELETE FROM ${table}`);
    }
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished,
      goLive: true,
      lostDatabase: true,
      ethereum
    });
    expect(result).toEqual(
      expect.objectContaining({ checkpoints: 1, switched: true })
    );
    expect(await identityTablesHash({})).toBe(tablesBefore);
    expect(await answers()).toEqual(before);
  });

  it('refuses to go live from a rebuild after a suspend, whose writes the journal lacks', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await updateSubscriptions();
    const ethereum = await ethereumAsRecorded();
    expect(await suspendIdentityTables()).toBe(true);
    // Suspended, the identity writers stop: a top-up lands in the legacy
    // tables only, with no journal entry.
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa9', 31, '2026-11-26 14:00:00', :lone, 0.05)`,
      { lone: LONE }
    );
    await runIdentityTopUpWriters();
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
    const tablesBefore = await identityTablesHash({});

    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        goLive: true,
        lostDatabase: true,
        ethereum
      })
    ).rejects.toThrow(
      'A rebuild goes live only over lost identity tables, and their state row is still there'
    );
    // Nothing moved: still suspended, the tables as they were, the write
    // routes open on the legacy path.
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
    expect(await identityTablesHash({})).toBe(tablesBefore);
    expect(await subscriptionWritePathNow()).toBe('LEGACY');

    // Identity rows left without their state row are not a lost database
    // either.
    await execute(`DELETE FROM ${SUBSCRIPTIONS_ID_STATE_TABLE}`);
    subscriptionsIdentitySwitch.invalidate();
    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        goLive: true,
        lostDatabase: true,
        ethereum
      })
    ).rejects.toThrow('still holds rows');
    // Over lost tables it goes live, as before.
    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished,
      goLive: true,
      lostDatabase: true,
      ethereum
    });
    expect(result.switched).toBe(true);
  });

  it('rebuilds past a part posted twice with the same contents, and refuses one posted with other contents', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa5', 30, '2026-11-26 13:00:00', :lone, 0.05)`,
      { lone: LONE }
    );
    await runIdentityTopUpWriters();
    await updateSubscriptions();
    const tablesBefore = await identityTablesHash({});
    const ethereum = await ethereumAsRecorded();
    // The top-up's entry posted again, as after a restore from a backup
    // taken before it was posted.
    const [topUp] = await sqlExecutor.execute<{ id: number; entry: string }>(
      `SELECT id, entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE}
        WHERE entry LIKE '%"kind":"top-up"%' ORDER BY id LIMIT 1`
    );
    const repost = (entry: string) =>
      execute(
        `INSERT INTO ${SIGNED_RECORD_LOG_ENTRIES_TABLE} (chain, lane, entry, created_at, segment_seq)
          SELECT chain, lane, :entry, created_at, segment_seq
            FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE id = :id`,
        { entry, id: topUp.id }
      );
    await repost(topUp.entry);

    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished,
      ethereum
    });
    expect(result.missing).toBeNull();
    expect(await identityTablesHash({})).toBe(tablesBefore);

    // The same n and part with other contents: a write that reused a
    // posted n. Nothing is loaded.
    const other = JSON.parse(topUp.entry);
    other.body.at_ms += 1;
    await repost(JSON.stringify(other));
    await loseIdentityTables();
    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        ethereum
      })
    ).rejects.toThrow('posted twice with different contents');
    expect(
      await finalIds(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
    ).toHaveLength(0);
  });

  it('refuses to go live from a rebuild while the legacy tables hold rows, unless told the database is lost', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await updateSubscriptions();
    const ethereum = await ethereumAsRecorded();
    await loseIdentityTables();
    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        goLive: true,
        ethereum
      })
    ).rejects.toThrow('The legacy subscription tables hold rows');
    expect(
      await finalIds(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
    ).toHaveLength(0);
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished,
      goLive: true,
      lostDatabase: true,
      ethereum
    });
    expect(result.switched).toBe(true);
  });

  it('journals a suspend, and rebuilds the opening suspended where it stopped', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await updateSubscriptions();
    const ethereum = await ethereumAsRecorded();
    expect(await suspendWithJournal()).toBe(true);
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
    const bodies = (
      await sqlExecutor.execute<{ entry: string }>(
        `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} ORDER BY id`
      )
    ).map((row) => JSON.parse(row.entry).body);
    const suspend = bodies[bodies.length - 1];
    expect(suspend.kind).toBe('suspend');
    const tablesBefore = await identityTablesHash({});
    // Suspended again, nothing more is journaled.
    expect(await suspendWithJournal()).toBe(true);
    const [{ entries }] = await sqlExecutor.execute<{ entries: number }>(
      `SELECT COUNT(*) AS entries FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE}`
    );
    expect(Number(entries)).toBe(bodies.length);

    await loseIdentityTables();
    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        goLive: true,
        lostDatabase: true,
        ethereum
      })
    ).rejects.toThrow('suspended at n=');
    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished,
      ethereum
    });
    expect(result.suspendedAtN).toBe(suspend.n);
    expect(await identityTablesHash({})).toBe(tablesBefore);
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
  });

  it('writes no checkpoint, and alerts, when another opening is loaded while the snapshot is hashed', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    const checkpoints = async () =>
      (
        await sqlExecutor.execute<{ entry: string }>(
          `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE}`
        )
      ).filter((row) => JSON.parse(row.entry).body?.kind === 'checkpoint')
        .length;
    const before = await checkpoints();
    const realExecute = sqlExecutor.execute.bind(sqlExecutor);
    let swapped = false;
    const spy = jest.spyOn(sqlExecutor, 'execute').mockImplementation(((
      sql: string,
      params?: Record<string, unknown>,
      options?: never
    ) => {
      if (
        !swapped &&
        sql.includes('LOCK IN SHARE MODE') &&
        sql.includes(SUBSCRIPTIONS_ID_STATE_TABLE)
      ) {
        swapped = true;
        // A load commits after the hash: the state names another opening.
        return realExecute(
          `UPDATE ${SUBSCRIPTIONS_ID_STATE_TABLE} SET opening_sha256 = :other WHERE id = 'opening'`,
          { other: 'f'.repeat(64) }
        ).then(() => realExecute(sql, params, options));
      }
      return realExecute(sql, params, options);
    }) as never);
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    try {
      await updateSubscriptions();
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(await checkpoints()).toBe(before);
    expect(alert).toHaveBeenCalledWith(
      'SUBSCRIPTIONS_JOURNAL_CHECKPOINT_FAILED',
      expect.stringContaining(
        'The opening changed while the checkpoint was hashed'
      )
    );
    alert.mockRestore();
  });

  it('refuses to rebuild over identity tables that are the truth, suspending nothing', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await expect(
      rebuildIdentityTables({ source: journalSource, fetch: fetchPublished })
    ).rejects.toThrow('The identity tables are the truth');
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('TRUTH');
  });

  it('rebuilds a top-up with the identity it was credited to, after the wallet leaves', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    // A tops up 0.1 while bound to P1.
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa7', 30, '2026-11-26 13:00:00', :a, 0.1)`,
      { a: A }
    );
    await runIdentityTopUpWriters();
    // Then A leaves P1: it takes nothing with it.
    await execute(
      `UPDATE ${ADDRESS_CONSOLIDATION_KEY} SET consolidation_key = address WHERE address = :a`,
      { a: A }
    );
    await runIdentityTopUpWriters();
    const live = await identityBalances();
    expect(live[P1]).toBeCloseTo(0.6, 10);
    expect(live[A]).toBeUndefined();
    const tablesBefore = await identityTablesHash({});

    await loseIdentityTables();
    await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished
    });
    expect(await identityBalances()).toEqual(live);
    expect(await identityTablesHash({})).toBe(tablesBefore);
  });

  it('rebuilds a build whose list upload failed, and its airdrop, with no gap', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    uploadFile.mockImplementation(async (bytes: Buffer) => {
      if (bytes.toString('utf8').includes('airdrop_address')) {
        throw new Error('arweave unavailable');
      }
      const url = `https://example.test/file-${published.size}`;
      published.set(url, bytes.toString('utf8'));
      return { url };
    });
    await expect(updateSubscriptions()).rejects.toThrow('arweave unavailable');
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xmint', 50, '2026-11-26 15:00:00', :null, :lone, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      { null: NULL_ADDRESS, lone: LONE, c: MEMES_CONTRACT, card: CARD }
    );
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 50, 0)`
    );
    await runIdentityRedemptionWriters();
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', LONE)
    ).toBeCloseTo(0.13471, 10);
    const tablesBefore = await identityTablesHash({});

    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished
    });
    // The run stopped at the upload, before its checkpoint.
    expect(result.checkpoints).toBe(0);
    expect(await identityTablesHash({})).toBe(tablesBefore);
    expect(
      await finalIds(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
    ).toHaveLength(2);
  });

  it('stops a rebuild at a checkpoint that a write outside the journal changed', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    // A write that bypasses the journal, then a build checkpoints it.
    await execute(
      `UPDATE ${SUBSCRIPTIONS_ID_BALANCES_TABLE} SET balance = balance + 1 WHERE identity_key = :lone`,
      { lone: LONE }
    );
    await updateSubscriptions();
    const ethereum = await ethereumAsRecorded();

    await loseIdentityTables();
    // Going live needs the journal checked against Ethereum.
    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        goLive: true,
        lostDatabase: true
      })
    ).rejects.toThrow('checked against Ethereum');
    await expect(
      rebuildIdentityTables({
        source: journalSource,
        fetch: fetchPublished,
        goLive: true,
        lostDatabase: true,
        ethereum
      })
    ).rejects.toThrow(/differ/);
    // Left suspended and not the truth; the write routes are open again.
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
    expect(await subscriptionWritePathNow()).toBe('LEGACY');
  });

  it('rebuilds when a phase pull commits while a build is under way', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    // The card's final rows, and the build's checkpoint.
    await updateSubscriptions();
    await sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
      const options = { wrappedConnection: connection };
      // The build's first plain read fixes its snapshot.
      await sqlExecutor.execute(
        `SELECT phase FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE}
          WHERE contract = :c AND token_id = :card`,
        { c: MEMES_CONTRACT, card: CARD },
        options
      );
      // Meanwhile a phase pull splits the card's rows and commits, journaled.
      await getPublicSubscriptions(MEMES_CONTRACT, CARD);
      // The build journals the card's final rows: the latest committed
      // ones, not its snapshot's. (A build may not journal balances: the
      // verifier refuses that.)
      await journal(
        {
          kind: 'build',
          inputs: { contract: MEMES_CONTRACT, token_id: CARD },
          rows: [
            {
              table: 'final',
              keys: [{ contract: MEMES_CONTRACT, token_id: CARD }]
            }
          ]
        },
        options
      );
    });
    await journalCheckpoint();
    const tablesBefore = await identityTablesHash({});

    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished
    });
    expect(result).toEqual(
      expect.objectContaining({ checkpoints: 2, missing: null })
    );
    expect(await identityTablesHash({})).toBe(tablesBefore);
  });

  it('stops a rebuild on a journal that breaks the money rules, before loading anything, and alerts', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xab', 32, '2026-11-26 13:00:00', :lone, 0.3)`,
      { lone: LONE }
    );
    expect(await creditIdentityTopUps()).toBe(1);
    const posted = (
      await sqlExecutor.execute<{ entry: string }>(
        `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE chain = 'public' ORDER BY id`
      )
    ).map((row) => JSON.parse(row.entry));
    const n = posted.find((e) => e.body?.kind === 'top-up').body.n;
    await loseIdentityTables();
    /** Rebuilds from the posted journal with its top-up's balance row changed. */
    const rebuildWith = (change: (row: Record<string, unknown>) => void) => {
      const entries = JSON.parse(JSON.stringify(posted));
      const credited = entries
        .find((e: { body?: { kind?: string } }) => e.body?.kind === 'top-up')
        .body.changes.find((c: { table: string }) => c.table === 'balances');
      expect(Number(credited.after.balance)).toBe(0.5);
      change(credited.after);
      return rebuildIdentityTables({
        source: {
          async *walk() {
            for (const entry of entries) {
              yield { entry };
            }
          }
        },
        fetch: fetchPublished
      });
    };
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    try {
      // 0.01 more than the transfer brought.
      await expect(
        rebuildWith((row) => {
          row.balance = 0.51;
        })
      ).rejects.toThrow(
        `n=${n} top-up: the balance of ${LONE} is 0.51 after a top-up of 0.3 to 0.2; expected 0.5`
      );
      expect(alert).toHaveBeenCalledWith(
        'SUBSCRIPTIONS_JOURNAL_VERIFY_FAILED',
        expect.stringContaining('is 0.51 after a top-up of 0.3')
      );
      // The right amount, written to another identity's row under LONE's
      // key: the rebuild would check LONE's row and write the other's.
      const other = `0x${'ee'.padStart(64, '0')}`;
      await expect(
        rebuildWith((row) => {
          row.identity_key = other;
        })
      ).rejects.toThrow(
        `n=${n} top-up: the balances change {"identity_key":"${LONE}"}: its after row is another row`
      );
      // Ethereum could not be read: nothing is loaded either, and it alerts.
      alert.mockClear();
      await expect(
        rebuildIdentityTables({
          source: {
            async *walk() {
              for (const entry of posted) {
                yield { entry };
              }
            }
          },
          fetch: fetchPublished,
          ethereum: {
            topUp: async () => {
              throw new Error('provider unavailable');
            },
            mintedTo: async () => 0
          }
        })
      ).rejects.toThrow('provider unavailable');
      expect(alert).toHaveBeenCalledWith(
        'SUBSCRIPTIONS_JOURNAL_VERIFY_FAILED',
        expect.stringContaining('could not be checked: provider unavailable')
      );
    } finally {
      alert.mockRestore();
    }
    // Nothing was loaded.
    expect(await identityBalances()).toEqual({});
  });

  it('says what is missing when the posted journal ends before live, and stays suspended', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xaa', 31, '2026-11-26 13:00:00', :lone, 0.3)`,
      { lone: LONE }
    );
    await creditIdentityTopUps();
    const rows = await sqlExecutor.execute<{ entry: string }>(
      `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE chain = 'public' ORDER BY id`
    );
    // The last entry was still in the open segment, not yet posted. The
    // counter row survives in the live database.
    for (const table of [
      ...IDENTITY_DATA_TABLES,
      SUBSCRIPTIONS_ID_STATE_TABLE
    ]) {
      await execute(`DELETE FROM ${table}`);
    }
    subscriptionsIdentitySwitch.invalidate();
    const result = await rebuildIdentityTables({
      source: {
        async *walk() {
          for (const row of rows.slice(0, rows.length - 1)) {
            yield { entry: JSON.parse(row.entry) };
          }
        }
      },
      fetch: fetchPublished
    });
    expect(result.missing).toContain("live's counter");
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
  });

  it('refuses go-live while the journal is not being posted', async () => {
    await seedLegacy();
    closerPosts = false;
    const result = await goLiveForTest();
    expect(result.switched).toBe(false);
    expect(result.steps.join(' ')).toContain('a probe entry was not posted');
  });

  it("proves posting with a probe entry that leaves the open entries when it's posted", async () => {
    await seedLegacy();
    // Nobody posts: the probe waits, then says no.
    expect(await journalPostingProbe({ timeoutMs: 300, pollMs: 50 })).toBe(
      false
    );
    // The closer posts (the entry leaves the open entries) while it waits.
    const posting = journalPostingProbe({ timeoutMs: 5000, pollMs: 50 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await execute(
      `DELETE FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE lane = 'subs-shadow'`
    );
    expect(await posting).toBe(true);
  });

  it('charges one airdrop block of 5,000 tokens in one write whose parts all fit', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    const N = 1000;
    const EDITIONS = 5;
    const ids = Array.from({ length: N }, (_, i) => wallet(0x3000 + i));
    for (let i = 0; i < N; i += 250) {
      const chunk = ids.slice(i, i + 250);
      const params = {
        ...Object.fromEntries(chunk.map((w, j) => [`w${j}`, w])),
        c: MEMES_CONTRACT,
        card: CARD
      };
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_BALANCES_TABLE} (identity_key, balance) VALUES ${chunk.map((_, j) => `(:w${j}, 1)`).join(', ')}`,
        params
      );
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE}
          (identity_key, consolidation_key, contract, token_id, subscribed_count,
           airdrop_address, balance, subscribed_at, phase, phase_subscriptions,
           phase_position, redeemed_count)
          VALUES ${chunk
            .map(
              (_, j) =>
                `(:w${j}, :w${j}, :c, :card, ${EDITIONS}, :w${j}, 1, '2026-11-20 00:00:00', 'Phase 1', ${N}, ${i + j}, 0)`
            )
            .join(', ')}`,
        params
      );
      // All in one block: 1,000 airdrops of 5 tokens.
      await execute(
        `INSERT INTO ${TRANSACTIONS_TABLE}
          (created_at, transaction, block, transaction_date, from_address, to_address,
           contract, token_id, token_count, value, primary_proceeds, royalties,
           gas_gwei, gas_price, gas_price_gwei, gas)
          VALUES ${chunk
            .map(
              (_, j) =>
                `(NOW(), :tx${j}, 100, '2026-11-26 15:00:00', :null, :w${j}, :c, :card, ${EDITIONS}, 0, 0, 0, 0, 0, 0, 0)`
            )
            .join(', ')}`,
        {
          ...params,
          null: NULL_ADDRESS,
          ...Object.fromEntries(
            chunk.map((_, j) => [
              `tx${j}`,
              `0x${(0x5000 + i + j).toString(16).padStart(64, '0')}`
            ])
          )
        }
      );
    }
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 100, 0)`
    );
    await runIdentityRedemptionWriters();
    const [charged] = await sqlExecutor.execute<{ n: number }>(
      `SELECT SUM(count) AS n FROM ${SUBSCRIPTIONS_ID_REDEEMED_TABLE}`
    );
    expect(Number(charged.n)).toBe(N * EDITIONS);
    const entries = (
      await sqlExecutor.execute<{ entry: string }>(
        `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} ORDER BY id`
      )
    ).map((row) => ({
      bytes: Buffer.byteLength(row.entry),
      entry: JSON.parse(row.entry)
    }));
    expect(Math.max(...entries.map((e) => e.bytes))).toBeLessThanOrEqual(
      JOURNAL_PART_MAX_BYTES
    );
    const redemption = entries
      .map((e) => e.entry.body)
      .filter((body) => body?.kind === 'redemption');
    expect(redemption.length).toBeGreaterThan(1);
    expect(new Set(redemption.map((body) => body.n)).size).toBe(1);
    expect(
      redemption.flatMap((body) => body.inputs.charges as unknown[])
    ).toHaveLength(N * EDITIONS);
  }, 900000);

  it('reports a last write posted only in part as the tail, and stays suspended', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    // A write of several parts (a long list in its inputs, no row changed).
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      journal(
        {
          kind: 'phase',
          inputs: {
            contract: MEMES_CONTRACT,
            token_id: CARD,
            phase: 'Phase 1'
          },
          spread: {
            key: 'padding',
            items: Array.from({ length: 4000 }, (_, i) => 'x'.repeat(500) + i)
          }
        },
        { wrappedConnection: connection }
      )
    );
    const rows = await sqlExecutor.execute<{ entry: string }>(
      `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE chain = 'public' ORDER BY id`
    );
    const lastParts = rows
      .map((r) => JSON.parse(r.entry).body)
      .filter((body) => body?.kind === 'phase');
    expect(lastParts[0].parts).toBeGreaterThan(1);
    const [counter] = await sqlExecutor.execute<{ block: number }>(
      `SELECT block FROM ${SUBSCRIPTIONS_ID_CURSORS_TABLE} WHERE id = 'journal'`
    );
    // The segment ended after the write's first part.
    const postedInPart = {
      async *walk() {
        for (const row of rows.slice(0, rows.length - lastParts.length + 1)) {
          yield { entry: JSON.parse(row.entry) };
        }
      }
    };
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    const tailAlerts = () =>
      alert.mock.calls.filter(
        (call) => call[0] === 'SUBSCRIPTIONS_JOURNAL_TAIL_MISSING'
      ).length;
    // With the database lost, the rest of the write is gone: it alerts.
    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: postedInPart,
      fetch: fetchPublished
    });
    expect(result.missing).toContain('ends inside write');
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
    expect(tailAlerts()).toBe(1);
    // With the live database there (its counter), the closer posts the
    // rest: reported, not alerted.
    await loseIdentityTables();
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_ID_CURSORS_TABLE} (id, block, updated_at) VALUES ('journal', :n, 0)`,
      { n: counter.block }
    );
    const again = await rebuildIdentityTables({
      source: postedInPart,
      fetch: fetchPublished
    });
    expect(again.missing).toContain('ends inside write');
    expect(tailAlerts()).toBe(1);
    alert.mockRestore();
  });

  it('alerts on a difference after the switch only when no known cause explains it', async () => {
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    const report = (unexplained: number | undefined) =>
      saveReport({
        kind: 'LIST',
        mode: 'TRUTH',
        contract: MEMES_CONTRACT,
        tokenId: CARD,
        verdict: 'DIFF',
        legacyRows: 1,
        identityRows: 2,
        diffs: [{ key: P1, legacy: null, identity: 'x' }],
        notes: [`second legacy row of one identity, not written: ${A}`],
        unexplained
      });
    await report(0);
    expect(alert).not.toHaveBeenCalled();
    await report(1);
    await report(undefined);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(alert.mock.calls[0][0]).toBe('SUBSCRIPTIONS_TRUTH_COMPARISON_DIFF');
    alert.mockRestore();
  });

  it('keeps every journal entry small for a build and a mint over 900 identities with long histories', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    const N = 900;
    const HISTORY = 25;
    const ids = Array.from({ length: N }, (_, i) => wallet(0x1000 + i));
    for (let i = 0; i < N; i += 300) {
      const chunk = ids.slice(i, i + 300);
      const params = Object.fromEntries(chunk.map((w, j) => [`w${j}`, w]));
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_BALANCES_TABLE} (identity_key, balance) VALUES ${chunk.map((_, j) => `(:w${j}, 1)`).join(', ')}`,
        params
      );
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_MODE_TABLE} (identity_key, automatic) VALUES ${chunk.map((_, j) => `(:w${j}, true)`).join(', ')}`,
        params
      );
      // Each has an automatic row for each of the last HISTORY cards.
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_NFTS_TABLE}
          (identity_key, contract, token_id, subscribed, subscribed_count, automatic_subscription)
          VALUES ${chunk
            .flatMap((_, j) =>
              Array.from(
                { length: HISTORY },
                (__, k) => `(:w${j}, :c, ${1000 + k}, true, 1, true)`
              )
            )
            .join(', ')}`,
        { ...params, c: MEMES_CONTRACT }
      );
    }
    // The seed above is written directly; this test checks entry sizes,
    // not a rebuild.
    await updateSubscriptions();
    const finals = await finalIds(
      SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
      'identity_key'
    );
    expect(finals.length).toBeGreaterThan(N);
    // The mint: one airdrop to each listed wallet, then the redemption runs.
    const airdropTo = await sqlExecutor.execute<{ airdrop_address: string }>(
      `SELECT airdrop_address FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE token_id = :card`,
      { card: CARD }
    );
    for (let i = 0; i < airdropTo.length; i += 300) {
      const chunk = airdropTo.slice(i, i + 300);
      await execute(
        `INSERT INTO ${TRANSACTIONS_TABLE}
          (created_at, transaction, block, transaction_date, from_address, to_address,
           contract, token_id, token_count, value, primary_proceeds, royalties,
           gas_gwei, gas_price, gas_price_gwei, gas)
          VALUES ${chunk
            .map(
              (_, j) =>
                `(NOW(), :tx${j}, ${100 + Math.floor((i + j) / 50)}, '2026-11-26 15:00:00', :null, :to${j}, :c, :card, 1, 0, 0, 0, 0, 0, 0, 0)`
            )
            .join(', ')}`,
        {
          null: NULL_ADDRESS,
          c: MEMES_CONTRACT,
          card: CARD,
          ...Object.fromEntries(
            chunk.flatMap((row, j) => [
              [`tx${j}`, `0x${(i + j).toString(16).padStart(64, '0')}`],
              [`to${j}`, row.airdrop_address]
            ])
          )
        }
      );
    }
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 200, 0)`
    );
    for (let run = 0; run < 10; run++) {
      await runIdentityRedemptionWriters();
    }
    const [charged] = await sqlExecutor.execute<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${SUBSCRIPTIONS_ID_REDEEMED_TABLE}`
    );
    expect(Number(charged.n)).toBe(airdropTo.length);
    const [biggest] = await sqlExecutor.execute<{ bytes: number }>(
      `SELECT MAX(OCTET_LENGTH(entry)) AS bytes FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE}`
    );
    expect(Number(biggest.bytes)).toBeLessThanOrEqual(JOURNAL_PART_MAX_BYTES);
  }, 900000);

  it('puts back the signed record heads of the choices it rebuilds', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    const eventId = `0x${'ab'.repeat(32)}`;
    // A choice as the signed write path journals it (here with no row
    // changed): its record's order key is in the entry.
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      journal(
        {
          kind: 'choice',
          inputs: {
            event_id: eventId,
            owner: P1,
            type: 'subs.mode',
            key: '',
            anchor: 900,
            claimed_time: 1795694700007
          }
        },
        { wrappedConnection: connection }
      )
    );
    await loseIdentityTables();
    await execute(`DELETE FROM ${SIGNED_RECORD_HEADS_TABLE}`);
    await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished
    });
    const heads = await sqlExecutor.execute<{
      owner: string;
      family: string;
      rtype: string;
      rkey: string;
      anchor: number;
      claimed_time: number;
      event_id: string;
    }>(
      `SELECT owner, family, rtype, rkey, anchor, claimed_time, event_id FROM ${SIGNED_RECORD_HEADS_TABLE}`
    );
    expect(
      heads.map((h) => [
        h.owner,
        h.family,
        h.rtype,
        h.rkey,
        Number(h.anchor),
        Number(h.claimed_time),
        h.event_id
      ])
    ).toEqual([[P1, 'ps', 'subs.mode', '', 900, 1795694700007, eventId]]);
  });

  it("refuses a money write that breaks the journal's rules, and alerts", async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    await expect(
      sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
        const options = { wrappedConnection: connection };
        const before = await journalBefore(
          {
            rows: [
              { table: 'balances', keys: [{ identity_key: LONE }] },
              { table: 'top_up', keys: [{ hash: '0xbad' }] }
            ]
          },
          options
        );
        // A top-up of 0.1 that credits 1.
        await sqlExecutor.execute(
          `UPDATE ${SUBSCRIPTIONS_ID_BALANCES_TABLE} SET balance = balance + 1 WHERE identity_key = :lone`,
          { lone: LONE },
          options
        );
        await sqlExecutor.execute(
          `INSERT INTO ${SUBSCRIPTIONS_ID_TOP_UP_TABLE}
            (hash, block, transaction_date, from_wallet, amount, identity_key)
            VALUES ('0xbad', 31, '2026-11-26 13:00:00', :lone, 0.1, :lone)`,
          { lone: LONE },
          options
        );
        await journal(
          {
            kind: 'top-up',
            inputs: {
              hash: '0xbad',
              block: 31,
              transaction_date: '2026-11-26 13:00:00',
              from_wallet: LONE,
              amount: 0.1,
              identity_key: LONE
            },
            before
          },
          options
        );
      })
    ).rejects.toThrow("breaks the journal's money rules");
    expect(alert).toHaveBeenCalledWith(
      'SUBSCRIPTIONS_JOURNAL_VERIFY_FAILED',
      expect.stringContaining('top-up')
    );
    alert.mockRestore();
    // Nothing of it was made.
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', LONE)
    ).toBeCloseTo(0.2, 10);
  });

  it("refuses every write while live's journal counter is behind the posted journal, until a new opening", async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa5', 30, '2026-11-26 13:00:00', :lone, 0.05)`,
      { lone: LONE }
    );
    await runIdentityTopUpWriters();
    // A restore from an older backup: live's counter is back before the
    // last posted write.
    await execute(
      `UPDATE ${SUBSCRIPTIONS_ID_CURSORS_TABLE} SET block = block - 1 WHERE id = 'journal'`
    );
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    setJournalSource(() => journalSource);
    try {
      expect(
        await verifyPostedJournal({
          ethereum: await ethereumAsRecorded(),
          fetch: fetchPublished
        })
      ).toBe('behind');
    } finally {
      setJournalSource(null);
    }
    expect(alert).toHaveBeenCalledWith(
      'SUBSCRIPTIONS_JOURNAL_BEHIND',
      expect.stringContaining('Suspend, then go-live')
    );

    // Every write refuses and changes nothing.
    const balancesBefore = await identityBalances();
    const tablesBefore = await identityTablesHash({});
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa6', 31, '2026-11-26 14:00:00', :lone, 0.05)`,
      { lone: LONE }
    );
    await expect(runIdentityTopUpWriters()).rejects.toThrow(
      'behind the posted journal'
    );
    expect(await identityBalances()).toEqual(balancesBefore);
    expect(await identityTablesHash({})).toBe(tablesBefore);
    alert.mockRestore();

    // The runbook: suspend, then go-live loads a new opening, and the
    // writers go on.
    expect(await suspendIdentityTables()).toBe(true);
    expect((await goLiveForTest()).switched).toBe(true);
    await runIdentityTopUpWriters();
    const [marker] = await sqlExecutor.execute(
      `SELECT id FROM ${SUBSCRIPTIONS_ID_CURSORS_TABLE} WHERE id = 'journal-behind'`
    );
    expect(marker).toBeUndefined();
  });

  it('checks the posted journal daily once a records-wave source is bound', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa5', 30, '2026-11-26 13:00:00', :lone, 0.05)`,
      { lone: LONE }
    );
    await runIdentityTopUpWriters();
    expect(await verifyPostedJournal()).toBe('not-bound');
    setJournalSource(() => journalSource);
    try {
      expect(
        await verifyPostedJournal({
          ethereum: await ethereumAsRecorded(),
          fetch: fetchPublished
        })
      ).toBe('passed');
    } finally {
      setJournalSource(null);
    }
  });

  it('rebuilds and verifies a mint of 3,500 tokens in one block, charged in one write of many parts', async () => {
    await seedLegacy();
    const N = 3500;
    const ids = Array.from({ length: N }, (_, i) => wallet(0x8000 + i));
    // In the legacy tables before the cut, so the opening holds them.
    for (let i = 0; i < N; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const params = {
        ...Object.fromEntries(chunk.map((w, j) => [`w${j}`, w])),
        c: MEMES_CONTRACT,
        card: CARD
      };
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_BALANCES_TABLE} (consolidation_key, balance) VALUES ${chunk.map((_, j) => `(:w${j}, 1)`).join(', ')}`,
        params
      );
      await execute(
        `INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE}
          (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription)
          VALUES ${chunk.map((_, j) => `(:w${j}, :c, :card, true, 1, false)`).join(', ')}`,
        params
      );
    }
    expect((await goLiveForTest()).switched).toBe(true);
    await updateSubscriptions();
    const listed = await sqlExecutor.execute<{ airdrop_address: string }>(
      `SELECT airdrop_address FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE token_id = :card`,
      { card: CARD }
    );
    expect(listed.length).toBeGreaterThanOrEqual(N);
    for (let i = 0; i < listed.length; i += 500) {
      const chunk = listed.slice(i, i + 500);
      await execute(
        `INSERT INTO ${TRANSACTIONS_TABLE}
          (created_at, transaction, block, transaction_date, from_address, to_address,
           contract, token_id, token_count, value, primary_proceeds, royalties,
           gas_gwei, gas_price, gas_price_gwei, gas)
          VALUES ${chunk
            .map(
              (_, j) =>
                `(NOW(), :tx${j}, 100, '2026-11-26 15:00:00', :null, :to${j}, :c, :card, 1, 0, 0, 0, 0, 0, 0, 0)`
            )
            .join(', ')}`,
        {
          null: NULL_ADDRESS,
          c: MEMES_CONTRACT,
          card: CARD,
          ...Object.fromEntries(
            chunk.flatMap((row, j) => [
              [
                `tx${j}`,
                `0x${(0x9000 + i + j).toString(16).padStart(64, '0')}`
              ],
              [`to${j}`, row.airdrop_address]
            ])
          )
        }
      );
    }
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 100, 0)`
    );
    await runIdentityRedemptionWriters();
    const parts = (
      await sqlExecutor.execute<{ entry: string }>(
        `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} ORDER BY id`
      )
    )
      .map((row) => JSON.parse(row.entry).body)
      .filter((body) => body?.kind === 'redemption');
    expect(parts.length).toBeGreaterThan(1);
    expect(
      parts.flatMap((body) => body.inputs.charges as unknown[])
    ).toHaveLength(listed.length);
    const ethereum = await ethereumAsRecorded();
    const tablesBefore = await identityTablesHash({});

    await loseIdentityTables();
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished,
      ethereum
    });
    expect(result.missing).toBeNull();
    expect(await identityTablesHash({})).toBe(tablesBefore);
  }, 900000);

  describe('the go-live gate and the signed records compared in shadow', () => {
    const MINTED = 579;
    /** A shadow report of the minted card; a refused record carries its cause. */
    const report = (kind: string, verdict: string, cause?: string) =>
      execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_REPORTS_TABLE} (kind, mode, token_id, verdict, report, created_at)
          VALUES (:kind, 'SHADOW', :card, :verdict, :report, 0)`,
        {
          kind,
          card: MINTED,
          verdict,
          report: JSON.stringify({
            notes: cause ? [`subs.card e-${cause}`, cause] : []
          })
        }
      );
    /** The minted card's list, phase and redemption comparisons match. */
    const mintMatches = async () => {
      for (const kind of ['LIST', 'PHASE', 'REDEMPTIONS']) {
        await report(kind, 'MATCH');
      }
    };
    const records = async (verdict: string, count: number, cause?: string) => {
      for (let i = 0; i < count; i++) {
        await report('RECORD', verdict, cause);
      }
    };

    it('refuses the switch with fewer signed records matched than the setting asks', async () => {
      await mintMatches();
      await records('MATCH', 2);
      expect((await shadowReportsMatch(MINTED)).problems).toEqual([
        `2 signed records matched since card ${MINTED}'s first list; the switch needs 3`
      ]);
      await records('MATCH', 1);
      expect(await shadowReportsMatch(MINTED)).toEqual(
        expect.objectContaining({ ok: true, problems: [] })
      );
      // The setting moves the bar.
      process.env[GO_LIVE_MIN_SIGNED_MATCHES_ENV] = '5';
      try {
        expect((await shadowReportsMatch(MINTED)).problems).toEqual([
          `3 signed records matched since card ${MINTED}'s first list; the switch needs 5`
        ]);
      } finally {
        delete process.env[GO_LIVE_MIN_SIGNED_MATCHES_ENV];
      }
    });

    it('refuses the switch while refused records reach the set share, and lists them by reason', async () => {
      await mintMatches();
      await records('MATCH', 8);
      await records('REFUSED', 1, 'invalid-record:not-bound');
      await records('REFUSED', 1, 'refused:STALE_SIGNED_RECORD');
      const gate = await shadowReportsMatch(MINTED);
      expect(gate.problems).toEqual([
        '2 of 10 signed records were refused (20%); the switch needs under 20%'
      ]);
      expect(gate.checked).toEqual(
        expect.arrayContaining([
          `signed records since card ${MINTED}'s first list: 10 compared, 8 matched, 2 refused`,
          'signed records refused: 1 invalid-record:not-bound',
          'signed records refused: 1 refused:STALE_SIGNED_RECORD'
        ])
      );
      // The setting moves the share.
      process.env[GO_LIVE_MAX_REFUSED_PERCENT_ENV] = '25';
      try {
        expect((await shadowReportsMatch(MINTED)).ok).toBe(true);
      } finally {
        delete process.env[GO_LIVE_MAX_REFUSED_PERCENT_ENV];
      }
    });

    it("passes one person's bad header among many matches", async () => {
      await mintMatches();
      await records('MATCH', 9);
      await records('REFUSED', 1, 'invalid-record:sig');
      const gate = await shadowReportsMatch(MINTED);
      expect(gate).toEqual(expect.objectContaining({ ok: true, problems: [] }));
      expect(gate.checked).toContain(
        'signed records refused: 1 invalid-record:sig'
      );
    });

    it('prints the signed record counts in go-live, refuses on them, and switches when differences are accepted', async () => {
      await seedLegacy();
      await mintMatches();
      await records('MATCH', 1);
      await records('REFUSED', 2, 'invalid-record:not-bound');
      const run = (acceptReportDiffs: boolean) =>
        goLive({
          signedWritesLive: true,
          acceptReportDiffs,
          mintedCard: MINTED,
          postingProbe
        });
      const refused = await run(false);
      expect(refused.switched).toBe(false);
      expect(refused.steps).toEqual(
        expect.arrayContaining([
          `checked signed records since card ${MINTED}'s first list: 3 compared, 1 matched, 2 refused`,
          'checked signed records refused: 2 invalid-record:not-bound',
          `problem: 1 signed records matched since card ${MINTED}'s first list; the switch needs 3`,
          'problem: 2 of 3 signed records were refused (67%); the switch needs under 20%',
          'refused: the shadow comparisons do not match'
        ])
      );
      expect(await subscriptionWritePathNow()).toBe('LEGACY');
      expect((await run(true)).switched).toBe(true);
    });
  });

  it('stops a rebuild at a write missing from the journal, though no later write or checkpoint touches its rows', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    // Two top-ups after the switch, to two identities.
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa5', 30, '2026-11-26 13:00:00', :lone, 0.05),
          ('0xa6', 31, '2026-11-26 13:05:00', :a, 0.1)`,
      { lone: LONE, a: A }
    );
    expect(await creditIdentityTopUps()).toBe(2);
    const rows = await sqlExecutor.execute<{ entry: string }>(
      `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE chain = 'public' ORDER BY id`
    );
    const bodies = rows.map((row) => journalBodyOf(JSON.parse(row.entry)));
    const topUps = bodies.filter((body) => body?.kind === 'top-up');
    expect(topUps).toHaveLength(2);
    // The first top-up was never posted; nothing after it touches its rows.
    const lost = topUps[0]!.n;
    expect(lost).toBeLessThan(topUps[1]!.n);
    const gapped: JournalSource = {
      async *walk() {
        for (const row of rows) {
          const entry = JSON.parse(row.entry);
          if (journalBodyOf(entry)?.n !== lost) {
            yield { entry };
          }
        }
      }
    };
    // The daily check of the posted journal finds the gap, and alerts.
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    setJournalSource(() => gapped);
    try {
      expect(
        await verifyPostedJournal({
          ethereum: await ethereumAsRecorded(),
          fetch: fetchPublished
        })
      ).toBe('failed');
      expect(alert).toHaveBeenCalledWith(
        'SUBSCRIPTIONS_JOURNAL_VERIFY_FAILED',
        expect.stringContaining(
          `n=${lost} is missing between n=${lost - 1} and n=${lost + 1}: a write was never posted`
        )
      );
    } finally {
      setJournalSource(null);
      alert.mockRestore();
    }
    // A rebuild from it stops before loading anything.
    const tablesBefore = await identityTablesHash({});
    await loseIdentityTables();
    await expect(
      rebuildIdentityTables({ source: gapped, fetch: fetchPublished })
    ).rejects.toThrow(
      `n=${lost} is missing between n=${lost - 1} and n=${lost + 1}, a write that was never posted`
    );
    // With the write, the same rebuild holds.
    const result = await rebuildIdentityTables({
      source: journalSource,
      fetch: fetchPublished
    });
    expect(result.missing).toBeNull();
    expect(await identityTablesHash({})).toBe(tablesBefore);
  });

  it('alerts when journal entries wait in sealed segments whose heads fail to post', async () => {
    await seedLegacy();
    expect((await goLiveForTest()).switched).toBe(true);
    const closer = (post: RecordsWavePoster['post']) =>
      new RecordLogSegmenter({
        store: recordLogDb,
        pinner: {
          pin: async () => 'bafy-test',
          fetch: async () => Buffer.alloc(0)
        },
        archiver: { upload: async () => 'arweave-test' },
        poster: { post },
        wave: { drops: async function* () {} },
        serviceWallets: [],
        providers: []
      });
    // The closer seals every open entry; posting the head fails.
    await closer(async () => {
      throw new Error('the records wave did not answer');
    }).closeSegments({});
    const [queue] = await sqlExecutor.execute<{
      sealed: number | string;
      open: number | string;
    }>(
      `SELECT SUM(segment_seq IS NOT NULL) AS sealed, SUM(segment_seq IS NULL) AS open
        FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE chain = 'public'`
    );
    expect(Number(queue.sealed)).toBeGreaterThan(0);
    expect(Number(queue.open)).toBe(0);
    // Within the limit nothing is wrong yet; past it the loop alerts.
    expect(await journalPosting()).toEqual({ ok: true, reason: null });
    await execute(
      `UPDATE ${SIGNED_RECORD_LOG_ENTRIES_TABLE} SET created_at = created_at - :age`,
      { age: JOURNAL_POSTING_MAX_AGE_MS + 60_000 }
    );
    const alert = jest.spyOn(Logger.prototype, 'errorWithCode');
    try {
      await runIdentityTopUpWriters();
      expect(alert).toHaveBeenCalledWith(
        'SUBSCRIPTIONS_JOURNAL_STALE',
        expect.stringContaining('unposted')
      );
    } finally {
      alert.mockRestore();
    }
    // Once the head posts, its entries leave the table and all is well.
    expect(await closer(async () => 'head-drop-1').postHeads({})).toBe(1);
    expect(await journalPosting()).toEqual({ ok: true, reason: null });
  });

  it('backs the switch only with matching list, phase and redemption comparisons of the minted card', async () => {
    const report = (kind: string, token: number | null, verdict: string) =>
      execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_REPORTS_TABLE} (kind, mode, token_id, verdict, report, created_at)
          VALUES (:kind, 'SHADOW', :token, :verdict, '{}', 0)`,
        { kind, token, verdict }
      );
    // Wednesday's mint differs, Thursday's list matches.
    await report('LIST', 579, 'MATCH');
    await report('PHASE', 579, 'DIFF');
    await report('REDEMPTIONS', 579, 'DIFF');
    await report('LIST', 580, 'MATCH');
    const verdict = await shadowReportsMatch(579);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('PHASE comparison'),
        expect.stringContaining('REDEMPTIONS comparison')
      ])
    );
    await execute(`DELETE FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE}`);
    await report('LIST', 579, 'MATCH');
    await report('PHASE', 579, 'MATCH');
    await report('REDEMPTIONS', 579, 'MATCH');
    // Signed changes work: three matched.
    for (let i = 0; i < 3; i++) {
      await report('RECORD', null, 'MATCH');
    }
    await report('LIST', 580, 'MATCH');
    expect(await shadowReportsMatch(579)).toEqual(
      expect.objectContaining({ ok: true, problems: [] })
    );
  });

  it('in shadow, gives identity-only rows ids the legacy table never hands out', async () => {
    await seedLegacy();
    await cutAndLoad(false);
    // X subscribes on the identity side only (as a wide identity would).
    const X = wallet(0x99);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_ID_BALANCES_TABLE} (identity_key, balance) VALUES (:x, 1)`,
      { x: X }
    );
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_ID_MODE_TABLE} (identity_key, automatic) VALUES (:x, true)`,
      { x: X }
    );
    const first = await buildIdentityList({
      tokenId: CARD,
      eligibilityBasis: { seasonId: null },
      buildAtMs: Date.parse('2026-11-25T00:01:00Z'),
      idOf: (identity) =>
        identity === P1 ? 1 : identity === LONE ? 2 : undefined
    });
    // The legacy table hands the next card ids 3 and 4.
    const second = await buildIdentityList({
      tokenId: CARD + 1,
      eligibilityBasis: { seasonId: null },
      buildAtMs: Date.parse('2026-11-27T00:01:00Z'),
      idOf: (identity) => (identity === P1 ? 3 : undefined)
    });
    const idOf = (rows: { identityKey: string; id: number }[], key: string) =>
      rows.find((r) => r.identityKey === key)?.id;
    expect(idOf(first.rows, P1)).toBe(1);
    expect(idOf(first.rows, X)).toBe(SHADOW_ONLY_ID_FROM);
    expect(idOf(second.rows, P1)).toBe(3);
    expect(idOf(second.rows, X)).toBe(SHADOW_ONLY_ID_FROM + 1);
  });

  it('pauses unsigned writes during go-live and refuses them right after the switch, whatever a cache says', async () => {
    await seedLegacy();
    // Another container warmed its cache before go-live.
    const otherContainer = new SubscriptionsIdentitySwitch();
    expect(await otherContainer.writeMode()).toBe('OFF');
    await closeSubscriptionWrites();
    await expect(unsignedUnsubscribe(LONE)).rejects.toThrow('paused');
    await openSubscriptionWrites();
    const result = await goLive({
      signedWritesLive: true,
      acceptReportDiffs: true,
      mintedCard: 0,
      postingProbe,
      settleMs: 0
    });
    expect(result.switched).toBe(true);
    expect(result.steps).toContain('unsigned writes paused');
    // Its cache still says OFF; the write route reads the row now.
    expect(await otherContainer.writeMode()).toBe('OFF');
    await expect(unsignedUnsubscribe(LONE)).rejects.toThrow('signed now');
  });

  it('keeps unsigned writes paused through the load and the publish, until the switch', async () => {
    await seedLegacy();
    // LONE unsubscribes from the open card while go-live uploads the files,
    // after the load has run.
    let during = 'not tried';
    uploadFile.mockImplementation(async (bytes: Buffer) => {
      if (during === 'not tried') {
        try {
          await unsignedUnsubscribe(LONE);
          during = 'accepted';
        } catch (error) {
          during = (error as Error).message;
        }
      }
      const url = `https://example.test/file-${published.size}`;
      published.set(url, bytes.toString('utf8'));
      return { url };
    });
    const result = await goLive({
      signedWritesLive: true,
      acceptReportDiffs: true,
      mintedCard: 0,
      postingProbe,
      settleMs: 0
    });
    expect(result.switched).toBe(true);
    expect(during).toContain('paused');
    // Refused, so both sides still have LONE subscribed.
    const subscribed = async (table: string, keyColumn: string) =>
      (
        await sqlExecutor.execute<{ subscribed: number }>(
          `SELECT subscribed FROM ${table} WHERE ${keyColumn} = :k AND token_id = :card`,
          { k: LONE, card: CARD }
        )
      ).map((row) => Number(row.subscribed));
    expect(
      await subscribed(SUBSCRIPTIONS_NFTS_TABLE, 'consolidation_key')
    ).toEqual([1]);
    expect(
      await subscribed(SUBSCRIPTIONS_ID_NFTS_TABLE, 'identity_key')
    ).toEqual([1]);
  });

  it('lets one go-live, load or rebuild hold the write pause at a time', async () => {
    await seedLegacy();
    const now = Date.now();
    expect(await claimSubscriptionWrites(now)).toBe(true);
    expect(await claimSubscriptionWrites(now + 1000)).toBe(false);
    // A second go-live, or a rebuild, refuses while the first holds it.
    const refused = await goLiveForTest();
    expect(refused.switched).toBe(false);
    expect(refused.steps.join('\n')).toContain('holds the write pause');
    await expect(
      rebuildIdentityTables({ source: journalSource, fetch: fetchPublished })
    ).rejects.toThrow('holds the write pause');
    // A pause older than the switch window was left by a run that died.
    expect(await claimSubscriptionWrites(now + SWITCH_CUT_WINDOW_MS + 1)).toBe(
      true
    );
    await openSubscriptionWrites();
    expect((await goLiveForTest()).switched).toBe(true);
  });

  it("lifts only its own write pause: a run that outlived the window can't lift the next run's", async () => {
    await seedLegacy();
    const first = Date.now();
    expect(await claimSubscriptionWrites(first)).toBe(true);
    // The first run outlives the switch window; a second one takes over.
    const second = first + SWITCH_CUT_WINDOW_MS + 1;
    expect(await claimSubscriptionWrites(second)).toBe(true);
    // The first run can neither renew the pause nor lift it.
    expect(await renewSubscriptionWrites(first, second + 1)).toBe(false);
    await releaseSubscriptionWrites(first);
    expect(await subscriptionWritePathNow(second + 2)).toBe('PAUSED');
    // The second renews and lifts its own.
    expect(await renewSubscriptionWrites(second, second + 3)).toBe(true);
    await releaseSubscriptionWrites(second + 3);
    expect(await subscriptionWritePathNow(second + 4)).toBe('LEGACY');
  });

  it('ignores a writes-closed marker older than the switch window, and open-writes deletes it', async () => {
    await seedLegacy();
    const now = Date.now();
    await closeSubscriptionWrites(now - SWITCH_CUT_WINDOW_MS - 1000);
    expect(await subscriptionWritePathNow(now)).toBe('LEGACY');
    await closeSubscriptionWrites(now);
    expect(await subscriptionWritePathNow(now)).toBe('PAUSED');
    await openSubscriptionWrites();
    expect(await subscriptionWritePathNow(now)).toBe('LEGACY');
  });

  it('after the switch, posts redemption warnings from the identity side only', async () => {
    await seed();
    noSubscriptionWarning.mockReset();
    // An airdrop to an address on no list, identity or legacy.
    const STRANGER = wallet(0x77);
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xstray', 50, '2026-11-26 15:00:00', :null, :to, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      { null: NULL_ADDRESS, to: STRANGER, c: MEMES_CONTRACT, card: CARD }
    );
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 49, 0)`
    );
    await redeemSubscriptions();
    expect(noSubscriptionWarning).not.toHaveBeenCalled();
    await runIdentityRedemptionWriters();
    expect(noSubscriptionWarning).toHaveBeenCalledTimes(1);
    expect(noSubscriptionWarning.mock.calls[0][0]).toEqual(
      expect.objectContaining({ airdropAddress: STRANGER })
    );
  });

  it('charges an airdrop once in the identity tables, the same as the legacy loop', async () => {
    await seed();
    await updateSubscriptions();
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xmint', 50, '2026-11-26 15:00:00', :null, :lone, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      { null: NULL_ADDRESS, lone: LONE, c: MEMES_CONTRACT, card: CARD }
    );
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 49, 0)`
    );
    await redeemSubscriptions();
    await runIdentityRedemptionWriters();
    await runIdentityRedemptionWriters();

    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', LONE)
    ).toBe(0.13471);
    expect(
      await balance(SUBSCRIPTIONS_BALANCES_TABLE, 'consolidation_key', LONE)
    ).toBe(0.13471);
    const [report] = await sqlExecutor.execute<{ verdict: string }>(
      `SELECT verdict FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'REDEMPTIONS'`
    );
    expect(report.verdict).toBe('MATCH');
  });

  it('charges an airdrop once when a load commits after the run read its cursor', async () => {
    await seedLegacy();
    await cutAndLoad(false);
    process.env[SHADOW_ENV] = 'true';
    subscriptionsIdentitySwitch.invalidate();
    await updateSubscriptions();
    // Two editions on both lists, so a second charge would find one left.
    for (const table of [
      SUBSCRIPTIONS_NFTS_FINAL_TABLE,
      SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE
    ]) {
      await execute(
        `UPDATE ${table} SET subscribed_count = 2 WHERE consolidation_key = :lone`,
        { lone: LONE }
      );
    }
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xmint', 50, '2026-11-26 15:00:00', :null, :lone, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      { null: NULL_ADDRESS, lone: LONE, c: MEMES_CONTRACT, card: CARD }
    );
    await execute(
      `INSERT INTO ${TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE} (created_at, block, timestamp)
        VALUES (NOW(), 49, 0)`
    );
    // The legacy loop charges the airdrop.
    await redeemSubscriptions();

    // The identity run reads its cursor and the airdrop. Before its
    // transaction starts, a load commits: cut from the legacy tables, which
    // already hold the charge, with the cursor at the airdrop's block.
    const runTransaction =
      sqlExecutor.executeNativeQueriesInTransaction.bind(sqlExecutor);
    const transaction = jest
      .spyOn(sqlExecutor, 'executeNativeQueriesInTransaction')
      .mockImplementationOnce(async (...args) => {
        await cutAndLoad(false);
        return runTransaction(...args);
      });
    try {
      await runIdentityRedemptionWriters();
    } finally {
      transaction.mockRestore();
    }
    await runIdentityRedemptionWriters();

    // Charged once, by the load. Without the cursor check the run charged
    // it again into the loaded tables: 0.06942.
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', LONE)
    ).toBe(0.13471);
    const [redeemed] = await sqlExecutor.execute<{ count: number }>(
      `SELECT SUM(count) AS count FROM ${SUBSCRIPTIONS_ID_REDEEMED_TABLE}`
    );
    expect(Number(redeemed.count)).toBe(1);
    const [cursor] = await sqlExecutor.execute<{ block: number }>(
      `SELECT block FROM ${SUBSCRIPTIONS_ID_CURSORS_TABLE} WHERE id = :id`,
      { id: REDEMPTION_CURSOR_ID }
    );
    expect(Number(cursor.block)).toBe(50);
  });

  it('after the switch, charges up to the highest memes block while the legacy loop is behind', async () => {
    await seed();
    await updateSubscriptions();
    await execute(
      `INSERT INTO ${TRANSACTIONS_TABLE}
        (created_at, transaction, block, transaction_date, from_address, to_address,
         contract, token_id, token_count, value, primary_proceeds, royalties,
         gas_gwei, gas_price, gas_price_gwei, gas)
        VALUES (NOW(), '0xmint', 50, '2026-11-26 15:00:00', :null, :lone, :c, :card,
         1, 0, 0, 0, 0, 0, 0, 0)`,
      {
        null: NULL_ADDRESS,
        lone: LONE,
        c: MEMES_CONTRACT.toLowerCase(),
        card: CARD
      }
    );
    // The legacy loop has not run since: its processed block is still 1.
    await runIdentityRedemptionWriters();
    await runIdentityRedemptionWriters();

    // Charged once in the identity tables, the truth; not yet in legacy.
    // Bounded by the legacy loop's block, the run would charge nothing.
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', LONE)
    ).toBe(0.13471);
    expect(
      await balance(SUBSCRIPTIONS_BALANCES_TABLE, 'consolidation_key', LONE)
    ).toBe(0.2);
    const [cursor] = await sqlExecutor.execute<{ block: number }>(
      `SELECT block FROM ${SUBSCRIPTIONS_ID_CURSORS_TABLE} WHERE id = :id`,
      { id: REDEMPTION_CURSOR_ID }
    );
    expect(Number(cursor.block)).toBe(50);
    // The comparison names what it could not compare yet, with no
    // unexplained difference, so it raises no alert.
    const reports = await sqlExecutor.execute<{ report: string }>(
      `SELECT report FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'REDEMPTIONS'`
    );
    expect(reports).toHaveLength(1);
    const report = JSON.parse(reports[0].report);
    expect(report.mode).toBe('TRUTH');
    expect(report.diffs).toEqual([]);
    expect(report.unexplained).toBe(0);
    expect(report.notes).toEqual([
      "1 airdrop transaction(s) after the legacy loop's block 1: not compared; the legacy loop had not charged them"
    ]);
  });

  it('after the switch, compares the airdrop the legacy loop charged and names the later one, for one identity in one run', async () => {
    await seed();
    await updateSubscriptions();
    // Two editions for LONE on both lists, so both airdrops find one.
    for (const [table, column] of [
      [SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key'],
      [SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key']
    ]) {
      await execute(
        `UPDATE ${table} SET subscribed_count = 2 WHERE ${column} = :lone AND token_id = :card`,
        { lone: LONE, card: CARD }
      );
    }
    const airdrop = (hash: string, block: number) =>
      execute(
        `INSERT INTO ${TRANSACTIONS_TABLE}
          (created_at, transaction, block, transaction_date, from_address, to_address,
           contract, token_id, token_count, value, primary_proceeds, royalties,
           gas_gwei, gas_price, gas_price_gwei, gas)
          VALUES (NOW(), :hash, :block, '2026-11-26 15:00:00', :null, :lone, :c, :card,
           1, 0, 0, 0, 0, 0, 0, 0)`,
        {
          hash,
          block,
          null: NULL_ADDRESS,
          lone: LONE,
          c: MEMES_CONTRACT.toLowerCase(),
          card: CARD
        }
      );
    // The legacy loop charges the airdrop at block 40, and stops there.
    await airdrop('0xlow', 40);
    await redeemSubscriptions();
    await airdrop('0xhigh', 50);
    await runIdentityRedemptionWriters();

    // The identity side charged both; legacy only the first.
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', LONE)
    ).toBe(0.06942);
    expect(
      await balance(SUBSCRIPTIONS_BALANCES_TABLE, 'consolidation_key', LONE)
    ).toBe(0.13471);
    const reports = await sqlExecutor.execute<{ report: string }>(
      `SELECT report FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'REDEMPTIONS'`
    );
    expect(reports).toHaveLength(1);
    const report = JSON.parse(reports[0].report);
    // The airdrop at block 40 is compared and matches; the one at 50 and
    // LONE's balance are named as not compared.
    expect(report.diffs).toEqual([]);
    expect(report.unexplained).toBe(0);
    expect(report.notes).toEqual([
      "1 airdrop transaction(s) after the legacy loop's block 40: not compared; the legacy loop had not charged them",
      `balance of ${LONE} not compared: charged after the legacy loop's block too`
    ]);
  });

  it('goes live with a top-up queued for a key wider than the legacy columns, keyed to its identity and credited once', async () => {
    await seedLegacy();
    const { W, P9, wideKey } = await seedWideIdentity();
    // The top-up loop's write queues the whole top-up for this key, as
    // persistTopUps does when the key-width guard holds the key back: no
    // legacy row, no credit.
    const queuedTopUp = {
      hash: `0x${'e1'.repeat(32)}`,
      block: 40,
      transaction_date: new Date('2026-11-25T10:00:00Z'),
      from_wallet: W,
      amount: 0.3
    };
    await deferSubscriptionWrites(
      [
        {
          kind: 'TOP_UP',
          consolidationKey: wideKey,
          dedupe: queuedTopUp.hash,
          payload: { topUp: queuedTopUp },
          reason: {
            narrow: [{ table: 'subscriptions_redeemed', width: 567 }],
            pendingEarlier: false
          }
        }
      ],
      executorSink()
    );

    // go-live cuts, verifies, loads and compares: the cut credits the
    // waiting top-up to P9, and the opening keys P9 by the queue's key.
    expect((await goLiveForTest()).switched).toBe(true);
    expect(
      await sqlExecutor.execute(
        `SELECT consolidation_key, identity_key FROM ${SUBSCRIPTIONS_ID_KEY_MAP_TABLE}
          WHERE identity_key = :p`,
        { p: P9 }
      )
    ).toEqual([{ consolidation_key: wideKey, identity_key: P9 }]);
    const credited = () =>
      sqlExecutor.execute<{ hash: string; identity_key: string }>(
        `SELECT hash, identity_key FROM ${SUBSCRIPTIONS_ID_TOP_UP_TABLE}
          WHERE from_wallet = :w`,
        { w: W }
      );
    expect(await credited()).toEqual([
      { hash: queuedTopUp.hash, identity_key: P9 }
    ]);
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', P9)
    ).toBe(0.3);

    // The writer finds it credited: no second credit.
    await runIdentityTopUpWriters();
    await runIdentityTopUpWriters();
    expect(await credited()).toHaveLength(1);
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', P9)
    ).toBe(0.3);
  });

  it("refuses go-live when a credited waiting top-up's wide key now spans identities, as for a legacy key", async () => {
    await seedLegacy();
    const { W, wideKey } = await seedWideIdentity();
    const queuedTopUp = {
      hash: `0x${'e3'.repeat(32)}`,
      block: 40,
      transaction_date: new Date('2026-11-25T10:00:00Z'),
      from_wallet: W,
      amount: 0.3
    };
    await deferSubscriptionWrites(
      [
        {
          kind: 'TOP_UP',
          consolidationKey: wideKey,
          dedupe: queuedTopUp.hash,
          payload: { topUp: queuedTopUp },
          reason: {
            narrow: [{ table: 'subscriptions_redeemed', width: 567 }],
            pendingEarlier: false
          }
        }
      ],
      executorSink()
    );
    // After the queueing, the last wallet leaves the identity for another
    // principal's: the queued key's wallets now span two identities.
    const wallets = wideKey.split('-');
    const leaver = wallets[wallets.length - 1];
    const rest = wallets.slice(0, -1).join('-');
    const P10 = `0x${'ba'.padStart(64, '0')}`;
    await execute(
      `UPDATE ${ADDRESS_CONSOLIDATION_KEY} SET consolidation_key = :rest WHERE address <> :leaver AND consolidation_key = :k`,
      { rest, leaver, k: wideKey }
    );
    await execute(
      `UPDATE ${ADDRESS_CONSOLIDATION_KEY} SET consolidation_key = :leaver WHERE address = :leaver`,
      { leaver }
    );
    await execute(
      `UPDATE ${IDENTITIES_TABLE} SET consolidation_key = :rest WHERE profile_id = 'profile-9'`,
      { rest }
    );
    await execute(
      `INSERT INTO ${IDENTITIES_TABLE} (consolidation_key, profile_id, primary_address, tdh, rep, cic, level_raw)
        VALUES (:leaver, 'profile-10', :leaver, 0, 0, 0, 0)`,
      { leaver }
    );
    await execute(
      `INSERT INTO identity_chain_principals (principal_id, profile_id, origin, created_at) VALUES (:p, 'profile-10', 'LEGACY', 0)`,
      { p: P10 }
    );

    // The cut credits the top-up to the sender's identity, but blocks the
    // key as it blocks a legacy key that spans identities.
    const result = await goLiveForTest();
    expect(result.switched).toBe(false);
    expect(result.steps.join(' ')).toContain('no blocked keys');
    expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('OFF');
    expect(
      await sqlExecutor.execute(
        `SELECT consolidation_key FROM ${SUBSCRIPTION_DEFERRED_WRITES_TABLE}
          WHERE kind = 'TOP_UP' AND replayed_at IS NULL`
      )
    ).toEqual([{ consolidation_key: wideKey }]);
  });

  it('goes live with a log line, a final row and an automatic choice waiting for a key wider than the legacy columns', async () => {
    await seedLegacy();
    const { P9, wideKey } = await seedWideIdentity();
    const reason = { narrow: [], pendingEarlier: false };
    await deferSubscriptionWrites(
      [
        {
          kind: 'LOG',
          consolidationKey: wideKey,
          dedupe: 'wide-log',
          payload: { log: 'Subscription Mode set to Automatic' },
          reason
        },
        {
          kind: 'FINAL_ROW',
          consolidationKey: wideKey,
          dedupe: 'wide-final',
          payload: { consolidation_key: wideKey, token_id: CARD },
          reason
        },
        {
          kind: 'AUTO_SUBSCRIPTION',
          consolidationKey: wideKey,
          dedupe: 'wide-auto',
          payload: { consolidation_key: wideKey, token_id: CARD },
          reason
        }
      ],
      executorSink()
    );
    // The log line is carried into the history; the final row and the
    // choice are left to the next build. None of them is current state the
    // opening must key, so the cut verifies, loads and compares as before.
    expect((await goLiveForTest()).switched).toBe(true);
    const [logs] = await sqlExecutor.execute<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM ${SUBSCRIPTIONS_ID_LOGS_TABLE} WHERE identity_key = :p`,
      { p: P9 }
    );
    expect(Number(logs.n)).toBe(1);
  });

  it("credits a new top-up to the sender's identity once", async () => {
    await seed();
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa2', 60, '2026-11-26 13:00:00', :a, 0.1)`,
      { a: A }
    );
    await runIdentityTopUpWriters();
    await runIdentityTopUpWriters();
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', P1)
    ).toBe(0.6);
  });

  it('turns automatic mode on for a first top-up as the legacy mode change does', async () => {
    await seed();
    const W = wallet(8);
    // W unsubscribed from the upcoming card before it had a balance.
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_ID_NFTS_TABLE}
        (identity_key, contract, token_id, subscribed, subscribed_count, automatic_subscription)
        VALUES (:w, :c, :card, false, 1, false)`,
      { w: W, c: MEMES_CONTRACT, card: CARD }
    );
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa4', 62, '2026-11-26 14:00:00', :w, 0.1)`,
      { w: W }
    );
    await runIdentityTopUpWriters();
    const [mode] = await sqlExecutor.execute<{
      automatic: number;
      updated_at: string;
    }>(
      `SELECT automatic, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
         FROM ${SUBSCRIPTIONS_ID_MODE_TABLE} WHERE identity_key = :w`,
      { w: W }
    );
    // The mode time is the top-up's transaction time, so a rebuild writes it too.
    expect([Number(mode.automatic), mode.updated_at]).toEqual([
      1,
      '2026-11-26 14:00:00'
    ]);
    const [row] = await sqlExecutor.execute<{ subscribed: number }>(
      `SELECT subscribed FROM ${SUBSCRIPTIONS_ID_NFTS_TABLE} WHERE identity_key = :w`,
      { w: W }
    );
    expect(Number(row.subscribed)).toBe(1);
    const lines = await sqlExecutor.execute<{ log: string }>(
      `SELECT log FROM ${SUBSCRIPTIONS_ID_LOGS_TABLE} WHERE identity_key = :w ORDER BY id`,
      { w: W }
    );
    expect(lines.map((l) => l.log)).toEqual([
      'Subscription Mode set to Automatic',
      `Subscribed to Meme #${CARD}`
    ]);
  });

  it("leaves the identity's mode row as it was when the folded wallet brings no mode", async () => {
    await seed();
    const W = wallet(8);
    // Less than a card: a balance and no mode.
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa4', 62, '2026-11-26 13:00:00', :w, 0.05)`,
      { w: W }
    );
    await runIdentityTopUpWriters();
    const modeOf = (key: string) =>
      sqlExecutor.execute<{
        automatic: number;
        subscribe_all_editions: number;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT automatic, subscribe_all_editions, CAST(created_at AS CHAR) AS created_at,
            CAST(updated_at AS CHAR) AS updated_at
          FROM ${SUBSCRIPTIONS_ID_MODE_TABLE} WHERE identity_key = :key`,
        { key }
      );
    expect(await modeOf(W)).toEqual([]);
    const before = await modeOf(P1);
    expect(before).toHaveLength(1);
    // W joins P1's identity on the chain; the mirror re-keys it.
    await execute(
      `INSERT INTO ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key) VALUES (:w, :k)`,
      { w: W, k: `${A}-${W}` }
    );
    await execute(
      `UPDATE ${ADDRESS_CONSOLIDATION_KEY} SET consolidation_key = :k WHERE address = :a`,
      { k: `${A}-${W}`, a: A }
    );
    await execute(
      `UPDATE ${IDENTITIES_TABLE} SET consolidation_key = :k WHERE profile_id = 'profile-1'`,
      { k: `${A}-${W}` }
    );
    await runIdentityTopUpWriters();
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', W)
    ).toBe(null);
    expect(await modeOf(P1)).toEqual(before);
  });

  it('folds a wallet that binds after the opening into its identity', async () => {
    await seed();
    const W = wallet(7);
    await execute(
      `INSERT INTO ${SUBSCRIPTIONS_TOP_UP_TABLE} (hash, block, transaction_date, from_wallet, amount)
        VALUES ('0xa3', 61, '2026-11-26 13:00:00', :w, 0.25)`,
      { w: W }
    );
    await runIdentityTopUpWriters();
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', W)
    ).toBe(0.25);
    // W joins P1's identity on the chain; the mirror re-keys it.
    await execute(
      `INSERT INTO ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key) VALUES (:w, :k)`,
      { w: W, k: `${A}-${W}` }
    );
    await execute(
      `UPDATE ${ADDRESS_CONSOLIDATION_KEY} SET consolidation_key = :k WHERE address = :a`,
      { k: `${A}-${W}`, a: A }
    );
    await execute(
      `UPDATE ${IDENTITIES_TABLE} SET consolidation_key = :k WHERE profile_id = 'profile-1'`,
      { k: `${A}-${W}` }
    );
    await runIdentityTopUpWriters();
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', W)
    ).toBe(null);
    expect(
      await balance(SUBSCRIPTIONS_ID_BALANCES_TABLE, 'identity_key', P1)
    ).toBe(0.75);
  });
});

describeWithSeed(
  'phase pulls on the distribution preparation transaction',
  [],
  () => {
    beforeEach(() => {
      published.clear();
      uploadFile.mockReset().mockImplementation(async (bytes: Buffer) => {
        const url = `https://example.test/file-${published.size}`;
        published.set(url, bytes.toString('utf8'));
        return { url };
      });
      closerPosts = true;
    });
    afterEach(() => {
      delete process.env[SHADOW_ENV];
      subscriptionsIdentitySwitch.invalidate();
    });

    /** A phase pull as the routes and Drop Forge's worker run it. */
    const pullInPreparation = <T>(
      pull: (ctx: { connection?: any }) => Promise<T>
    ) =>
      dropForgePreparationRepository.run(
        MEMES_CONTRACT,
        CARD,
        (_, ctx) => pull(ctx),
        {},
        false,
        false,
        'MANUAL'
      );
    const journalPhases = async () =>
      (
        await sqlExecutor.execute<{ entry: string }>(
          `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE lane = 'subs' ORDER BY id`
        )
      )
        .map((r) => JSON.parse(r.entry).body)
        .filter((b: any) => b?.kind === 'phase');
    const counter = async () => {
      const rows = await sqlExecutor.execute<{ block: number }>(
        `SELECT block FROM ${SUBSCRIPTIONS_ID_CURSORS_TABLE} WHERE id = 'journal'`
      );
      return rows.length ? Number(rows[0].block) : 0;
    };
    const phases = async (table: string, key: string) =>
      (await finalIds(table, key)).map((r) => [Number(r.id), r.phase]);
    const phaseReports = () =>
      sqlExecutor.execute<{ verdict: string; mode: string }>(
        `SELECT verdict, mode FROM ${SUBSCRIPTIONS_ID_REPORTS_TABLE} WHERE kind = 'PHASE' ORDER BY id`
      );

    it('after the switch, a phase pull commits and rolls back with the preparation, and its reset journals inside it', async () => {
      await seed();
      await updateSubscriptions();
      expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe('TRUTH');
      const phasesBefore = (await journalPhases()).length;
      const counterBefore = await counter();

      await expect(
        pullInPreparation(async (ctx) => {
          await getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx);
          throw new Error('after the pull');
        })
      ).rejects.toThrow('after the pull');
      expect((await journalPhases()).length).toBe(phasesBefore);
      expect(await counter()).toBe(counterBefore);
      for (const [, phase] of await phases(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key'
      )) {
        expect(phase).toBeNull();
      }
      for (const [, phase] of await phases(
        SUBSCRIPTIONS_NFTS_FINAL_TABLE,
        'consolidation_key'
      )) {
        expect(phase).toBeNull();
      }

      const { airdrops } = await pullInPreparation((ctx) =>
        getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx)
      );
      expect(airdrops.length).toBeGreaterThan(0);
      const identity = await phases(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key'
      );
      expect(identity.length).toBeGreaterThan(0);
      expect(identity.every(([, p]) => p === 'Public')).toBe(true);
      expect(
        await phases(SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key')
      ).toEqual(identity);
      const pulled = await journalPhases();
      expect(pulled.length).toBe(phasesBefore + 1);
      expect(pulled[pulled.length - 1].inputs.phase).toBe('Public');
      expect(await counter()).toBe(counterBefore + 1);

      await resetAllowlist(MEMES_CONTRACT, CARD);
      for (const [, phase] of await phases(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key'
      )) {
        expect(phase).toBeNull();
      }
      for (const [, phase] of await phases(
        SUBSCRIPTIONS_NFTS_FINAL_TABLE,
        'consolidation_key'
      )) {
        expect(phase).toBeNull();
      }
      const reset = await journalPhases();
      expect(reset.length).toBe(phasesBefore + 2);
      expect(reset[reset.length - 1].inputs.reset).toBe(true);
      expect(
        await dropForgePreparationRepository.readMode(MEMES_CONTRACT, CARD)
      ).toBe('UNSTARTED');
    });

    /**
     * After the switch, with a wide identity (P9) on the next card's list:
     * its final row is on the identity side only, since the key-width guard
     * holds its legacy copy back.
     */
    const switchWithWideIdentity = async () => {
      await seedLegacy();
      const { W, P9, wideKey } = await seedWideIdentity();
      // A top-up for the wide key, queued whole and credited at the cut: it
      // covers a card, so automatic mode is on and the next list has P9.
      const queuedTopUp = {
        hash: `0x${'e4'.repeat(32)}`,
        block: 40,
        transaction_date: new Date('2026-11-25T10:00:00Z'),
        from_wallet: W,
        amount: 0.3
      };
      await deferSubscriptionWrites(
        [
          {
            kind: 'TOP_UP',
            consolidationKey: wideKey,
            dedupe: queuedTopUp.hash,
            payload: { topUp: queuedTopUp },
            reason: {
              narrow: [{ table: 'subscriptions_redeemed', width: 567 }],
              pendingEarlier: false
            }
          }
        ],
        executorSink()
      );
      expect((await goLiveForTest()).switched).toBe(true);
      await updateSubscriptions();

      const identityRows = await finalIds(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key'
      );
      expect(identityRows.map((r) => r.key)).toContain(P9);
      expect(
        (
          await finalIds(SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key')
        ).map((r) => r.key)
      ).not.toContain(wideKey);
      return { P9, identityRows };
    };

    it("after the switch, Drop Forge reads the final rows the switch names: a wide identity's row is there", async () => {
      const { P9, identityRows } = await switchWithWideIdentity();
      const setPhase = (table: string, where: string, phase: string | null) =>
        sqlExecutor.execute(
          `UPDATE ${table} SET phase = :phase
          WHERE contract = :c AND token_id = :card AND ${where}`,
          { phase, c: MEMES_CONTRACT, card: CARD, p: P9 }
        );

      // Readiness counts every subscriber as Public, the wide one included.
      const [, publicAllocations] = await readinessAllocations(
        MEMES_CONTRACT,
        CARD
      );
      expect(
        publicAllocations.reduce((sum, a) => sum + Number(a.total), 0)
      ).toBe(identityRows.length);

      // Only the wide identity's row has a phase: the ranked read and the
      // preparation's mode see it.
      await setPhase(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key = :p',
        'Phase 0'
      );
      const ranked = await fetchRankedFinalSubscriptions(
        MEMES_CONTRACT,
        CARD,
        {}
      );
      expect(ranked).toHaveLength(1);
      expect(
        await dropForgePreparationRepository.readMode(MEMES_CONTRACT, CARD)
      ).toBe('MANUAL');

      // Every row but the wide identity's has a phase: it is still unassigned.
      await setPhase(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key <> :p',
        'Phase 0'
      );
      await setPhase(
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        'identity_key = :p',
        null
      );
      await setPhase(SUBSCRIPTIONS_NFTS_FINAL_TABLE, '1 = 1', 'Phase 0');
      expect(
        await hasUnassignedFinalSubscriptions(MEMES_CONTRACT, CARD, {})
      ).toBe(true);
    });

    it("after the switch, the API's Public airdrop answers read the final rows the switch names: a wide identity's row is there", async () => {
      const { P9, identityRows } = await switchWithWideIdentity();
      // Every row of the card is a Public airdrop, on both sides.
      for (const table of [
        SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
        SUBSCRIPTIONS_NFTS_FINAL_TABLE
      ]) {
        await sqlExecutor.execute(
          `UPDATE ${table} SET phase = 'Public'
            WHERE contract = :c AND token_id = :card`,
          { c: MEMES_CONTRACT, card: CARD }
        );
      }

      // The minting claim's Public Phase counts every subscriber.
      const publicPhase = (
        await fetchMintingAirdrops(CARD, MEMES_CONTRACT)
      ).find((row) => row.phase === 'Public Phase');
      expect(Number(publicPhase?.total)).toBe(identityRows.length);

      // The wide identity's wallet sees its Public airdrop.
      const [wide] = await sqlExecutor.execute<{
        airdrop_address: string;
        subscribed_count: number;
      }>(
        `SELECT airdrop_address, subscribed_count
          FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE}
          WHERE contract = :c AND token_id = :card AND identity_key = :p`,
        { c: MEMES_CONTRACT, card: CARD, p: P9 }
      );
      expect(Number(wide.subscribed_count)).toBeGreaterThan(0);
      await sqlExecutor.execute(
        `INSERT INTO ${DISTRIBUTION_NORMALIZED_TABLE}
          (card_id, contract, wallet, wallet_display, airdrops, total_spots,
           total_count, minted, allowlist)
          VALUES (:card, :c, :w, :w, 0, 0, 0, 0, '[]')`,
        {
          card: CARD,
          c: MEMES_CONTRACT.toLowerCase(),
          w: wide.airdrop_address.toLowerCase()
        }
      );
      const allocation = await walletDistributionAllocationsDb.findByWallet(
        MEMES_CONTRACT,
        CARD,
        wide.airdrop_address,
        {}
      );
      expect(allocation.publicAirdropCount).toBe(Number(wide.subscribed_count));
    });

    it('in shadow, the identity split runs after the preparation commits, never after it rolls back', async () => {
      await seedLegacy();
      await cutAndLoad(false);
      process.env[SHADOW_ENV] = 'true';
      subscriptionsIdentitySwitch.invalidate();
      await updateSubscriptions();

      await expect(
        pullInPreparation(async (ctx) => {
          await getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx);
          throw new Error('after the pull');
        })
      ).rejects.toThrow('after the pull');
      // Rolled back: neither side has the phase, and the shadow never ran.
      for (const [table, key] of [
        [SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key'],
        [SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key']
      ]) {
        for (const [, phase] of await phases(table, key)) {
          expect(phase).toBeNull();
        }
      }
      expect(await phaseReports()).toEqual([]);

      await pullInPreparation((ctx) =>
        getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx)
      );
      // Committed: the legacy pull, then the identity split in its own
      // transaction, done and compared before the preparation returned.
      const legacy = await phases(
        SUBSCRIPTIONS_NFTS_FINAL_TABLE,
        'consolidation_key'
      );
      expect(legacy.length).toBeGreaterThan(0);
      expect(legacy.every(([, p]) => p === 'Public')).toBe(true);
      expect(
        await phases(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
      ).toEqual(legacy);
      expect(await phaseReports()).toEqual([
        { verdict: 'MATCH', mode: 'SHADOW' }
      ]);
    });

    it("in shadow, a worker step rolled back to its savepoint runs no identity split, and the job's failure still commits", async () => {
      await seedLegacy();
      await cutAndLoad(false);
      process.env[SHADOW_ENV] = 'true';
      subscriptionsIdentitySwitch.invalidate();
      await updateSubscriptions();
      const jobId = 'savepoint-rollback-job';
      await sqlExecutor.execute(
        `INSERT INTO ${DROP_FORGE_JOBS_TABLE}
          (id, contract, claim_id, kind, step, status, updated_at)
          VALUES (:id, :contract, :claim, 'PROCESS_ALL', 0, 'PENDING', :now)`,
        {
          id: jobId,
          contract: MEMES_CONTRACT.toLowerCase(),
          claim: CARD,
          now: Date.now()
        }
      );

      // As Drop Forge's worker runs a step: the pull succeeds inside the
      // preparation, then a later statement of the same step fails, and the
      // worker rolls back to its savepoint and commits the job's failure.
      expect(
        await dropForgeJobsRepository.processOne(
          (_, ctx) =>
            dropForgePreparationRepository.run(
              MEMES_CONTRACT,
              CARD,
              async (__, txCtx) => {
                await getPublicSubscriptions(MEMES_CONTRACT, CARD, txCtx);
                throw new Error('a later statement of the step failed');
              },
              ctx,
              false,
              false,
              'MANUAL'
            ),
          {},
          jobId
        )
      ).toBe(true);

      const [job] = await sqlExecutor.execute<{ status: string }>(
        `SELECT status FROM ${DROP_FORGE_JOBS_TABLE} WHERE id = :id`,
        { id: jobId }
      );
      expect(job.status).toBe('FAILED');
      // The savepoint undid the legacy pull, and the identity split it had
      // registered never ran: no phase on either side, and no comparison.
      for (const [table, key] of [
        [SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key'],
        [SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key']
      ]) {
        const rows = await phases(table, key);
        expect(rows.length).toBeGreaterThan(0);
        for (const [, phase] of rows) {
          expect(phase).toBeNull();
        }
      }
      expect(await phaseReports()).toEqual([]);
    });

    describe('a logged allowlist write against a Drop Forge preparation, on two connections, after the switch', () => {
      const mintEntries: MintLogEntryBody[] = [];
      const mintLog: MintRecordLogPort = {
        append: async (queued: readonly MintRecordLogEntry[]) => {
          for (const entry of queued) {
            if (entry.t === 'entry') {
              mintEntries.push(entry.body as unknown as MintLogEntryBody);
            }
          }
        }
      };
      const recorder = new MintLogRecorder(
        {
          isMintLogShadowEnabled: () => true,
          isMintLogPrimaryEnabled: () => false,
          isMintLogReplayCheckEnabled: () => false
        },
        () => ({ records: null, log: mintLog })
      );
      const mintSpec = <T>(kind: MintLogKind): MintWriteSpec<T> => ({
        kind,
        card: mintCard(MEMES_CONTRACT.toLowerCase(), CARD),
        actor: {
          type: 'admin',
          wallet: `0x${'9'.repeat(40)}`,
          authority: 'test'
        },
        intent: { route: kind, params: {}, body: null }
      });
      const gate = () => {
        let open!: () => void;
        const opened = new Promise<void>((resolve) => {
          open = resolve;
        });
        return { open, opened };
      };
      /**
       * Waits until another session's statement on `table` is running, which
       * for these statements means waiting for a lock: the holders' own
       * statements are done, and their sessions sit idle in a transaction.
       */
      const waitingOn = async (table: string) => {
        for (let i = 0; i < 200; i++) {
          const [row] = await sqlExecutor.execute<{ waiting: number }>(
            `SELECT COUNT(*) AS waiting FROM information_schema.processlist
              WHERE info LIKE '%${table}%' AND info NOT LIKE '%processlist%'`
          );
          if (Number(row.waiting) > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`no statement waited on ${table}`);
      };
      /** The route's reset: logged, inside Drop Forge's reset. */
      const loggedReset = (paused?: { held: Promise<void>; at: () => void }) =>
        loggedPreparationReset({
          spec: mintSpec<void>('dist.reset'),
          contract: MEMES_CONTRACT,
          claim: CARD,
          reset: async (ctx) => {
            await resetAllowlistRows(MEMES_CONTRACT, CARD, ctx);
            paused?.at();
            await paused?.held;
          },
          recorder
        });
      /** Drop Forge's worker pulling Public under the preparation, unlogged. */
      const workerPull = (paused?: { held: Promise<void>; at: () => void }) =>
        dropForgePreparationRepository.run(
          MEMES_CONTRACT,
          CARD,
          async (_, ctx) => {
            const result = await getPublicSubscriptions(
              MEMES_CONTRACT,
              CARD,
              ctx
            );
            paused?.at();
            await paused?.held;
            return result;
          },
          {},
          false,
          false,
          'MANUAL'
        );
      /** A logged write that takes the mint head and no Drop Forge lock. */
      const plainLoggedWrite = () =>
        recorder.write(mintSpec<void>('dist.airdrops'), async () => {
          await sqlExecutor.execute(
            `INSERT INTO ${DISTRIBUTION_TABLE}
              (card_id, contract, phase, wallet, wallet_tdh, wallet_balance,
               wallet_unique_balance, count, count_airdrop, count_allowlist)
              VALUES (:card, :contract, 'Airdrop', :wallet, 0, 0, 0, 1, 1, 0)`,
            {
              card: CARD,
              contract: MEMES_CONTRACT.toLowerCase(),
              wallet: `0x${'8'.repeat(40)}`
            }
          );
        });
      const journalKinds = async () =>
        (await journalPhases()).map((body: any) =>
          body.inputs?.reset ? 'reset' : `phase ${body.inputs?.phase}`
        );

      beforeEach(async () => {
        mintEntries.length = 0;
        await seed();
        await updateSubscriptions();
        expect(await subscriptionsIdentitySwitch.writeModeOrFail()).toBe(
          'TRUTH'
        );
      });

      it('one logged write takes one answer from the switch, for every capture and its replay check', async () => {
        // The switch read answers "legacy" once, then "identity": as if
        // go-live committed in the middle of the write.
        const answers = [false];
        const identityTruth = jest.fn(async () => answers.shift() ?? true);
        const flipping = new MintLogRecorder(
          {
            isMintLogShadowEnabled: () => true,
            isMintLogPrimaryEnabled: () => false,
            isMintLogReplayCheckEnabled: () => true
          },
          () => ({ records: null, log: mintLog }),
          undefined,
          new MintStateReader(undefined, undefined, identityTruth)
        );

        await loggedPreparationWrite({
          spec: mintSpec<unknown>('dist.public'),
          contract: MEMES_CONTRACT,
          claim: CARD,
          write: (ctx) => getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx),
          start: 'MANUAL',
          recorder: flipping
        });

        expect(identityTruth).toHaveBeenCalledTimes(1);
        const [entry] = mintEntries;
        expect(entry.kind).toBe('dist.public');
        expect(
          entry.effects.subscription_phases?.upsert.length
        ).toBeGreaterThan(0);
        expect(entry.effects.subscription_phases_identity).toBeUndefined();
        expect(entry.checks.replay).toBe('match');
      });

      it('the logged write first: the preparation waits on the preparation row, and both finish', async () => {
        const held = gate();
        const reached = gate();
        const reset = loggedReset({ held: held.opened, at: reached.open });
        let pull: Promise<unknown> = Promise.resolve();
        try {
          // The reset holds the preparation, the mint head and the journal
          // counter; the worker stops at the preparation row, before either.
          await reached.opened;
          pull = workerPull();
          await waitingOn('drop_forge_preparations');
        } finally {
          held.open();
        }

        await Promise.all([reset, pull]);
        expect(mintEntries.map((entry) => entry.kind)).toEqual(['dist.reset']);
        expect(await journalKinds()).toEqual(['reset', 'phase Public']);
      });

      it('the preparation first: the logged write waits on the preparation row, not the mint head, and both finish', async () => {
        const held = gate();
        const reached = gate();
        const pull = workerPull({ held: held.opened, at: reached.open });
        let reset: Promise<unknown> = Promise.resolve();
        try {
          // The worker holds the preparation and the journal counter; the
          // logged reset stops at the preparation row, before the mint head.
          await reached.opened;
          reset = loggedReset();
          await waitingOn('drop_forge_preparations');
          // So another logged write takes the mint head and finishes.
          await plainLoggedWrite();
          expect(mintEntries.map((entry) => entry.kind)).toEqual([
            'dist.airdrops'
          ]);
        } finally {
          held.open();
        }

        await Promise.all([pull, reset]);
        expect(mintEntries.map((entry) => entry.kind)).toEqual([
          'dist.airdrops',
          'dist.reset'
        ]);
        expect(await journalKinds()).toEqual(['phase Public', 'reset']);
      });
    });

    it('the mint log across the switch: each side logs and rebuilds the final table it wrote', async () => {
      const entries: MintLogEntryBody[] = [];
      const recorder = new MintLogRecorder(
        {
          isMintLogShadowEnabled: () => true,
          isMintLogPrimaryEnabled: () => false,
          isMintLogReplayCheckEnabled: () => true
        },
        () => ({
          records: null,
          log: {
            append: async (queued: readonly MintRecordLogEntry[]) => {
              for (const entry of queued) {
                if (entry.t === 'entry') {
                  entries.push(entry.body as unknown as MintLogEntryBody);
                }
              }
            }
          }
        })
      );
      const logged = <T>(kind: MintLogKind) => ({
        spec: {
          kind,
          card: mintCard(MEMES_CONTRACT.toLowerCase(), CARD),
          actor: {
            type: 'admin' as const,
            wallet: `0x${'9'.repeat(40)}`,
            authority: 'test'
          },
          intent: { route: kind, params: {}, body: null }
        } as MintWriteSpec<T>,
        contract: MEMES_CONTRACT,
        claim: CARD,
        recorder
      });
      const publicPull = () =>
        loggedPreparationWrite({
          ...logged<unknown>('dist.public'),
          write: (ctx) => getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx),
          start: 'MANUAL'
        });
      const reset = () =>
        loggedPreparationReset({
          ...logged<void>('dist.reset'),
          reset: (ctx) => resetAllowlistRows(MEMES_CONTRACT, CARD, ctx)
        });
      const ids = (diff?: { upsert: { id?: unknown }[] }) =>
        (diff?.upsert ?? []).map((row) => Number(row.id)).sort((a, b) => a - b);

      // Before the switch: the legacy list, pulled Public and logged.
      await seedLegacy();
      const { P9, wideKey } = await seedWideIdentity();
      await updateSubscriptions();
      await publicPull();

      // The switch. The opening keeps the legacy ids; the wide identity's
      // row is then the identity side's alone, as its next list makes it.
      expect((await goLiveForTest()).switched).toBe(true);
      const [{ maxId }] = await sqlExecutor.execute<{ maxId: number }>(
        `SELECT MAX(id) AS maxId FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE}`
      );
      const wideId = Number(maxId) + 1000;
      await sqlExecutor.execute(
        `INSERT INTO ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE}
          (id, identity_key, consolidation_key, contract, token_id,
           subscribed_count, airdrop_address, balance, subscribed_at,
           phase, phase_subscriptions, phase_position, redeemed_count)
          VALUES (:id, :p, :k, :c, :card, 1, :w, 1, '2026-11-26', NULL, -1, -1, 0)`,
        {
          id: wideId,
          p: P9,
          k: wideKey,
          c: MEMES_CONTRACT,
          card: CARD,
          w: wideKey.split('-')[0]
        }
      );
      // All three phase columns, as the mint log's parts carry them.
      const phaseColumns = (table: string) =>
        sqlExecutor.execute<{
          id: number;
          phase: string | null;
          phase_subscriptions: number;
          phase_position: number;
        }>(
          `SELECT id, phase, phase_subscriptions, phase_position FROM ${table}
            WHERE contract = :c AND token_id = :card ORDER BY id`,
          { c: MEMES_CONTRACT, card: CARD }
        );

      // After it: a reset and a Public pull, logged.
      await reset();
      await publicPull();
      const live = {
        legacy: await phases(
          SUBSCRIPTIONS_NFTS_FINAL_TABLE,
          'consolidation_key'
        ),
        identity: await phases(
          SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
          'identity_key'
        )
      };
      const liveColumns = {
        legacy: await phaseColumns(SUBSCRIPTIONS_NFTS_FINAL_TABLE),
        identity: await phaseColumns(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE)
      };
      expect(live.identity).toContainEqual([wideId, 'Public']);
      expect(live.legacy.map(([id]) => id)).not.toContain(wideId);

      // Before the switch an entry carries the legacy part only; after it,
      // both, and the wide row is in the identity part alone.
      expect(entries.map((entry) => entry.kind)).toEqual([
        'dist.public',
        'dist.reset',
        'dist.public'
      ]);
      expect(entries.map((entry) => entry.checks.replay)).toEqual([
        'match',
        'match',
        'match'
      ]);
      const [before, , after] = entries;
      expect(ids(before.effects.subscription_phases).length).toBeGreaterThan(0);
      expect(ids(before.effects.subscription_phases_identity)).toEqual([]);
      expect(ids(after.effects.subscription_phases_identity)).toEqual(
        live.identity.map(([id]) => Number(id)).sort((a, b) => a - b)
      );
      expect(ids(after.effects.subscription_phases)).toEqual(
        live.legacy.map(([id]) => Number(id)).sort((a, b) => a - b)
      );

      const emptyMintTables = async () => {
        for (const table of [
          DISTRIBUTION_TABLE,
          DISTRIBUTION_NORMALIZED_TABLE,
          MINTING_MERKLE_ROOTS_TABLE,
          MINTING_MERKLE_PROOFS_TABLE,
          MINT_LOG_HEAD_TABLE,
          MINT_LOG_CARD_HEADS_TABLE
        ]) {
          await sqlExecutor.execute(`DELETE FROM ${table}`);
        }
      };
      const rebuildMintLog = () =>
        new MintLogRebuilder({
          put: async () => {
            throw new Error('no files in this log');
          },
          get: async () => {
            throw new Error('no files in this log');
          }
        }).rebuild(entries);

      // A rebuild in the registry's order. The subscriptions rebuild has
      // restored the identity rows from the journal, one of them to a value
      // the mint log never saw; the legacy phases and the mint tables are
      // gone. The mint log gives back the legacy phases and leaves every
      // identity row as the journal restored it.
      await emptyMintTables();
      await sqlExecutor.execute(
        `UPDATE ${SUBSCRIPTIONS_NFTS_FINAL_TABLE}
          SET phase = NULL, phase_subscriptions = -1, phase_position = -1`
      );
      await sqlExecutor.execute(
        `UPDATE ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE}
          SET phase = 'Phase 9', phase_subscriptions = 1, phase_position = 1
          WHERE id = :id`,
        { id: wideId }
      );
      const restored = await phaseColumns(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE);
      expect(restored).toContainEqual(
        expect.objectContaining({ id: wideId, phase: 'Phase 9' })
      );
      await rebuildMintLog();
      expect(await phaseColumns(SUBSCRIPTIONS_NFTS_FINAL_TABLE)).toEqual(
        liveColumns.legacy
      );
      expect(await phaseColumns(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE)).toEqual(
        restored
      );

      // After a suspend and a second go-live the wide identity's row is gone
      // from the new opening; the entries that named it still rebuild.
      await sqlExecutor.execute(
        `DELETE FROM ${SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE} WHERE id = :id`,
        { id: wideId }
      );
      await emptyMintTables();
      await rebuildMintLog();
      expect(await phaseColumns(SUBSCRIPTIONS_NFTS_FINAL_TABLE)).toEqual(
        liveColumns.legacy
      );

      // Out of order, before the legacy final rows are rebuilt, the mint log
      // rebuild stops and says what must run first.
      await emptyMintTables();
      await sqlExecutor.execute(
        `DELETE FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE}`
      );
      await expect(rebuildMintLog()).rejects.toThrow(
        "the legacy subscription tables' rebuild creates these rows and must run before the mint log rebuild"
      );
    });

    it("in shadow, the identity split waits for the card's preparation row, and reads the rows after it", async () => {
      await seedLegacy();
      await cutAndLoad(false);
      process.env[SHADOW_ENV] = 'true';
      subscriptionsIdentitySwitch.invalidate();
      await updateSubscriptions();
      const id = `${MEMES_CONTRACT.toLowerCase()}:${CARD}`;
      await sqlExecutor.execute(
        `INSERT INTO ${DROP_FORGE_PREPARATIONS_TABLE} (id, results)
          VALUES (:id, '{}') ON DUPLICATE KEY UPDATE id = :id`,
        { id }
      );
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let lockHeld!: () => void;
      const held = new Promise<void>((resolve) => {
        lockHeld = resolve;
      });
      // Another transaction holds the card's preparation, as a pull or a
      // reset does.
      const holder = sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          await sqlExecutor.execute(
            `SELECT id FROM ${DROP_FORGE_PREPARATIONS_TABLE} WHERE id = :id FOR UPDATE`,
            { id },
            { wrappedConnection: connection }
          );
          lockHeld();
          await released;
        }
      );
      let pull: Promise<unknown> = Promise.resolve();
      try {
        await held;
        // Outside a transaction the legacy pull commits at once, and its
        // identity split then waits on the preparation row: its locking
        // read stays in the processlist until the holder lets go.
        pull = getPublicSubscriptions(MEMES_CONTRACT, CARD);
        let waiting = 0;
        for (let i = 0; i < 200 && !waiting; i++) {
          const [row] = await sqlExecutor.execute<{ waiting: number }>(
            `SELECT COUNT(*) AS waiting FROM information_schema.processlist
              WHERE info LIKE '%${DROP_FORGE_PREPARATIONS_TABLE}%FOR UPDATE%'
                AND info NOT LIKE '%processlist%'`
          );
          waiting = Number(row.waiting);
          if (!waiting) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
        expect(waiting).toBe(1);
        for (const [, phase] of await phases(
          SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
          'identity_key'
        )) {
          expect(phase).toBeNull();
        }
        expect(await phaseReports()).toEqual([]);
      } finally {
        release();
        await holder;
        await pull;
      }
      expect(
        await phases(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
      ).toEqual(
        await phases(SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key')
      );
      expect(await phaseReports()).toEqual([
        { verdict: 'MATCH', mode: 'SHADOW' }
      ]);
    });

    describe('the reset in shadow', () => {
      /** Shadow, with card 1 pulled Public on both sides. */
      const shadowWithPublicPull = async () => {
        await seedLegacy();
        await cutAndLoad(false);
        process.env[SHADOW_ENV] = 'true';
        subscriptionsIdentitySwitch.invalidate();
        await updateSubscriptions();
        await pullInPreparation((ctx) =>
          getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx)
        );
        const legacy = await phases(
          SUBSCRIPTIONS_NFTS_FINAL_TABLE,
          'consolidation_key'
        );
        expect(legacy.length).toBeGreaterThan(0);
        expect(legacy.every(([, phase]) => phase === 'Public')).toBe(true);
        expect(
          await phases(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
        ).toEqual(legacy);
      };
      const shadowResets = async () =>
        (
          await sqlExecutor.execute<{ entry: string }>(
            `SELECT entry FROM ${SIGNED_RECORD_LOG_ENTRIES_TABLE} WHERE lane = 'subs-shadow' ORDER BY id`
          )
        )
          .map((r) => JSON.parse(r.entry).body)
          .filter((b: any) => b?.kind === 'phase' && b?.inputs?.reset === true);
      const allPhases = async (table: string, key: string) =>
        (await phases(table, key)).map(([, phase]) => phase);

      it('a logged reset that rolls back changes neither side and journals no shadow reset', async () => {
        await shadowWithPublicPull();

        await expect(
          loggedPreparationReset({
            spec: {
              kind: 'dist.reset',
              card: mintCard(MEMES_CONTRACT.toLowerCase(), CARD),
              actor: {
                type: 'admin',
                wallet: `0x${'9'.repeat(40)}`,
                authority: 'test'
              },
              intent: { route: 'dist.reset', params: {}, body: null }
            },
            contract: MEMES_CONTRACT,
            claim: CARD,
            reset: async (ctx) => {
              await resetAllowlistRows(MEMES_CONTRACT, CARD, ctx);
              throw new Error('after the reset');
            }
          })
        ).rejects.toThrow('after the reset');

        for (const [table, key] of [
          [SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key'],
          [SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key']
        ]) {
          expect(
            (await allPhases(table, key)).every((phase) => phase === 'Public')
          ).toBe(true);
        }
        expect(await shadowResets()).toEqual([]);
      });

      it('a committed reset resets the identity rows after it, with one shadow reset entry', async () => {
        await shadowWithPublicPull();

        await loggedPreparationReset({
          spec: {
            kind: 'dist.reset',
            card: mintCard(MEMES_CONTRACT.toLowerCase(), CARD),
            actor: {
              type: 'admin',
              wallet: `0x${'9'.repeat(40)}`,
              authority: 'test'
            },
            intent: { route: 'dist.reset', params: {}, body: null }
          },
          contract: MEMES_CONTRACT,
          claim: CARD,
          reset: (ctx) => resetAllowlistRows(MEMES_CONTRACT, CARD, ctx)
        });

        for (const [table, key] of [
          [SUBSCRIPTIONS_NFTS_FINAL_TABLE, 'consolidation_key'],
          [SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key']
        ]) {
          expect(
            (await allPhases(table, key)).every((phase) => phase === null)
          ).toBe(true);
        }
        expect(await shadowResets()).toHaveLength(1);
      });

      it("waits for the card's preparation row before it resets the identity rows", async () => {
        await shadowWithPublicPull();
        const id = `${MEMES_CONTRACT.toLowerCase()}:${CARD}`;
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let lockHeld!: () => void;
        const held = new Promise<void>((resolve) => {
          lockHeld = resolve;
        });
        const holder = sqlExecutor.executeNativeQueriesInTransaction(
          async (connection) => {
            await sqlExecutor.execute(
              `SELECT id FROM ${DROP_FORGE_PREPARATIONS_TABLE} WHERE id = :id FOR UPDATE`,
              { id },
              { wrappedConnection: connection }
            );
            lockHeld();
            await released;
          }
        );
        let reset: Promise<unknown> = Promise.resolve();
        try {
          await held;
          // Outside a transaction the legacy reset commits at once, and the
          // identity reset after it waits on the preparation row.
          reset = resetAllowlistRows(MEMES_CONTRACT, CARD, {});
          let waiting = 0;
          for (let i = 0; i < 200 && !waiting; i++) {
            const [row] = await sqlExecutor.execute<{ waiting: number }>(
              `SELECT COUNT(*) AS waiting FROM information_schema.processlist
                WHERE info LIKE '%${DROP_FORGE_PREPARATIONS_TABLE}%FOR UPDATE%'
                  AND info NOT LIKE '%processlist%'`
            );
            waiting = Number(row.waiting);
            if (!waiting) {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
          }
          expect(waiting).toBe(1);
          expect(
            (
              await allPhases(
                SUBSCRIPTIONS_NFTS_FINAL_TABLE,
                'consolidation_key'
              )
            ).every((phase) => phase === null)
          ).toBe(true);
          expect(
            (
              await allPhases(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
            ).every((phase) => phase === 'Public')
          ).toBe(true);
        } finally {
          release();
          await holder;
          await reset;
        }
        expect(
          (
            await allPhases(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
          ).every((phase) => phase === null)
        ).toBe(true);
        expect(await shadowResets()).toHaveLength(1);
      });

      it('a failed identity reset leaves the legacy reset, logs, and saves a failed phase report', async () => {
        await shadowWithPublicPull();
        const journalBefore = jest
          .spyOn(journalModule, 'journalBefore')
          .mockRejectedValueOnce(new Error('identity reset failed'));
        const errors = jest.spyOn(Logger.prototype, 'error');
        try {
          try {
            await resetAllowlistRows(MEMES_CONTRACT, CARD, {});
          } finally {
            journalBefore.mockRestore();
          }
          expect(
            (
              await allPhases(
                SUBSCRIPTIONS_NFTS_FINAL_TABLE,
                'consolidation_key'
              )
            ).every((phase) => phase === null)
          ).toBe(true);
          expect(
            (
              await allPhases(SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE, 'identity_key')
            ).every((phase) => phase === 'Public')
          ).toBe(true);
          expect(errors).toHaveBeenCalledWith(
            '[SHADOW ALLOWLIST RESET FAILED]',
            expect.any(Error)
          );
          expect(await phaseReports()).toContainEqual({
            verdict: 'FAILED',
            mode: 'SHADOW'
          });
        } finally {
          errors.mockRestore();
        }
      });
    });

    it('in shadow, a failing identity split leaves the preparation committed, logs the failure, and the gate refuses', async () => {
      await seedLegacy();
      await cutAndLoad(false);
      process.env[SHADOW_ENV] = 'true';
      subscriptionsIdentitySwitch.invalidate();
      await updateSubscriptions();
      // Only the identity split journals in shadow, so this fails it alone.
      const journalBefore = jest
        .spyOn(journalModule, 'journalBefore')
        .mockRejectedValueOnce(new Error('identity write failed'));
      const errors = jest.spyOn(Logger.prototype, 'error');
      try {
        const { airdrops } = await pullInPreparation((ctx) =>
          getPublicSubscriptions(MEMES_CONTRACT, CARD, ctx)
        );
        expect(airdrops.length).toBeGreaterThan(0);
      } finally {
        journalBefore.mockRestore();
      }
      try {
        // The legacy pull committed; the identity rows have no phase.
        const legacy = await phases(
          SUBSCRIPTIONS_NFTS_FINAL_TABLE,
          'consolidation_key'
        );
        expect(legacy.every(([, p]) => p === 'Public')).toBe(true);
        for (const [, phase] of await phases(
          SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE,
          'identity_key'
        )) {
          expect(phase).toBeNull();
        }
        expect(errors).toHaveBeenCalledWith(
          '[SHADOW PHASE SPLIT FAILED] [Public]',
          expect.any(Error)
        );
        expect(await phaseReports()).toEqual([
          { verdict: 'FAILED', mode: 'SHADOW' }
        ]);
        // The failed comparison holds the switch back.
        const gate = await shadowReportsMatch(CARD);
        expect(gate.ok).toBe(false);
        expect(gate.problems).toEqual(
          expect.arrayContaining([
            expect.stringMatching(
              new RegExp(`^PHASE comparison \\d+ \\(card ${CARD}\\) is a DIFF$`)
            )
          ])
        );
      } finally {
        errors.mockRestore();
      }
    });
  }
);
