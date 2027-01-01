import fc from 'fast-check';
import { ChainIdOutputContext } from '@/chain-ids/chain-id-output';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { IdentityChainIds, identityChainIdOf } from './identity-chain-ids';

const CHAIN_ID = `0x${'1f'.repeat(32)}`;

function finderWith(result: Map<string, string> = new Map()) {
  const toChainIds = jest.fn().mockResolvedValue(result);
  return { finder: new IdentityChainIds({ toChainIds }), toChainIds };
}

describe('IdentityChainIds', () => {
  it('makes no query for an empty batch', async () => {
    const { finder, toChainIds } = finderWith();

    await expect(finder.findByProfileIds([], {})).resolves.toEqual(new Map());
    await expect(
      finder.findByProfileIds([null, undefined, ''], {})
    ).resolves.toEqual(new Map());
    expect(toChainIds).not.toHaveBeenCalled();
  });

  it('asks for each identity once, in one query, with the request context', async () => {
    const found = new Map([['profile-1', CHAIN_ID]]);
    const { finder, toChainIds } = finderWith(found);
    const ctx = { timer: undefined };

    await expect(
      finder.findByProfileIds(
        ['profile-1', null, 'profile-2', 'profile-1', undefined],
        ctx
      )
    ).resolves.toBe(found);
    expect(toChainIds).toHaveBeenCalledTimes(1);
    expect(toChainIds).toHaveBeenCalledWith(
      'identity',
      ['profile-1', 'profile-2'],
      ctx
    );
  });

  it('gives no chain ids when the shared resolver fails', async () => {
    const toChainIds = jest
      .spyOn(chainIdResolver, 'toChainIds')
      .mockRejectedValue(new Error('resolver down'));
    try {
      await expect(
        new IdentityChainIds().findByProfileIds(['profile-1'], {})
      ).resolves.toEqual(new Map());
    } finally {
      toChainIds.mockRestore();
    }
  });

  it('still throws when the shared resolver fails under a strict context', async () => {
    const failure = new Error('resolver down');
    const toChainIds = jest
      .spyOn(chainIdResolver, 'toChainIds')
      .mockRejectedValue(failure);
    const strict: ChainIdOutputContext = { strictChainIdOutputs: true };
    try {
      await expect(
        new IdentityChainIds().findByProfileIds(['profile-1'], strict)
      ).rejects.toBe(failure);
      expect(toChainIds).toHaveBeenCalledWith(
        'identity',
        ['profile-1'],
        strict
      );
    } finally {
      toChainIds.mockRestore();
    }
  });

  it('uses the shared resolver, read when used, when none is given', async () => {
    const found = new Map([['profile-1', CHAIN_ID]]);
    const toChainIds = jest
      .spyOn(chainIdResolver, 'toChainIds')
      .mockResolvedValue(found);
    try {
      await expect(
        new IdentityChainIds().findByProfileIds(['profile-1'], {})
      ).resolves.toBe(found);
      expect(toChainIds).toHaveBeenCalledWith('identity', ['profile-1'], {});
    } finally {
      toChainIds.mockRestore();
    }
  });

  it('asks once for any batch, with every distinct id', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(fc.string({ minLength: 1, maxLength: 8 }))),
        async (ids) => {
          const { finder, toChainIds } = finderWith();
          await finder.findByProfileIds(ids, {});
          const distinct = new Set(ids.filter((id): id is string => !!id));
          if (!distinct.size) {
            expect(toChainIds).not.toHaveBeenCalled();
            return;
          }
          expect(toChainIds).toHaveBeenCalledTimes(1);
          const asked: string[] = toChainIds.mock.calls[0][1];
          expect(asked).toHaveLength(distinct.size);
          expect(new Set(asked)).toEqual(distinct);
        }
      )
    );
  });
});

describe('identityChainIdOf', () => {
  const chainIds = new Map([['profile-1', CHAIN_ID]]);

  it('gives the chain id of an identity on the chain', () => {
    expect(identityChainIdOf(chainIds, 'profile-1')).toBe(CHAIN_ID);
  });

  it('gives null for an identity not on the chain, or no identity', () => {
    expect(identityChainIdOf(chainIds, 'profile-2')).toBeNull();
    expect(identityChainIdOf(chainIds, null)).toBeNull();
    expect(identityChainIdOf(chainIds, undefined)).toBeNull();
  });
});
