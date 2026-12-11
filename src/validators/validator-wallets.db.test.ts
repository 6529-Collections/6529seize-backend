import 'reflect-metadata';
import {
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  IDENTITY_CHAIN_WALLETS_TABLE,
  VALIDATOR_ROSTER_DAYS_TABLE,
  VALIDATOR_WALLET_DAYS_TABLE,
  VALIDATOR_WALLETS_TABLE
} from '@/constants/db-tables';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  anAddressConsolidationKeys,
  withAddressConsolidationKeys
} from '@/tests/fixtures/address-consolidation-key.fixture';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { RosterWallet, ValidatorWalletsDb } from './validator-wallets.db';

const W1 = '0x1000000000000000000000000000000000000001';
const W2 = '0x2000000000000000000000000000000000000002';
const W3 = '0x3000000000000000000000000000000000000003';
/** Consolidated on 6529.io, bound to no identity on the chain. */
const W4 = '0x4000000000000000000000000000000000000004';
/** Bound to an identity on the chain, consolidated on 6529.io with no one. */
const W5 = '0x5000000000000000000000000000000000000005';

const P_CONSOLIDATED = `0x${'a1'.repeat(32)}`;
const P_SINGLE = `0x${'a3'.repeat(32)}`;
const P_CHAIN_ONLY = `0x${'a5'.repeat(32)}`;

const consolidatedKeys = anAddressConsolidationKeys([W1, W2]);
const consolidated = anIdentity(
  {},
  {
    consolidation_key: consolidatedKeys[0].consolidation_key,
    profile_id: 'profile-consolidated',
    primary_address: W1,
    handle: 'consolidated'
  }
);
const single = anIdentity(
  {},
  {
    consolidation_key: W3,
    profile_id: 'profile-single',
    primary_address: W3,
    handle: 'single'
  }
);
const siteOnly = anIdentity(
  {},
  {
    consolidation_key: W4,
    profile_id: 'profile-site-only',
    primary_address: W4,
    handle: 'siteonly'
  }
);

const principal = (principal_id: string, profile_id: string) => ({
  principal_id,
  profile_id,
  origin: 'LEGACY',
  created_at: 1
});

const binding = (wallet: string, principal_id: string) => ({
  wallet,
  principal_id,
  bound_from_height: 1,
  updated_at: 1
});

describeWithSeed(
  'ValidatorWalletsDb',
  [
    withIdentities([consolidated, single, siteOnly]),
    withAddressConsolidationKeys([
      ...consolidatedKeys,
      ...anAddressConsolidationKeys([W3]),
      ...anAddressConsolidationKeys([W4])
    ]),
    {
      table: IDENTITY_CHAIN_PRINCIPALS_TABLE,
      rows: [
        principal(P_CONSOLIDATED, 'profile-consolidated'),
        principal(P_SINGLE, 'profile-single'),
        principal(P_CHAIN_ONLY, 'profile-chain-only')
      ]
    },
    {
      table: IDENTITY_CHAIN_WALLETS_TABLE,
      rows: [
        binding(W1, P_CONSOLIDATED),
        binding(W2, P_CONSOLIDATED),
        binding(W3, P_SINGLE),
        binding(W5, P_CHAIN_ONLY)
      ]
    }
  ],
  () => {
    const repo = new ValidatorWalletsDb(() => sqlExecutor);

    /** Records a day whose counts match its wallets. */
    async function record(day: number, rosterWallets: RosterWallet[]) {
      await repo.recordDay(day, rosterWallets, {
        admitted: rosterWallets.length,
        rosterAccounts: rosterWallets.length
      });
    }

    /** Validating identities, with no freshness cut. */
    async function validating() {
      return repo.findValidatingIdentities(0);
    }

    async function wallets() {
      return sqlExecutor.execute<{
        wallet: string;
        first_day: number;
        last_day: number;
      }>(
        `select wallet, first_day, last_day from ${VALIDATOR_WALLETS_TABLE} order by wallet`
      );
    }

    async function days() {
      return sqlExecutor.execute<{ wallet: string; day: number }>(
        `select wallet, day from ${VALIDATOR_WALLET_DAYS_TABLE} order by day, wallet`
      );
    }

    it('has no recorded day before the first run', async () => {
      await expect(repo.findNewestRecordedDay()).resolves.toBeNull();
      await expect(validating()).resolves.toEqual([]);
    });

    it('records a day: its rows, new wallets and their last day', async () => {
      await record(100, [
        { wallet: W1, firstDay: 90 },
        { wallet: W3, firstDay: 95 }
      ]);

      await expect(days()).resolves.toEqual([
        { wallet: W1, day: 100 },
        { wallet: W3, day: 100 }
      ]);
      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 100 },
        { wallet: W3, first_day: 95, last_day: 100 }
      ]);
      await expect(repo.findNewestRecordedDay()).resolves.toBe(100);
    });

    it('never moves a first day later when a later day gives a later date', async () => {
      await record(100, [{ wallet: W1, firstDay: 90 }]);
      await record(101, [{ wallet: W1, firstDay: 101 }]);

      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 101 }
      ]);
    });

    it('moves a first day earlier when a later day gives an earlier date', async () => {
      await record(100, [
        { wallet: W1, firstDay: 99 },
        { wallet: W3, firstDay: 95 }
      ]);
      await record(101, [
        { wallet: W1, firstDay: 40 },
        { wallet: W3, firstDay: 95 }
      ]);

      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 40, last_day: 101 },
        { wallet: W3, first_day: 95, last_day: 101 }
      ]);
    });

    it('changes nothing when the same day is recorded again', async () => {
      await record(100, [{ wallet: W1, firstDay: 90 }]);
      await record(100, [{ wallet: W1, firstDay: 99 }]);

      await expect(days()).resolves.toEqual([{ wallet: W1, day: 100 }]);
      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 100 }
      ]);
    });

    it('never moves a last day back', async () => {
      await record(101, [{ wallet: W1, firstDay: 90 }]);
      await record(100, [{ wallet: W1, firstDay: 90 }]);

      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 101 }
      ]);
    });

    it("finds a day's wallets", async () => {
      await record(100, [
        { wallet: W1, firstDay: 90 },
        { wallet: W3, firstDay: 95 }
      ]);
      await record(101, [{ wallet: W3, firstDay: 95 }]);

      await expect(repo.findWalletsOnDay(100)).resolves.toEqual(
        new Set([W1, W3])
      );
      await expect(repo.findWalletsOnDay(101)).resolves.toEqual(new Set([W3]));
      await expect(repo.findWalletsOnDay(102)).resolves.toEqual(new Set());
    });

    it('records an empty roster day, and its counts', async () => {
      await repo.recordDay(100, [], { admitted: 2, rosterAccounts: 3 });

      await expect(repo.findNewestRecordedDay()).resolves.toBe(100);
      await expect(days()).resolves.toEqual([]);
      await expect(
        sqlExecutor.execute(
          `select day, admitted, roster_accounts, wallets from ${VALIDATOR_ROSTER_DAYS_TABLE}`
        )
      ).resolves.toEqual([
        { day: 100, admitted: 2, roster_accounts: 3, wallets: 0 }
      ]);
    });

    it('drops every badge when the newest roster has no wallets', async () => {
      await record(100, [
        { wallet: W1, firstDay: 90 },
        { wallet: W3, firstDay: 95 }
      ]);
      await record(101, []);

      await expect(validating()).resolves.toEqual([]);
    });

    it('drops every badge when the newest roster day is older than the cut', async () => {
      await record(100, [{ wallet: W3, firstDay: 95 }]);

      await expect(repo.findValidatingIdentities(100)).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 95 }
      ]);
      await expect(repo.findValidatingIdentities(101)).resolves.toEqual([]);
    });

    it("dates an identity by its wallets' earliest first day", async () => {
      await record(100, [
        { wallet: W1, firstDay: 95 },
        { wallet: W2, firstDay: 80 },
        { wallet: W3, firstDay: 99 }
      ]);

      await expect(validating()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 80 },
          { profile_id: 'profile-single', first_day: 99 }
        ])
      );
      await expect(validating()).resolves.toHaveLength(2);
    });

    it('keeps the first day of a wallet that left when another wallet of the identity validates', async () => {
      await record(100, [
        { wallet: W2, firstDay: 70 },
        { wallet: W3, firstDay: 99 }
      ]);
      await record(101, [
        { wallet: W1, firstDay: 101 },
        { wallet: W3, firstDay: 99 }
      ]);

      await expect(validating()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 70 }
        ])
      );
    });

    it('drops an identity whose wallets all left the roster', async () => {
      await record(100, [
        { wallet: W1, firstDay: 90 },
        { wallet: W3, firstDay: 95 }
      ]);
      await record(101, [{ wallet: W3, firstDay: 95 }]);

      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 95 }
      ]);
      // Its history stays.
      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 100 },
        { wallet: W3, first_day: 95, last_day: 101 }
      ]);
    });

    it("gives the identity's profile for a wallet the chain binds and 6529.io doesn't consolidate", async () => {
      await record(100, [{ wallet: W5, firstDay: 90 }]);
      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-chain-only', first_day: 90 }
      ]);
    });

    it("gives a badge to no one for a wallet 6529.io consolidates and the chain doesn't bind", async () => {
      await record(100, [{ wallet: W4, firstDay: 90 }]);
      await expect(validating()).resolves.toEqual([]);
    });
  }
);
