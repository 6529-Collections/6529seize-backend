jest.mock('./waves-chain-mirror.apply', () => ({
  ...jest.requireActual('./waves-chain-mirror.apply'),
  applyNativeEntryWrites: jest.fn(),
  applyEntryRemovals: jest.fn(),
  applyHistoryWrites: jest.fn(),
  applyVoteWrites: jest.fn(),
  applyResultWrites: jest.fn(),
  applyOutboxEvents: jest.fn()
}));

import { SqlExecutor } from '@/sql-executor';
import {
  aChainDecision,
  aChainDecisionState,
  aChainEntry,
  aCompetition,
  aTargetEntry,
  aTargetState,
  chainId,
  someLookups,
  uuid
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import { TargetCompetition } from './waves-chain-mirror.types';
import { applyHistoryWrites } from './waves-chain-mirror.apply';
import { MirrorMode, WavesChainMirrorDb } from './waves-chain-mirror.db';
import { planDecision } from './waves-chain-mirror.plan';

const D = chainId('d1');
const C = uuid(1);
const E1 = chainId('e1');
const V1 = chainId('b1');
const DROP1 = uuid(11);
const ROW_1 = uuid(21);

/** A competition of the wave that isn't its legacy primary (a hub's). */
const HUB = aCompetition({ id: C, legacyWaveId: null });
const PRIMARY = aCompetition({ id: C });

/** Decision D's plan: one mapped voter's vote, on this competition. */
function planOf(competition: TargetCompetition) {
  return planDecision({
    chain: aChainDecisionState(aChainDecision({ decisionId: D, legacyId: C }), {
      entries: [aChainEntry({ entryId: E1, decisionId: D, legacyId: DROP1 })]
    }),
    target: aTargetState(competition, {
      entries: [aTargetEntry({ id: ROW_1, dropId: DROP1 })]
    }),
    lookups: someLookups({
      profiles: { [V1]: 'p1' },
      voteEvents: [
        {
          height: 50,
          seq: 0,
          blockTime: 5_000,
          origin: 'OPERATION',
          entryId: E1,
          voter: V1,
          oldValue: '0',
          newValue: '10',
          entryTotalAfter: '10'
        }
      ]
    })
  });
}

describe("mirror: a vote's Activity log follows the runtime's legacy primary rule", () => {
  beforeEach(() => jest.clearAllMocks());

  it("plans the vote history of any competition, and says whether it is its wave's legacy primary", () => {
    const hub = planOf(HUB);
    expect(hub.legacyPrimary).toBe(false);
    expect(hub.writes.history).toEqual([
      expect.objectContaining({ height: 50, voterProfileId: 'p1', value: 10 })
    ]);
    const primary = planOf(PRIMARY);
    expect(primary.legacyPrimary).toBe(true);
    expect(primary.writes.history).toEqual(hub.writes.history);
  });

  it.each<{
    mode: MirrorMode;
    name: string;
    competition: TargetCompetition;
    activity: boolean;
  }>([
    {
      mode: 'live',
      name: "its wave's legacy primary",
      competition: PRIMARY,
      activity: true
    },
    {
      mode: 'live',
      name: "a hub's competition",
      competition: HUB,
      activity: false
    },
    {
      mode: 'rebuild',
      name: "its wave's legacy primary",
      competition: PRIMARY,
      activity: false
    },
    {
      mode: 'rebuild',
      name: "a hub's competition",
      competition: HUB,
      activity: false
    }
  ])(
    'a $mode mirror writes the vote history of $name, with the Activity log: $activity',
    async ({ mode, competition, activity }) => {
      const plan = planOf(competition);
      const db = new WavesChainMirrorDb(
        () => ({}) as unknown as SqlExecutor,
        mode
      );
      const connection = { connection: {} };
      await db.applyWrites(plan, connection);
      expect(applyHistoryWrites).toHaveBeenCalledTimes(1);
      const args = jest.mocked(applyHistoryWrites).mock.calls[0];
      expect(args[1]).toBe('net-1');
      expect(args[2]).toEqual({ id: C, waveId: competition.waveId });
      expect(args[3]).toBe(plan.writes.history);
      expect(args[5]).toBe(connection);
      expect(args[7]).toBe(activity);
    }
  );
});
