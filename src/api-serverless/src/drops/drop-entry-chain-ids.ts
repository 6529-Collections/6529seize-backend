import { chainIdOutputs } from '@/chain-ids/chain-id-output';
import { ChainIdResolver } from '@/chain-ids/chain-id.resolver';
import { collections } from '@/collections';
import { DropType } from '@/entities/IDrop';
import { RequestContext } from '@/request.context';

export type EntryChainIdLookup = Pick<ChainIdResolver, 'toChainIds'>;

/** A competition entry is any drop that is not a chat drop. */
export function isEntryDropType(dropType: DropType): boolean {
  return dropType !== DropType.CHAT;
}

/**
 * Drop id -> the chain id of that drop's competition entry, in one query.
 * Chat drops are never entries, so they are left out of the lookup and a
 * response of only chat drops makes no query. By default a failed lookup
 * gives an empty map (`chain_id: null`), unless the context is strict
 * (see `chainIdOutputs`).
 */
export async function findEntryChainIds(
  drops: readonly { readonly id: string; readonly drop_type: DropType }[],
  ctx: RequestContext,
  lookup: EntryChainIdLookup = chainIdOutputs
): Promise<Map<string, string>> {
  const ids = collections.distinct(
    drops.filter((drop) => isEntryDropType(drop.drop_type)).map((d) => d.id)
  );
  if (!ids.length) {
    return new Map();
  }
  return lookup.toChainIds('entry', ids, ctx);
}

/** Drop id -> its entry's chain id, for drops of any type, in one query. */
export async function findChainIdsOfEntryDropIds(
  dropIds: readonly string[],
  ctx: RequestContext,
  lookup: EntryChainIdLookup = chainIdOutputs
): Promise<Map<string, string>> {
  const ids = collections.distinct([...dropIds]);
  if (!ids.length) {
    return new Map();
  }
  return lookup.toChainIds('entry', ids, ctx);
}
