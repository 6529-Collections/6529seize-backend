import {
  chainIdResolver,
  ChainIdResolver
} from '@/chain-ids/chain-id.resolver';
import { RequestContext } from '@/request.context';

/** Profile id -> chain id, for the profiles whose identity is on the chain. */
export type IdentityChainIdsById = ReadonlyMap<string, string>;

const NO_CHAIN_IDS: IdentityChainIdsById = new Map();

/**
 * Looks up the chain ids of a batch of identities by their profile ids: one
 * query per call, none for an empty batch. Call it once per response, never
 * once per object.
 */
export class IdentityChainIds {
  constructor(
    private readonly resolver?: Pick<ChainIdResolver, 'toChainIds'>
  ) {}

  /**
   * The resolver given, else the shared one, read when it is used: an
   * import cycle could leave the shared one undefined while this is built.
   */
  private get chainIdLookup(): Pick<ChainIdResolver, 'toChainIds'> {
    return this.resolver ?? chainIdResolver;
  }

  async findByProfileIds(
    profileIds: Iterable<string | null | undefined>,
    ctx: RequestContext
  ): Promise<IdentityChainIdsById> {
    const ids = Array.from(
      new Set(Array.from(profileIds).filter((id): id is string => !!id))
    );
    if (!ids.length) {
      return NO_CHAIN_IDS;
    }
    return this.chainIdLookup.toChainIds('identity', ids, ctx);
  }
}

/** The chain id of a profile, or null while its identity is not on the chain. */
export function identityChainIdOf(
  chainIds: IdentityChainIdsById,
  profileId: string | null | undefined
): string | null {
  return profileId ? (chainIds.get(profileId) ?? null) : null;
}

export const identityChainIds = new IdentityChainIds();
