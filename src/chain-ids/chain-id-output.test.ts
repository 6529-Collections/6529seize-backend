import { Logger } from '@/logging';
import {
  CHAIN_ID_OUTPUT_WARNING_INTERVAL_MS,
  ChainIdOutputContext,
  ChainIdOutputs
} from '@/chain-ids/chain-id-output';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';

const CHAIN_ID = `0x${'ab'.repeat(32)}`;

function outputs(toChainIds: jest.Mock) {
  let now = 1_000_000;
  const lookup = new ChainIdOutputs({ toChainIds }, () => now);
  return {
    lookup,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

describe('ChainIdOutputs', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it("passes the resolver's answer through", async () => {
    const toChainIds = jest
      .fn()
      .mockResolvedValue(new Map([['wave-1', CHAIN_ID]]));
    const { lookup } = outputs(toChainIds);
    const ctx = {};

    await expect(lookup.toChainIds('wave', ['wave-1'], ctx)).resolves.toEqual(
      new Map([['wave-1', CHAIN_ID]])
    );
    expect(toChainIds).toHaveBeenCalledWith('wave', ['wave-1'], ctx);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads the shared resolver at lookup time when given none', async () => {
    const lookup = new ChainIdOutputs();
    const toChainIds = jest
      .spyOn(chainIdResolver, 'toChainIds')
      .mockResolvedValue(new Map([['wave-1', CHAIN_ID]]));

    await expect(lookup.toChainIds('wave', ['wave-1'], {})).resolves.toEqual(
      new Map([['wave-1', CHAIN_ID]])
    );
    expect(toChainIds).toHaveBeenCalledWith('wave', ['wave-1'], {});
  });

  it('answers a failed lookup with no chain ids and a warning', async () => {
    const toChainIds = jest.fn().mockRejectedValue(new Error('chain down'));
    const { lookup } = outputs(toChainIds);

    await expect(
      lookup.toChainIds('group', ['group-1', 'group-2'], {})
    ).resolves.toEqual(new Map());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('FOR 2 GROUP IDS');
    expect(warn.mock.calls[0][0]).toContain('chain down');
  });

  it('warns at most once per interval, counting the failures in between', async () => {
    const toChainIds = jest.fn().mockRejectedValue(new Error('chain down'));
    const { lookup, advance } = outputs(toChainIds);

    await lookup.toChainIds('wave', ['wave-1'], {});
    advance(1_000);
    await lookup.toChainIds('wave', ['wave-2'], {});
    await lookup.toChainIds('entry', ['entry-1'], {});
    expect(warn).toHaveBeenCalledTimes(1);

    advance(CHAIN_ID_OUTPUT_WARNING_INTERVAL_MS);
    await lookup.toChainIds('wave', ['wave-3'], {});
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('[3 FAILED LOOKUPS');
  });

  it('throws under a strict context, as the resolver does', async () => {
    const failure = new Error('chain down');
    const toChainIds = jest.fn().mockRejectedValue(failure);
    const { lookup } = outputs(toChainIds);
    const ctx: ChainIdOutputContext = { strictChainIdOutputs: true };

    await expect(lookup.toChainIds('wave', ['wave-1'], ctx)).rejects.toBe(
      failure
    );
    await expect(
      lookup.toChainIds('wave', ['wave-1'], { ...ctx, connection: undefined })
    ).rejects.toBe(failure);
    expect(warn).not.toHaveBeenCalled();
  });
});
