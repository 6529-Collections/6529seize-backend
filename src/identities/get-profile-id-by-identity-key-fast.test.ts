import fc from 'fast-check';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { IdentitiesDb } from '@/identities/identities.db';
import { SqlExecutor } from '@/sql-executor';

const PROFILE_ID = '0f82f1bb-6f1c-4c4b-9d3f-0b1b6b0f7a11';
const CHAIN_ID = '0x' + 'ab'.repeat(32);
const CONNECTION = { connection: 'tx' };

/**
 * An IdentitiesDb whose identity row lookups answer from `profileIds` and
 * whose resolver knows `CHAIN_ID` as `PROFILE_ID`.
 */
function repoWith(profileIds: string[]) {
  const oneOrNull = jest.fn(
    async (_sql: string, params: { profileId?: string }) =>
      params.profileId && profileIds.includes(params.profileId)
        ? { profile_id: params.profileId }
        : null
  );
  const toSiteIds = jest.fn(
    async (kind: string, ids: string[]) =>
      new Map(
        kind === 'identity'
          ? ids
              .filter((id) => id === CHAIN_ID)
              .map((id) => [id, PROFILE_ID] as const)
          : []
      )
  );
  const repo = new IdentitiesDb(
    () => ({ oneOrNull }) as unknown as SqlExecutor,
    { toSiteIds }
  );
  return { repo, oneOrNull, toSiteIds };
}

describe('getProfileIdByIdentityKeyFast with an identity chain id', () => {
  it('answers the profile id of the identity the chain id names, in any case', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }),
        async (upper) => {
          const key =
            '0x' +
            Array.from(CHAIN_ID.slice(2))
              .map((c, i) => (upper[i] ? c.toUpperCase() : c))
              .join('');
          const { repo, oneOrNull, toSiteIds } = repoWith([PROFILE_ID]);
          await expect(
            repo.getProfileIdByIdentityKeyFast(
              { identityKey: key },
              CONNECTION as never
            )
          ).resolves.toBe(PROFILE_ID);
          expect(toSiteIds).toHaveBeenLastCalledWith(
            'identity',
            [CHAIN_ID],
            CONNECTION
          );
          expect(oneOrNull).toHaveBeenCalledWith(
            expect.any(String),
            { profileId: PROFILE_ID },
            { wrappedConnection: 'tx' }
          );
        }
      ),
      { numRuns: 20 }
    );
  });

  it('answers null for a chain id no identity has', async () => {
    const { repo, oneOrNull } = repoWith([PROFILE_ID]);
    await expect(
      repo.getProfileIdByIdentityKeyFast(
        { identityKey: '0x' + 'cd'.repeat(32) },
        {}
      )
    ).resolves.toBeNull();
    expect(oneOrNull).not.toHaveBeenCalled();
  });

  it('answers null when the resolved profile has no identity row', async () => {
    const { repo } = repoWith([]);
    await expect(
      repo.getProfileIdByIdentityKeyFast({ identityKey: CHAIN_ID }, {})
    ).resolves.toBeNull();
  });

  it('asks the shared resolver when it is given none, when the lookup runs', async () => {
    const oneOrNull = jest.fn(async () => ({ profile_id: PROFILE_ID }));
    const repo = new IdentitiesDb(
      () => ({ oneOrNull }) as unknown as SqlExecutor
    );
    const toSiteIds = jest
      .spyOn(chainIdResolver, 'toSiteIds')
      .mockResolvedValue(new Map([[CHAIN_ID, PROFILE_ID]]));
    try {
      await expect(
        repo.getProfileIdByIdentityKeyFast({ identityKey: CHAIN_ID }, {})
      ).resolves.toBe(PROFILE_ID);
      expect(toSiteIds).toHaveBeenCalledWith('identity', [CHAIN_ID], {});
    } finally {
      toSiteIds.mockRestore();
    }
  });

  it('does not ask the resolver about a wallet', async () => {
    const { repo, toSiteIds } = repoWith([]);
    await repo.getProfileIdByIdentityKeyFast(
      { identityKey: '0x' + '0a'.repeat(20) },
      {}
    );
    expect(toSiteIds).not.toHaveBeenCalled();
  });
});
