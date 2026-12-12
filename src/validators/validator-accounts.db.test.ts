import 'reflect-metadata';
import {
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  IDENTITY_CHAIN_WALLETS_TABLE,
  VALIDATOR_ACCOUNT_DAYS_TABLE,
  VALIDATOR_ACCOUNTS_TABLE,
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
import { RosterAccount, ValidatorAccountsDb } from './validator-accounts.db';

const W1 = '0x1000000000000000000000000000000000000001';
const W2 = '0x2000000000000000000000000000000000000002';
const W3 = '0x3000000000000000000000000000000000000003';
/** Consolidated on 6529.io, bound to no identity on the chain. */
const W4 = '0x4000000000000000000000000000000000000004';
/** Bound to an identity on the chain, consolidated on 6529.io with no one. */
const W5 = '0x5000000000000000000000000000000000000005';

/** A wallet's address account: 12 zero bytes, then the address. */
const addressAccount = (wallet: string) =>
  `0x${'00'.repeat(12)}${wallet.slice(2)}`;

const P_CONSOLIDATED = `0x${'a1'.repeat(32)}`;
const P_SINGLE = `0x${'a3'.repeat(32)}`;
const P_CHAIN_ONLY = `0x${'a5'.repeat(32)}`;
/** Validates from its own account and has no wallet bound. */
const P_OWN_ACCOUNT = `0x${'a7'.repeat(32)}`;
/** No principal the mirror knows. */
const P_UNKNOWN = `0x${'a9'.repeat(32)}`;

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

/** A wallet's address account on a roster day. */
const atWallet = (wallet: string, firstDay: number): RosterAccount => ({
  account: addressAccount(wallet),
  wallet,
  firstDay
});

/** An identity's own account on a roster day. */
const ownAccount = (principalId: string, firstDay: number): RosterAccount => ({
  account: principalId,
  wallet: null,
  firstDay
});

describeWithSeed(
  'ValidatorAccountsDb',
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
        principal(P_CHAIN_ONLY, 'profile-chain-only'),
        principal(P_OWN_ACCOUNT, 'profile-own-account'),
        // A principal id that is also W4's address account word.
        principal(addressAccount(W4), 'profile-address-word')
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
    const repo = new ValidatorAccountsDb(() => sqlExecutor);

    /** Records a day whose counts match its accounts. */
    async function record(day: number, rosterAccounts: RosterAccount[]) {
      await repo.recordDay(day, rosterAccounts, {
        admitted: rosterAccounts.length,
        rosterAccounts: rosterAccounts.length
      });
    }

    /** Validating identities, with no freshness cut. */
    async function validating() {
      return repo.findValidatingIdentities(0);
    }

    async function accounts() {
      return sqlExecutor.execute<{
        account: string;
        wallet: string | null;
        first_day: number;
        last_day: number;
      }>(
        `select account, wallet, first_day, last_day from ${VALIDATOR_ACCOUNTS_TABLE} order by account`
      );
    }

    async function days() {
      return sqlExecutor.execute<{ account: string; day: number }>(
        `select account, day from ${VALIDATOR_ACCOUNT_DAYS_TABLE} order by day, account`
      );
    }

    async function rosterDays() {
      return sqlExecutor.execute(
        `select day, admitted, roster_accounts, wallets from ${VALIDATOR_ROSTER_DAYS_TABLE} order by day`
      );
    }

    it('has no recorded day before the first run', async () => {
      await expect(repo.findNewestRecordedDay()).resolves.toBeNull();
      await expect(validating()).resolves.toEqual([]);
    });

    it('records a day: its rows, new accounts and their last day', async () => {
      await record(100, [atWallet(W1, 90), ownAccount(P_OWN_ACCOUNT, 95)]);

      await expect(days()).resolves.toEqual([
        { account: addressAccount(W1), day: 100 },
        { account: P_OWN_ACCOUNT, day: 100 }
      ]);
      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 90,
          last_day: 100
        },
        { account: P_OWN_ACCOUNT, wallet: null, first_day: 95, last_day: 100 }
      ]);
      await expect(repo.findNewestRecordedDay()).resolves.toBe(100);
    });

    it('never moves a first day later when a later day gives a later date', async () => {
      await record(100, [atWallet(W1, 90)]);
      await record(101, [atWallet(W1, 101)]);

      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 90,
          last_day: 101
        }
      ]);
    });

    it('moves a first day earlier when a later day gives an earlier date', async () => {
      await record(100, [atWallet(W1, 99), atWallet(W3, 95)]);
      await record(101, [atWallet(W1, 40), atWallet(W3, 95)]);

      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 40,
          last_day: 101
        },
        {
          account: addressAccount(W3),
          wallet: W3,
          first_day: 95,
          last_day: 101
        }
      ]);
    });

    it('changes nothing when the same day is recorded again', async () => {
      await record(100, [atWallet(W1, 90)]);
      await record(100, [atWallet(W1, 99)]);

      await expect(days()).resolves.toEqual([
        { account: addressAccount(W1), day: 100 }
      ]);
      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 90,
          last_day: 100
        }
      ]);
    });

    it('never moves a last day back', async () => {
      await record(101, [atWallet(W1, 90)]);
      await record(100, [atWallet(W1, 90)]);

      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 90,
          last_day: 101
        }
      ]);
    });

    it("finds a day's accounts", async () => {
      await record(100, [atWallet(W1, 90), ownAccount(P_OWN_ACCOUNT, 95)]);
      await record(101, [ownAccount(P_OWN_ACCOUNT, 95)]);

      await expect(repo.findAccountsOnDay(100)).resolves.toEqual(
        new Set([addressAccount(W1), P_OWN_ACCOUNT])
      );
      await expect(repo.findAccountsOnDay(101)).resolves.toEqual(
        new Set([P_OWN_ACCOUNT])
      );
      await expect(repo.findAccountsOnDay(102)).resolves.toEqual(new Set());
    });

    it('keys the day rows by day first, for the reads of one day', async () => {
      await expect(
        sqlExecutor.execute<{ column_name: string }>(
          `select column_name as column_name from information_schema.statistics
           where table_schema = database() and table_name = :table
             and index_name = 'PRIMARY'
           order by seq_in_index`,
          { table: VALIDATOR_ACCOUNT_DAYS_TABLE }
        )
      ).resolves.toEqual([{ column_name: 'day' }, { column_name: 'account' }]);
    });

    it('records an empty roster day, and its counts', async () => {
      await repo.recordDay(100, [], { admitted: 2, rosterAccounts: 3 });

      await expect(repo.findNewestRecordedDay()).resolves.toBe(100);
      await expect(days()).resolves.toEqual([]);
      await expect(rosterDays()).resolves.toEqual([
        { day: 100, admitted: 2, roster_accounts: 3, wallets: 0 }
      ]);
    });

    it('does not count a day recorded before the account tables, and records it again', async () => {
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_ROSTER_DAYS_TABLE} (day, admitted, roster_accounts, wallets)
         values (99, 3, 3, 2), (100, 3, 3, 2)`
      );

      await expect(repo.findNewestRecordedDay()).resolves.toBeNull();

      await record(100, [atWallet(W3, 95)]);

      await expect(repo.findNewestRecordedDay()).resolves.toBe(100);
      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 95 }
      ]);
      // The day keeps the counts it was first recorded with.
      await expect(rosterDays()).resolves.toEqual([
        { day: 99, admitted: 3, roster_accounts: 3, wallets: 2 },
        { day: 100, admitted: 3, roster_accounts: 3, wallets: 2 }
      ]);
    });

    it('gives the address accounts of the wallets recorded on a day before the account tables', async () => {
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_ROSTER_DAYS_TABLE} (day, admitted, roster_accounts, wallets)
         values (99, 2, 2, 2), (100, 0, 0, 0)`
      );
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_WALLET_DAYS_TABLE} (wallet, day)
         values (:w1, 98), (:w1, 99), (:w3, 99)`,
        { w1: W1, w3: W3 }
      );
      await record(101, [atWallet(W2, 90)]);

      await expect(repo.findWalletAccountsOnDay(99)).resolves.toEqual(
        new Set([addressAccount(W1), addressAccount(W3)])
      );
      // A day not recorded, recorded with no wallets, or recorded in the
      // account tables.
      await expect(repo.findWalletAccountsOnDay(98)).resolves.toBeNull();
      await expect(repo.findWalletAccountsOnDay(100)).resolves.toBeNull();
      await expect(repo.findWalletAccountsOnDay(101)).resolves.toBeNull();
      await expect(repo.findWalletAccountsOnDay(102)).resolves.toBeNull();
    });

    it('keeps the old first day of a wallet whose keys were all replaced before the switch', async () => {
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_WALLETS_TABLE} (wallet, first_day, last_day)
         values (:w3, 80, 99), (:w1, 97, 99)`,
        { w1: W1, w3: W3 }
      );

      await record(100, [atWallet(W3, 95), atWallet(W1, 90)]);

      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 90,
          last_day: 100
        },
        {
          account: addressAccount(W3),
          wallet: W3,
          first_day: 80,
          last_day: 100
        }
      ]);
      await expect(validating()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 90 },
          { profile_id: 'profile-single', first_day: 80 }
        ])
      );
      await expect(validating()).resolves.toHaveLength(2);
    });

    it("keeps the first day of an identity's wallet that left the roster before the switch", async () => {
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_WALLETS_TABLE} (wallet, first_day, last_day)
         values (:w2, 70, 98), (:w1, 97, 99)`,
        { w1: W1, w2: W2 }
      );

      await record(100, [atWallet(W1, 95)]);

      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-consolidated', first_day: 70 }
      ]);
    });

    it('copies each old wallet with its own days, so one that left before the switch validates no one', async () => {
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_WALLETS_TABLE} (wallet, first_day, last_day)
         values (:w3, 60, 90), (:w1, 97, 99)`,
        { w1: W1, w3: W3 }
      );

      await record(100, [atWallet(W1, 95)]);

      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 95,
          last_day: 100
        },
        {
          account: addressAccount(W3),
          wallet: W3,
          first_day: 60,
          last_day: 90
        }
      ]);
      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-consolidated', first_day: 95 }
      ]);
    });

    it('copies no wallet row whose account is already recorded', async () => {
      await record(100, [atWallet(W3, 95)]);
      await sqlExecutor.execute(
        `insert into ${VALIDATOR_WALLETS_TABLE} (wallet, first_day, last_day)
         values (:w3, 80, 99)`,
        { w3: W3 }
      );

      await record(101, [atWallet(W3, 95)]);

      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W3),
          wallet: W3,
          first_day: 95,
          last_day: 101
        }
      ]);
    });

    it('drops every badge when the newest roster has no accounts', async () => {
      await record(100, [atWallet(W1, 90), atWallet(W3, 95)]);
      await record(101, []);

      await expect(validating()).resolves.toEqual([]);
    });

    it('drops every badge when the newest roster day is older than the cut', async () => {
      await record(100, [atWallet(W3, 95)]);

      await expect(repo.findValidatingIdentities(100)).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 95 }
      ]);
      await expect(repo.findValidatingIdentities(101)).resolves.toEqual([]);
    });

    it("dates an identity by its wallets' earliest first day", async () => {
      await record(100, [atWallet(W1, 95), atWallet(W2, 80), atWallet(W3, 99)]);

      await expect(validating()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 80 },
          { profile_id: 'profile-single', first_day: 99 }
        ])
      );
      await expect(validating()).resolves.toHaveLength(2);
    });

    it('keeps the first day of a wallet that left when another wallet of the identity validates', async () => {
      await record(100, [atWallet(W2, 70), atWallet(W3, 99)]);
      await record(101, [atWallet(W1, 101), atWallet(W3, 99)]);

      await expect(validating()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 70 }
        ])
      );
    });

    it('drops an identity whose accounts all left the roster', async () => {
      await record(100, [atWallet(W1, 90), atWallet(W3, 95)]);
      await record(101, [atWallet(W3, 95)]);

      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 95 }
      ]);
      // Its history stays.
      await expect(accounts()).resolves.toEqual([
        {
          account: addressAccount(W1),
          wallet: W1,
          first_day: 90,
          last_day: 100
        },
        {
          account: addressAccount(W3),
          wallet: W3,
          first_day: 95,
          last_day: 101
        }
      ]);
    });

    it("gives the identity's profile for a wallet the chain binds and 6529.io doesn't consolidate", async () => {
      await record(100, [atWallet(W5, 90)]);
      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-chain-only', first_day: 90 }
      ]);
    });

    it("gives a badge to no one for a wallet 6529.io consolidates and the chain doesn't bind", async () => {
      // W4's account word is also a principal id: an address account is
      // mapped through its wallet's binding only.
      await record(100, [atWallet(W4, 90)]);
      await expect(validating()).resolves.toEqual([]);
    });

    it('gives the profile of a principal whose own account is on the newest day, with no wallet row', async () => {
      await record(100, [ownAccount(P_OWN_ACCOUNT, 88)]);
      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-own-account', first_day: 88 }
      ]);
    });

    it('dates an identity by the earliest first day among its own account and its wallets', async () => {
      await record(100, [atWallet(W3, 99), ownAccount(P_SINGLE, 60)]);
      await expect(validating()).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 60 }
      ]);
    });

    it('gives a badge to no one for an own account the mirror has no principal for', async () => {
      await record(100, [ownAccount(P_UNKNOWN, 88)]);
      await expect(validating()).resolves.toEqual([]);
    });
  }
);
