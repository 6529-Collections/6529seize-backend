import fc from 'fast-check';
import { mock } from 'ts-jest-mocker';
import { PROFILE_LATEST_LOG_TABLE, TRANSACTIONS_TABLE } from '@/constants';
import { consolidationTools } from '@/consolidation-tools';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { withAddressConsolidationKeys } from '@/tests/fixtures/address-consolidation-key.fixture';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { CommunityMembersDb } from './community-members.db';
import { UserGroupsService } from './user-groups.service';

const MEMBER_COUNT = 23;
const OUTSIDER = '0xoutsider';

function day(dayOfMonth: number): Date {
  return new Date(2026, 0, dayOfMonth, 12);
}

interface SeededMember {
  readonly consolidation_key: string;
  readonly profile_id: string;
  readonly wallets: string[];
  readonly sent: Date | null;
  readonly received: Date | null;
  readonly profileActivity: Date | null;
}

// Every member differs in which of the three sources it has and which is the
// latest. Every third member holds two wallets and only the second one moves.
const members: SeededMember[] = Array.from(
  { length: MEMBER_COUNT },
  (_, index) => {
    const id = String(index).padStart(2, '0');
    const wallets =
      index % 3 === 0
        ? [`0xwallet${id}a`, `0xwallet${id}b`]
        : [`0xwallet${id}`];
    return {
      consolidation_key: consolidationTools.buildConsolidationKey(wallets),
      profile_id: `profile-${id}`,
      wallets,
      sent: index % 2 === 0 ? day(1 + (index % 7)) : null,
      received: index % 4 === 1 ? day(1 + ((index * 3) % 11)) : null,
      profileActivity: index % 5 === 0 ? null : day(1 + ((index * 5) % 13))
    };
  }
);

function aTransaction(
  transaction: string,
  from_address: string,
  to_address: string,
  transaction_date: Date
) {
  return {
    transaction,
    created_at: transaction_date,
    transaction_date,
    block: 1,
    from_address,
    to_address,
    contract: '0xcontract',
    token_id: 1,
    token_count: 1,
    value: 0,
    primary_proceeds: 0,
    royalties: 0,
    gas_gwei: 0,
    gas_price: 0,
    gas_price_gwei: 0,
    gas: 0
  };
}

const transactions = members.flatMap((member) => {
  const wallet = member.wallets[member.wallets.length - 1];
  return [
    ...(member.sent
      ? [
          aTransaction(`sent-${wallet}`, wallet, OUTSIDER, member.sent),
          // An older transfer of the same wallet never wins.
          aTransaction(`sent-first-${wallet}`, wallet, OUTSIDER, day(1))
        ]
      : []),
    ...(member.received
      ? [aTransaction(`got-${wallet}`, OUTSIDER, wallet, member.received)]
      : [])
  ];
});

function expectedLastActivity(member: SeededMember): number | null {
  const times = [member.sent, member.received, member.profileActivity]
    .filter((date): date is Date => date !== null)
    .map((date) => date.getTime());
  return times.length ? Math.max(...times) : null;
}

function expectedFor(keys: string[]): Record<string, number> {
  return Object.fromEntries(
    members
      .filter((member) => keys.includes(member.consolidation_key))
      .map((member) => [member.consolidation_key, expectedLastActivity(member)])
      .filter((entry): entry is [string, number] => entry[1] !== null)
  );
}

const allKeys = members.map((member) => member.consolidation_key);

describeWithSeed(
  'Community members last activity',
  [
    withIdentities(
      members.map((member) =>
        anIdentity(
          {},
          {
            consolidation_key: member.consolidation_key,
            profile_id: member.profile_id,
            primary_address: member.wallets[0],
            handle: `handle-${member.profile_id}`
          }
        )
      )
    ),
    withAddressConsolidationKeys([
      ...members.flatMap((member) =>
        member.wallets.map((address) => ({
          address,
          consolidation_key: member.consolidation_key
        }))
      ),
      // The other side of every transfer is nobody's member.
      { address: OUTSIDER, consolidation_key: OUTSIDER }
    ]),
    { table: TRANSACTIONS_TABLE, rows: transactions },
    {
      table: PROFILE_LATEST_LOG_TABLE,
      rows: members
        .filter((member) => member.profileActivity)
        .map((member) => ({
          profile_id: member.profile_id,
          latest_activity: member.profileActivity
        }))
    }
  ],
  () => {
    const db = new CommunityMembersDb(
      () => sqlExecutor,
      mock<UserGroupsService>()
    );

    it('seeds members with and without each kind of activity', () => {
      const expected = expectedFor(allKeys);
      expect(Object.keys(expected).length).toBeGreaterThan(0);
      expect(Object.keys(expected).length).toBeLessThan(MEMBER_COUNT);
      expect(members.some((m) => m.sent && !m.received)).toBe(true);
      expect(members.some((m) => m.received && !m.sent)).toBe(true);
      expect(members.some((m) => m.wallets.length > 1 && m.sent)).toBe(true);
    });

    it('gives each member its latest transfer or profile activity', async () => {
      await expect(
        db.getCommunityMembersLastActivitiesByConsolidationKeys(allKeys, {})
      ).resolves.toEqual(expectedFor(allKeys));
    });

    it('answers any set of members the same, whatever their order', async () => {
      await fc.assert(
        fc.asyncProperty(fc.shuffledSubarray(allKeys), async (keys) => {
          await expect(
            db.getCommunityMembersLastActivitiesByConsolidationKeys(keys, {})
          ).resolves.toEqual(expectedFor(keys));
        }),
        { numRuns: 20 }
      );
    });

    it('leaves out keys that are no identity', async () => {
      await expect(
        db.getCommunityMembersLastActivitiesByConsolidationKeys(
          [OUTSIDER, '0xunknown'],
          {}
        )
      ).resolves.toEqual({});
    });
  }
);
