import 'reflect-metadata';
import {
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
import { ValidatorWalletsDb } from './validator-wallets.db';

const W1 = '0x1000000000000000000000000000000000000001';
const W2 = '0x2000000000000000000000000000000000000002';
const W3 = '0x3000000000000000000000000000000000000003';
const W4 = '0x4000000000000000000000000000000000000004';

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

describeWithSeed(
  'ValidatorWalletsDb',
  [
    withIdentities([consolidated, single]),
    withAddressConsolidationKeys([
      ...consolidatedKeys,
      ...anAddressConsolidationKeys([W3])
    ])
  ],
  () => {
    const repo = new ValidatorWalletsDb(() => sqlExecutor);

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
      await expect(repo.findValidatingIdentities()).resolves.toEqual([]);
    });

    it('records a day: its rows, new wallets and their last day', async () => {
      await repo.recordDay(100, [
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

    it('never moves a first day, even when a later run sees another authorization', async () => {
      await repo.recordDay(100, [{ wallet: W1, firstDay: 90 }]);
      await repo.recordDay(101, [{ wallet: W1, firstDay: 101 }]);

      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 101 }
      ]);
    });

    it('changes nothing when the same day is recorded again', async () => {
      await repo.recordDay(100, [{ wallet: W1, firstDay: 90 }]);
      await repo.recordDay(100, [{ wallet: W1, firstDay: 99 }]);

      await expect(days()).resolves.toEqual([{ wallet: W1, day: 100 }]);
      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 100 }
      ]);
    });

    it('never moves a last day back', async () => {
      await repo.recordDay(101, [{ wallet: W1, firstDay: 90 }]);
      await repo.recordDay(100, [{ wallet: W1, firstDay: 90 }]);

      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 101 }
      ]);
    });

    it('records nothing for an empty roster', async () => {
      await repo.recordDay(100, []);
      await expect(repo.findNewestRecordedDay()).resolves.toBeNull();
    });

    it("dates an identity by its wallets' earliest first day", async () => {
      await repo.recordDay(100, [
        { wallet: W1, firstDay: 95 },
        { wallet: W2, firstDay: 80 },
        { wallet: W3, firstDay: 99 }
      ]);

      await expect(repo.findValidatingIdentities()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 80 },
          { profile_id: 'profile-single', first_day: 99 }
        ])
      );
      await expect(repo.findValidatingIdentities()).resolves.toHaveLength(2);
    });

    it('keeps the first day of a wallet that left when another wallet of the identity validates', async () => {
      await repo.recordDay(100, [
        { wallet: W2, firstDay: 70 },
        { wallet: W3, firstDay: 99 }
      ]);
      await repo.recordDay(101, [
        { wallet: W1, firstDay: 101 },
        { wallet: W3, firstDay: 99 }
      ]);

      await expect(repo.findValidatingIdentities()).resolves.toEqual(
        expect.arrayContaining([
          { profile_id: 'profile-consolidated', first_day: 70 }
        ])
      );
    });

    it('drops an identity whose wallets all left the roster', async () => {
      await repo.recordDay(100, [
        { wallet: W1, firstDay: 90 },
        { wallet: W3, firstDay: 95 }
      ]);
      await repo.recordDay(101, [{ wallet: W3, firstDay: 95 }]);

      await expect(repo.findValidatingIdentities()).resolves.toEqual([
        { profile_id: 'profile-single', first_day: 95 }
      ]);
      // Its history stays.
      await expect(wallets()).resolves.toEqual([
        { wallet: W1, first_day: 90, last_day: 100 },
        { wallet: W3, first_day: 95, last_day: 101 }
      ]);
    });

    it('gives a badge to no one for a wallet outside every consolidation', async () => {
      await repo.recordDay(100, [{ wallet: W4, firstDay: 90 }]);
      await expect(repo.findValidatingIdentities()).resolves.toEqual([]);
    });
  }
);
