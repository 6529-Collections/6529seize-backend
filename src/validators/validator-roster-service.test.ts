import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import { Logger } from '@/logging';
import type { ChainHead } from '@/chain-gateway/chain-gateway.types';
import {
  candidateAtKey,
  keyAuthAtKey,
  keyAuthKey,
  RosterGateway,
  rosterKey,
  validatorAuthKey,
  ValidatorRosterReader
} from './validator-roster.reader';
import {
  DAY_MS,
  ROSTER_RULE_VALUES,
  rosterFixAt,
  utcDayOf
} from './validator-roster.rule';
import {
  isReportedCountMismatch,
  MAX_REPORTED_COUNT_EXCESS,
  RosterCountMismatch,
  ValidatorRosterService
} from './validator-roster.service';
import type { RosterAccount } from './validator-accounts.db';

const NETWORK = '0x' + 'f'.repeat(64);
const DAY = 20798;
const LEASE_AT = rosterFixAt(DAY).leaseAtMs;
/** The day a candidate's one key was named, unless a test gives its keys. */
const NAMED_DAY = 20405;
const NAMED = 1;
const DROPPED = 2;

function wallet(n: number): string {
  return `0x${n.toString(16).padStart(40, '0')}`;
}

function account(n: number): string {
  return `0x${'0'.repeat(24)}${wallet(n).slice(2)}`;
}

/** An identity's own account: its principal id, not a wallet's. */
const OWN_ACCOUNT = `0x${'7'.repeat(64)}`;

type Fields = Record<string, unknown>;

function candidate(n: number, props: Fields = {}): Fields {
  return {
    account: account(n),
    authorizedMs: String(LEASE_AT - 3 * DAY_MS + n),
    excludedUntilDay: 0,
    flags: 1,
    keys: 1,
    lastVoteMs: String(LEASE_AT - 60_000),
    weight: String(1000 + n),
    ...props
  };
}

/**
 * A gateway whose state is the same at every height, unless a read is told
 * to fail. It records every read's height and network.
 */
class FakeGateway implements RosterGateway {
  heights: number[] = [];
  height = 100;
  readonly reads: { key: string; height?: number; network?: string }[] = [];
  failWith: ((key: string, height: number) => Error | null) | null = null;

  constructor(readonly state: Map<string, Fields>) {}

  async getHead(): Promise<ChainHead> {
    this.heights.push(this.height);
    return {
      headHeight: this.height + 5,
      finalizedHeight: this.height,
      finalizedTime: null,
      pinnable: null,
      network: NETWORK
    } as unknown as ChainHead;
  }

  async getState<T>(
    key: string,
    opts?: { height?: number; network?: string }
  ): Promise<T | null> {
    this.reads.push({ key, height: opts?.height, network: opts?.network });
    const failure = this.failWith?.(key, opts?.height ?? -1);
    if (failure) {
      throw failure;
    }
    return {
      key,
      valueFields: this.state.get(key) ?? null
    } as unknown as T;
  }
}

function heightGone(key: string): ChainGatewayError {
  return new ChainGatewayError(
    `/v1/state/${key}: height gone`,
    409,
    'height_gone',
    `/v1/state/${key}`
  );
}

/**
 * The chain's state: RosterScan, the candidates and the rosters, and each
 * candidate's ValidatorAuth, KeyAuthAt list and KeyAuth records, from
 * `keys` by account ([status, changedDay] in list order), else one key
 * named on NAMED_DAY.
 */
function stateOf({
  finishedDay,
  scanDay = 0,
  candidates,
  rosters,
  keys = {}
}: {
  finishedDay: number;
  scanDay?: number;
  candidates: Fields[];
  rosters: Record<number, number>;
  keys?: Record<string, [number, number][]>;
}): Map<string, Fields> {
  const state = new Map<string, Fields>();
  state.set('0x0c16', {
    candidates: candidates.length,
    finishedDay,
    next: 0,
    oldestRoster: finishedDay - 6,
    scanDay
  });
  candidates.forEach((it, i) => {
    state.set(candidateAtKey(i), it);
    const account = it.account as string;
    const listed = keys[account] ?? [[NAMED, NAMED_DAY]];
    state.set(validatorAuthKey(account), {
      keys: listed.filter(([status]) => status === NAMED).length,
      listed: listed.length
    });
    listed.forEach(([status, changedDay], j) => {
      const keyId = `0x${(i * 256 + j + 1).toString(16).padStart(64, '0')}`;
      state.set(keyAuthAtKey(account, j), { keyId });
      state.set(keyAuthKey(keyId), {
        account,
        changedDay,
        index: j,
        share: 10000,
        status
      });
    });
  });
  for (const [day, accounts] of Object.entries(rosters)) {
    state.set(rosterKey(Number(day)), { accounts, keys: accounts });
  }
  return state;
}

function setUp(
  state: Map<string, Fields>,
  newestRecorded: number | null,
  accountsOnNewestRecorded: string[] = [],
  walletAccountsOnDayBefore: string[] | null = null
) {
  const gateway = new FakeGateway(state);
  const db = {
    findNewestRecordedDay: jest.fn().mockResolvedValue(newestRecorded),
    findAccountsOnDay: jest
      .fn()
      .mockResolvedValue(new Set(accountsOnNewestRecorded)),
    findWalletAccountsOnDay: jest
      .fn()
      .mockResolvedValue(
        walletAccountsOnDayBefore === null
          ? null
          : new Set(walletAccountsOnDayBefore)
      ),
    recordDay: jest.fn().mockResolvedValue(undefined)
  };
  const mismatches: RosterCountMismatch[] = [];
  const service = new ValidatorRosterService(
    new ValidatorRosterReader(gateway, 3),
    db,
    (it) => mismatches.push(it)
  );
  return { gateway, db, mismatches, service };
}

function recordedAccounts(db: { recordDay: jest.Mock }): RosterAccount[] {
  return db.recordDay.mock.calls[0][1];
}

describe('ValidatorRosterService', () => {
  it('records the roster fixed for the next day, read before its weight scan', async () => {
    const lapsed = candidate(3, {
      authorizedMs: '0',
      lastVoteMs: String(LEASE_AT - 7 * DAY_MS)
    });
    const { db, mismatches, service, gateway } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), candidate(2), lapsed],
        rosters: { [DAY - 1]: 3, [DAY]: 2 },
        keys: {
          [account(2)]: [
            [NAMED, 20600],
            [DROPPED, 20100],
            [NAMED, 20500]
          ]
        }
      }),
      DAY - 1
    );

    await expect(service.run()).resolves.toEqual({
      kind: 'recorded',
      day: DAY,
      admitted: 2,
      rosterAccounts: 2,
      accounts: 2
    });

    expect(mismatches).toEqual([]);
    expect(db.recordDay).toHaveBeenCalledTimes(1);
    expect(db.recordDay.mock.calls[0][0]).toBe(DAY);
    expect(recordedAccounts(db)).toEqual([
      { account: account(1), wallet: wallet(1), firstDay: NAMED_DAY },
      { account: account(2), wallet: wallet(2), firstDay: 20500 }
    ]);
    // The lapsed candidate's keys are not read.
    expect(gateway.reads.map((it) => it.key)).not.toContain(
      validatorAuthKey(account(3))
    );
    // Every read at the one pinned height, of the one chain.
    expect(new Set(gateway.reads.map((it) => it.height))).toEqual(
      new Set([100])
    );
    expect(new Set(gateway.reads.map((it) => it.network))).toEqual(
      new Set([NETWORK])
    );
  });

  it('leaves off a candidate authorized after the fix', async () => {
    const late = candidate(2, {
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: String(LEASE_AT + 120_000)
    });
    const { db, mismatches, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), late],
        rosters: { [DAY]: 1 }
      }),
      DAY - 1
    );

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      admitted: 1,
      accounts: 1
    });
    expect(mismatches).toEqual([]);
    expect(recordedAccounts(db)).toEqual([
      expect.objectContaining({ account: account(1) })
    ]);
  });

  it('keeps a renewal: authorized after the fix, its account on the day recorded before', async () => {
    const renewed = candidate(2, {
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: String(LEASE_AT + 120_000)
    });
    const joiner = candidate(3, {
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: '0'
    });
    const { db, mismatches, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), renewed, joiner],
        rosters: { [DAY]: 3 }
      }),
      DAY - 1,
      [account(1), account(2)]
    );

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      admitted: 2,
      accounts: 2
    });
    expect(db.findAccountsOnDay).toHaveBeenCalledWith(DAY - 1);
    expect(db.findWalletAccountsOnDay).not.toHaveBeenCalled();
    expect(mismatches).toEqual([
      {
        day: DAY,
        height: 100,
        admitted: 2,
        rosterAccounts: 3,
        candidates: 3,
        renewals: 1
      }
    ]);
    expect(recordedAccounts(db).map((it) => it.account)).toEqual([
      account(1),
      account(2)
    ]);
  });

  it("keeps a renewal of an identity's own account", async () => {
    const renewed = candidate(2, {
      account: OWN_ACCOUNT,
      flags: 0,
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: String(LEASE_AT + 120_000)
    });
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), renewed],
        rosters: { [DAY]: 2 }
      }),
      DAY - 1,
      [account(1), OWN_ACCOUNT]
    );

    await expect(service.run()).resolves.toMatchObject({
      admitted: 2,
      accounts: 2
    });
    expect(recordedAccounts(db).map((it) => it.account)).toEqual([
      account(1),
      OWN_ACCOUNT
    ]);
  });

  it('keeps no late candidate when the day before was not recorded', async () => {
    const late = candidate(2, { authorizedMs: String(LEASE_AT + 60_000) });
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), late],
        rosters: { [DAY]: 2 }
      }),
      DAY - 3,
      [account(1), account(2)]
    );

    await expect(service.run()).resolves.toMatchObject({ admitted: 1 });
    expect(db.findAccountsOnDay).not.toHaveBeenCalled();
    expect(db.findWalletAccountsOnDay).toHaveBeenCalledWith(DAY - 1);
    expect(recordedAccounts(db).map((it) => it.account)).toEqual([account(1)]);
  });

  it('keeps no late candidate before the first recorded day', async () => {
    const late = candidate(2, { authorizedMs: String(LEASE_AT + 60_000) });
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), late],
        rosters: { [DAY]: 1 }
      }),
      null
    );

    await expect(service.run()).resolves.toMatchObject({ admitted: 1 });
    expect(db.findAccountsOnDay).not.toHaveBeenCalled();
    expect(db.findWalletAccountsOnDay).toHaveBeenCalledWith(DAY - 1);
  });

  it('keeps the renewals of the wallets recorded the day before the account tables, on the first run after the switch', async () => {
    const renewed = candidate(2, {
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: String(LEASE_AT + 120_000)
    });
    const joiner = candidate(3, {
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: '0'
    });
    const ownRenewed = candidate(4, {
      account: OWN_ACCOUNT,
      flags: 0,
      authorizedMs: String(LEASE_AT + 60_000),
      lastVoteMs: String(LEASE_AT + 120_000)
    });
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), renewed, joiner, ownRenewed],
        rosters: { [DAY]: 3 }
      }),
      null,
      [],
      [account(1), account(2)]
    );

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      admitted: 2,
      accounts: 2
    });
    expect(db.findWalletAccountsOnDay).toHaveBeenCalledWith(DAY - 1);
    expect(db.findAccountsOnDay).not.toHaveBeenCalled();
    // The wallet tables never held an identity's own account.
    expect(recordedAccounts(db).map((it) => it.account)).toEqual([
      account(1),
      account(2)
    ]);
  });

  it('reads no earlier day when no candidate is late', async () => {
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1)],
        rosters: { [DAY]: 1 }
      }),
      DAY - 1
    );

    await service.run();
    expect(db.findAccountsOnDay).not.toHaveBeenCalled();
    expect(db.findWalletAccountsOnDay).not.toHaveBeenCalled();
  });

  it('dates a renewed wallet by the day its key was named, not by its renewal', async () => {
    const renewedMs = LEASE_AT - 60_000;
    expect(utcDayOf(renewedMs)).toBe(20797);
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1, { authorizedMs: String(renewedMs) })],
        rosters: { [DAY]: 1 },
        keys: { [account(1)]: [[NAMED, 20405]] }
      }),
      DAY - 1
    );

    await service.run();

    expect(recordedAccounts(db)).toEqual([
      { account: account(1), wallet: wallet(1), firstDay: 20405 }
    ]);
  });

  it('dates a wallet the chain gives no authorization time by the day its key was named', async () => {
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1, { authorizedMs: '0' })],
        rosters: { [DAY]: 1 }
      }),
      DAY - 1
    );

    await service.run();

    expect(recordedAccounts(db)).toEqual([
      { account: account(1), wallet: wallet(1), firstDay: NAMED_DAY }
    ]);
  });

  it('records nothing when an admitted account names no key, making up no date', async () => {
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), candidate(2)],
        rosters: { [DAY]: 2 },
        keys: { [account(2)]: [[DROPPED, 20300]] }
      }),
      DAY - 1
    );

    await expect(service.run()).rejects.toThrow(
      `Admitted account ${account(2)} has no NAMED key at height 100: roster day ${DAY} not recorded`
    );
    expect(db.recordDay).not.toHaveBeenCalled();
  });

  it('records a day with no accounts, with its counts', async () => {
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1, { weight: '0' })],
        rosters: { [DAY]: 0 }
      }),
      DAY - 1
    );

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      day: DAY,
      accounts: 0
    });
    expect(db.recordDay).toHaveBeenCalledWith(DAY, [], {
      admitted: 0,
      rosterAccounts: 0
    });
  });

  it('logs the recorded day with how long the run took', async () => {
    const { gateway, db } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1, { weight: '0' })],
        rosters: { [DAY]: 0 }
      }),
      DAY - 1
    );
    const clock = [1_000, 4_250];
    const service = new ValidatorRosterService(
      new ValidatorRosterReader(gateway, 3),
      db,
      () => undefined,
      ROSTER_RULE_VALUES,
      3,
      () => clock.shift() ?? 0
    );
    const info = jest.spyOn(Logger.get('ValidatorRosterService'), 'info');

    try {
      await service.run();

      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(/^\[RECORDED DAY 20798\] .* \[TOOK 3250 MS\]$/)
      );
    } finally {
      info.mockRestore();
    }
  });

  it('records the scanned day itself when the next day is not fixed yet', async () => {
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY,
        candidates: [candidate(1)],
        rosters: { [DAY]: 1 }
      }),
      DAY - 1
    );

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      day: DAY
    });
    expect(db.recordDay.mock.calls[0][0]).toBe(DAY);
  });

  it('takes the newest fixed day while weight scans stall', async () => {
    const { db, service } = setUp(
      stateOf({
        finishedDay: DAY - 3,
        candidates: [candidate(1)],
        rosters: { [DAY - 3]: 1, [DAY - 2]: 1, [DAY - 1]: 1, [DAY]: 1 }
      }),
      null
    );

    await expect(service.run()).resolves.toMatchObject({ day: DAY });
    expect(db.recordDay.mock.calls[0][0]).toBe(DAY);
  });

  it('stops while a weight scan runs, after one read', async () => {
    const { db, service, gateway } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        scanDay: DAY,
        candidates: [candidate(1)],
        rosters: { [DAY]: 1 }
      }),
      null
    );

    await expect(service.run()).resolves.toEqual({
      kind: 'scan_in_progress',
      scanDay: DAY
    });
    expect(gateway.reads.map((it) => it.key)).toEqual(['0x0c16']);
    expect(db.findNewestRecordedDay).not.toHaveBeenCalled();
    expect(db.recordDay).not.toHaveBeenCalled();
  });

  it.each([DAY, DAY + 1])(
    'stops when day %s is already recorded, reading no candidates',
    async (recorded) => {
      const { db, service, gateway } = setUp(
        stateOf({
          finishedDay: DAY - 1,
          candidates: [candidate(1)],
          rosters: { [DAY - 1]: 1, [DAY]: 1 }
        }),
        recorded
      );

      await expect(service.run()).resolves.toEqual({
        kind: 'already_recorded',
        day: DAY
      });
      expect(gateway.reads.some((it) => it.key.startsWith('0x0c15'))).toBe(
        false
      );
      expect(db.recordDay).not.toHaveBeenCalled();
    }
  );

  it('records a count below the chain roster and reports it', async () => {
    const { db, mismatches, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), candidate(2)],
        rosters: { [DAY]: 3 }
      }),
      null
    );

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      admitted: 2,
      rosterAccounts: 3,
      accounts: 2
    });
    expect(mismatches).toEqual([
      {
        day: DAY,
        height: 100,
        admitted: 2,
        rosterAccounts: 3,
        candidates: 2,
        renewals: 0
      }
    ]);
    expect(recordedAccounts(db)).toHaveLength(2);
  });

  it('records a count a little above the chain roster without reporting it', async () => {
    const { db, mismatches, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), candidate(2), candidate(3)],
        rosters: { [DAY]: 2 }
      }),
      null
    );

    await expect(service.run()).resolves.toMatchObject({
      admitted: 3,
      rosterAccounts: 2
    });
    expect(mismatches).toEqual([]);
    expect(recordedAccounts(db)).toHaveLength(3);
  });

  it('reports a count below the chain or more than the allowed excess above it', () => {
    expect(MAX_REPORTED_COUNT_EXCESS).toBe(5);
    expect(isReportedCountMismatch(361, 362)).toBe(true);
    expect(isReportedCountMismatch(362, 362)).toBe(false);
    expect(isReportedCountMismatch(367, 362)).toBe(false);
    expect(isReportedCountMismatch(368, 362)).toBe(true);
  });

  it("records an identity's own account, with no wallet and its named day", async () => {
    const { db, gateway, mismatches, service } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [
          candidate(1),
          candidate(2, { account: OWN_ACCOUNT, flags: 0 })
        ],
        rosters: { [DAY]: 2 },
        keys: { [OWN_ACCOUNT]: [[NAMED, 20410]] }
      }),
      null
    );

    await expect(service.run()).resolves.toMatchObject({
      admitted: 2,
      accounts: 2
    });
    expect(mismatches).toEqual([]);
    expect(recordedAccounts(db)).toEqual([
      { account: account(1), wallet: wallet(1), firstDay: NAMED_DAY },
      { account: OWN_ACCOUNT, wallet: null, firstDay: 20410 }
    ]);
    expect(gateway.reads.map((it) => it.key)).toContain(
      validatorAuthKey(OWN_ACCOUNT)
    );
  });

  it('pins again and starts over when the height is gone mid-run', async () => {
    const { db, service, gateway } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1), candidate(2), candidate(3), candidate(4)],
        rosters: { [DAY]: 4 }
      }),
      null
    );
    gateway.failWith = (key, height) => {
      if (height === 100 && key === candidateAtKey(2)) {
        gateway.height = 101;
        return heightGone(key);
      }
      return null;
    };

    await expect(service.run()).resolves.toMatchObject({
      kind: 'recorded',
      accounts: 4
    });
    expect(gateway.heights).toEqual([100, 101]);
    expect(db.recordDay).toHaveBeenCalledTimes(1);
    const secondRun = gateway.reads.slice(
      gateway.reads.findIndex((it) => it.height === 101)
    );
    expect(secondRun.every((it) => it.height === 101)).toBe(true);
    expect(secondRun.map((it) => it.key)).toContain('0x0c16');
  });

  it('gives up after three heights gone', async () => {
    const { db, service, gateway } = setUp(
      stateOf({
        finishedDay: DAY - 1,
        candidates: [candidate(1)],
        rosters: { [DAY]: 1 }
      }),
      null
    );
    gateway.failWith = (key) => {
      gateway.height++;
      return heightGone(key);
    };

    await expect(service.run()).rejects.toMatchObject({
      code: 'height_gone'
    });
    expect(gateway.heights).toHaveLength(3);
    expect(db.recordDay).not.toHaveBeenCalled();
  });

  it('does not retry other gateway errors', async () => {
    const { service, gateway } = setUp(
      stateOf({ finishedDay: DAY - 1, candidates: [], rosters: {} }),
      null
    );
    gateway.failWith = (key) =>
      new ChainGatewayError('bad', 502, 'bad_answer', key);

    await expect(service.run()).rejects.toMatchObject({ code: 'bad_answer' });
    expect(gateway.heights).toHaveLength(1);
  });

  it('records nothing before the chain has fixed a roster', async () => {
    const { db, service } = setUp(
      stateOf({ finishedDay: 0, candidates: [candidate(1)], rosters: {} }),
      null
    );

    await expect(service.run()).resolves.toEqual({ kind: 'no_roster' });
    expect(db.recordDay).not.toHaveBeenCalled();
  });

  it('fails when a listed candidate is missing at the pinned height', async () => {
    const state = stateOf({
      finishedDay: DAY - 1,
      candidates: [candidate(1), candidate(2)],
      rosters: { [DAY]: 2 }
    });
    state.delete(candidateAtKey(1));
    const { db, service } = setUp(state, null);

    await expect(service.run()).rejects.toThrow('CandidateAt[1] is absent');
    expect(db.recordDay).not.toHaveBeenCalled();
  });
});
