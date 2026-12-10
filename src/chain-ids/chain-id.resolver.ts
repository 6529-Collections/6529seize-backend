import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import { RequestContext } from '@/request.context';

/** The 6529 chain objects that have both a chain id and a 6529.io id. */
export type ChainKind = 'wave' | 'group' | 'entry' | 'competition' | 'identity';

export const CHAIN_KINDS: readonly ChainKind[] = [
  'wave',
  'group',
  'entry',
  'competition',
  'identity'
];

/**
 * Translates between an object's chain id (`0x` + 64 hex digits) and its
 * 6529.io id. Each call is one query; ids it doesn't know are left out of
 * the returned map.
 */
export class ChainIdResolver extends LazyDbAccessCompatibleService {
  /** Chain id -> 6529.io id, for the chain ids the tables know. */
  async toSiteIds(
    _kind: ChainKind,
    _chainIds: string[],
    _ctx: RequestContext
  ): Promise<Map<string, string>> {
    throw new Error('not implemented');
  }

  /** 6529.io id -> chain id, for the objects on the chain. */
  async toChainIds(
    _kind: ChainKind,
    _siteIds: string[],
    _ctx: RequestContext
  ): Promise<Map<string, string>> {
    throw new Error('not implemented');
  }

  /**
   * Chain entry id -> `competition_entries.id` of that entry in the given
   * competition (v3 `entry_id`).
   */
  async competitionEntryIds(
    _competitionId: string,
    _chainEntryIds: string[],
    _ctx: RequestContext
  ): Promise<Map<string, string>> {
    throw new Error('not implemented');
  }
}

export const chainIdResolver = new ChainIdResolver(dbSupplier);
