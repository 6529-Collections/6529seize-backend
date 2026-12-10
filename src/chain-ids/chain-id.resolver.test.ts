import fc from 'fast-check';
import { SqlExecutor } from '@/sql-executor';
import {
  CHAIN_KINDS,
  ChainIdResolver,
  ChainIdResolverDeps,
  distinctChainIds
} from './chain-id.resolver';

const hex64 = fc
  .array(fc.constantFrom(...'0123456789abcdefABCDEF'.split('')), {
    minLength: 64,
    maxLength: 64
  })
  .map((digits) => `0x${digits.join('')}`);

describe('distinctChainIds', () => {
  it('keeps each chain id once, in lowercase, and drops anything else', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(hex64, fc.string(), fc.integer(), fc.constant(null))),
        (values) => {
          const ids = distinctChainIds(values);
          expect(new Set(ids).size).toBe(ids.length);
          for (const id of ids) expect(id).toMatch(/^0x[0-9a-f]{64}$/);
          const expected = new Set(
            values
              .filter(
                (v): v is string =>
                  typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v)
              )
              .map((v) => v.toLowerCase())
          );
          expect(new Set(ids)).toEqual(expected);
        }
      )
    );
  });
});

describe('ChainIdResolver', () => {
  const deps: ChainIdResolverDeps = {
    wavesNetwork: () => null,
    identityNetwork: () => null,
    gateway: () => ({
      getIdentityByPrincipal: jest.fn(),
      lastSeenNetwork: () => null
    })
  };

  function aResolver(execute: jest.Mock) {
    const db = { execute } as unknown as SqlExecutor;
    return new ChainIdResolver(() => db, deps);
  }

  it('asks nothing for a list without a chain id', async () => {
    const execute = jest.fn();
    const resolver = aResolver(execute);
    for (const kind of CHAIN_KINDS) {
      expect(await resolver.toSiteIds(kind, ['abc', '0x12'], {})).toEqual(
        new Map()
      );
      expect(await resolver.toChainIds(kind, [], {})).toEqual(new Map());
      expect(await resolver.toChainIds(kind, ['', '  ', '\t'], {})).toEqual(
        new Map()
      );
    }
    expect(
      await resolver.competitionEntryIds('competition', ['nope'], {})
    ).toEqual(new Map());
    expect(execute).not.toHaveBeenCalled();
  });

  it('gives native ids back without a query', async () => {
    const execute = jest.fn();
    const native = `0x${'ab'.repeat(32)}`;
    const resolver = aResolver(execute);
    for (const kind of ['wave', 'entry', 'group'] as const) {
      expect(
        await resolver.toChainIds(kind, [native.toUpperCase()], {})
      ).toEqual(new Map([[native.toUpperCase(), native]]));
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('reads a chain table that does not exist yet as no rows', async () => {
    const execute = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' })
      );
    const resolver = aResolver(execute);
    expect(
      await resolver.toSiteIds('wave', [`0x${'cd'.repeat(32)}`], {})
    ).toEqual(new Map());
  });

  it('passes other errors on', async () => {
    const execute = jest.fn().mockRejectedValue(new Error('boom'));
    const resolver = aResolver(execute);
    await expect(
      resolver.toSiteIds('identity', [`0x${'cd'.repeat(32)}`], {})
    ).rejects.toThrow('boom');
  });

  it('asks the chain about a bounded number of unwritten principals, a few at a time', async () => {
    const principals = Array.from(
      { length: 30 },
      (_, i) => `0x${i.toString(16).padStart(64, '0')}`
    );
    const execute = jest.fn().mockResolvedValue(
      principals.map((principal_id, i) => ({
        principal_id,
        profile_id: `profile-${i}`,
        written: 0
      }))
    );
    let inFlight = 0;
    let mostInFlight = 0;
    const getIdentityByPrincipal = jest.fn(async () => {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return null;
    });
    const resolver = new ChainIdResolver(
      () => ({ execute }) as unknown as SqlExecutor,
      {
        ...deps,
        gateway: () => ({ getIdentityByPrincipal, lastSeenNetwork: () => null })
      }
    );
    const out = await resolver.toSiteIds('identity', principals, {});
    expect(getIdentityByPrincipal).toHaveBeenCalledTimes(25);
    expect(mostInFlight).toBeLessThanOrEqual(5);
    // The 25 asked are closed on the chain; the 5 not asked keep their profile.
    expect(Array.from(out.keys())).toEqual(principals.slice(25));
  });

  it('reads the gateway a bounded number of times per call, merge hops included', async () => {
    const principals = Array.from(
      { length: 25 },
      (_, i) => `0x${i.toString(16).padStart(64, '0')}`
    );
    const execute = jest.fn().mockResolvedValue(
      principals.map((principal_id, i) => ({
        principal_id,
        profile_id: `profile-${i}`,
        written: 0
      }))
    );
    let next = 1000;
    // Every identity was merged into a new one: each principal could take
    // every merge hop.
    const getIdentityByPrincipal = jest.fn(async () => ({
      mergedInto: `0x${(next++).toString(16).padStart(64, '0')}`,
      status: 'active',
      wallets: []
    }));
    const resolver = new ChainIdResolver(
      () => ({ execute }) as unknown as SqlExecutor,
      {
        ...deps,
        gateway: () =>
          ({ getIdentityByPrincipal, lastSeenNetwork: () => null }) as never
      }
    );
    const out = await resolver.toSiteIds('identity', principals, {});
    expect(getIdentityByPrincipal).toHaveBeenCalledTimes(50);
    // Those cut short keep their mapped profile.
    expect(out.size).toBeGreaterThan(0);
  });

  it('uses the context connection and times each call', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const connection = { connection: {} } as never;
    const timer = { start: jest.fn(), stop: jest.fn() };
    const resolver = aResolver(execute);
    await resolver.toSiteIds('group', [`0x${'cd'.repeat(32)}`], {
      connection,
      timer: timer as never
    });
    expect(execute.mock.calls[0][2]).toEqual({ wrappedConnection: connection });
    expect(timer.start).toHaveBeenCalledWith(
      'ChainIdResolver->toSiteIds(group)'
    );
    expect(timer.stop).toHaveBeenCalledWith(
      'ChainIdResolver->toSiteIds(group)'
    );
  });
});
