import fc from 'fast-check';
import {
  candidateAtKey,
  MAX_ROSTER_CANDIDATES,
  parseCandidate,
  parseRoster,
  parseRosterScan,
  RosterGateway,
  rosterKey,
  ValidatorRosterReader
} from './validator-roster.reader';

const ACCOUNT = `0x${'0'.repeat(24)}${'ab'.repeat(20)}`;

describe('state keys', () => {
  it('appends the index or day as a big-endian u32', () => {
    expect(candidateAtKey(0)).toBe('0x0c1500000000');
    expect(candidateAtKey(370)).toBe('0x0c1500000172');
    expect(rosterKey(20798)).toBe('0x0c170000513e');
  });

  it('refuses what is not a u32', () => {
    expect(() => candidateAtKey(-1)).toThrow('u32');
    expect(() => rosterKey(2 ** 32)).toThrow('u32');
    expect(() => rosterKey(1.5)).toThrow('u32');
  });

  it('keeps every u32 apart', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff_ffff }), (n) => {
        const key = rosterKey(n);
        expect(key).toMatch(/^0x0c17[0-9a-f]{8}$/);
        expect(Number.parseInt(key.slice(6), 16)).toBe(n);
      })
    );
  });
});

describe('parsing', () => {
  it('reads a CandidateAt entry as the gateway decodes it', () => {
    expect(
      parseCandidate(0, {
        account: ACCOUNT.toUpperCase().replace('0X', '0x'),
        authorizedMs: '1794571200000',
        excludedUntilDay: 0,
        flags: 1,
        keys: 1,
        lastVoteMs: '1796985690000',
        weight: '18446744073709551615'
      })
    ).toEqual({
      account: ACCOUNT,
      authorizedMs: 1794571200000,
      excludedUntilDay: 0,
      flags: 1,
      keys: 1,
      lastVoteMs: 1796985690000,
      weight: BigInt('18446744073709551615')
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a missing field', { account: undefined }, 'no field account'],
    ['a short account', { account: '0x12' }, 'account is not a 32-byte word'],
    ['a negative number', { keys: -1 }, 'keys is not a whole number'],
    ['a fraction', { keys: 1.5 }, 'keys is not a whole number'],
    ['a hex string time', { authorizedMs: '0x10' }, 'authorizedMs is not'],
    ['an unsafe time', { lastVoteMs: '9007199254740993' }, 'lastVoteMs is not'],
    ['a negative weight', { weight: -1 }, 'weight is not a whole number']
  ])('refuses %s', (_, change, message) => {
    const fields = Object.fromEntries(
      Object.entries({
        account: ACCOUNT,
        authorizedMs: '1',
        excludedUntilDay: 0,
        flags: 1,
        keys: 1,
        lastVoteMs: '1',
        weight: '1',
        ...change
      }).filter(([, value]) => value !== undefined)
    );
    expect(() => parseCandidate(7, fields)).toThrow(
      `CandidateAt[7]: ${message}`
    );
  });

  it('reads RosterScan and Roster', () => {
    expect(
      parseRosterScan({
        candidates: 371,
        finishedDay: 20798,
        next: 0,
        oldestRoster: 20792,
        scanDay: 0
      })
    ).toEqual({ candidates: 371, finishedDay: 20798, scanDay: 0 });
    expect(parseRoster(20798, { accounts: 362, keys: 392 })).toEqual({
      accounts: 362
    });
    expect(() => parseRoster(20798, { keys: 392 })).toThrow(
      'Roster[20798]: no field accounts'
    );
  });
});

describe('ValidatorRosterReader', () => {
  function gatewayOf(state: Map<string, Record<string, unknown> | null>) {
    let inFlight = 0;
    const gateway = {
      maxInFlight: 0,
      getHead: jest.fn(),
      getState: jest.fn(async (key: string) => {
        inFlight++;
        gateway.maxInFlight = Math.max(gateway.maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        return { key, valueFields: state.get(key) ?? null };
      })
    };
    return gateway;
  }

  const pin = { height: 42, network: '0xabc' };

  it('reads every candidate in order, a few at a time, at the pin', async () => {
    const state = new Map<string, Record<string, unknown> | null>();
    for (let i = 0; i < 20; i++) {
      state.set(candidateAtKey(i), {
        account: `0x${i.toString(16).padStart(64, '0')}`,
        authorizedMs: '1',
        excludedUntilDay: 0,
        flags: 1,
        keys: 1,
        lastVoteMs: '1',
        weight: '1'
      });
    }
    const gateway = gatewayOf(state);
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway,
      4
    );

    const candidates = await reader.readCandidates(20, pin);

    expect(candidates.map((it) => BigInt(it.account))).toEqual(
      Array.from({ length: 20 }, (_, i) => BigInt(i))
    );
    expect(gateway.maxInFlight).toBe(4);
    expect(gateway.getState).toHaveBeenCalledTimes(20);
    for (const call of gateway.getState.mock.calls as unknown[][]) {
      expect(call[1]).toEqual({ height: 42, network: '0xabc' });
    }
  });

  it('reads no candidate of an empty list', async () => {
    const gateway = gatewayOf(new Map());
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway
    );
    await expect(reader.readCandidates(0, pin)).resolves.toEqual([]);
    expect(gateway.getState).not.toHaveBeenCalled();
  });

  it('refuses a candidate count far above any real list, before any read', async () => {
    const gateway = gatewayOf(new Map());
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway
    );
    await expect(
      reader.readCandidates(MAX_ROSTER_CANDIDATES + 1, pin)
    ).rejects.toThrow(RangeError);
    expect(gateway.getState).not.toHaveBeenCalled();
  });

  it('reads an absent RosterScan as all zero and an absent Roster as none', async () => {
    const reader = new ValidatorRosterReader(
      gatewayOf(new Map()) as unknown as RosterGateway
    );
    await expect(reader.readScan(pin)).resolves.toEqual({
      candidates: 0,
      finishedDay: 0,
      scanDay: 0
    });
    await expect(reader.readRoster(5, pin)).resolves.toBeNull();
  });

  it('pins at the head finalized height, read afresh', async () => {
    const gateway = {
      getHead: jest
        .fn()
        .mockResolvedValue({ finalizedHeight: 77, network: '0xn' }),
      getState: jest.fn()
    };
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway
    );
    await expect(reader.pin()).resolves.toEqual({ height: 77, network: '0xn' });
    expect(gateway.getHead).toHaveBeenCalledWith(true);
  });
});
