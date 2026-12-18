import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import type { ChainFeedBlock } from '@/chain-gateway/chain-gateway.types';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import {
  identityChainMirrorDb as db,
  RatingEventRow
} from './identity-chain-mirror.db';
import {
  ledgerKeyOf,
  proxyGrantOf,
  ratingChangesOf,
  ratingEventOrigin,
  RATING_EVENT_FAMILIES,
  RATING_FAMILY,
  RATING_TOTAL_FAMILY,
  totalKeyOf,
  writerText
} from './rating-events';
import { isHelpBotCreditCategory } from './help-bot-credit-category';

export type CompletedRatingEvent = RatingEventRow & {
  readonly blockRoot: string;
  readonly txId: string | null;
  readonly proxy_grant: string | null;
};

export function isRatingInteger(value: unknown): boolean {
  return (
    (typeof value === 'number' ||
      (typeof value === 'string' && /^-?\d+$/.test(value))) &&
    Number.isSafeInteger(Number(value))
  );
}

/** Only complete, well-formed end-of-block state. A tombstone alone means deletion. */
export async function completedRatingBlocks(network: string, from: number) {
  const page = await identityReadsGatewayClient.getCompletedChanges(from, {
    network,
    families: RATING_EVENT_FAMILIES
  });
  if (!page.head) return null;
  const blocks = [...page.blocks, ...page.head];
  for (const block of blocks) {
    const keys = new Set<string>();
    for (const record of block.records) {
      if (keys.has(record.key)) return null;
      keys.add(record.key);
      if (record.value === null) continue;
      const family = record.family.toLowerCase();
      if (
        family === RATING_FAMILY &&
        !isRatingInteger(record.valueFields?.value)
      )
        return null;
      if (
        family === RATING_TOTAL_FAMILY &&
        !isRatingInteger(record.valueFields?.sum)
      )
        return null;
    }
  }
  return blocks;
}

export async function mappedChanges(blocks: ChainFeedBlock[]) {
  const { changes, categoryNames, totals, unreadable } =
    ratingChangesOf(blocks);
  if (unreadable.length) return null;
  const unknown = new Set(
    changes.flatMap((c) =>
      c.categoryId && !categoryNames.has(c.categoryId) ? [c.categoryId] : []
    )
  );
  const [mapped, stored] = await Promise.all([
    db.profileIdsOfPrincipals(changes.flatMap((c) => [c.rater, c.target])),
    db.ratingCategoryNamesOf(Array.from(unknown))
  ]);
  stored.forEach((name, id) => categoryNames.set(id, name));
  return { changes, mapped, categoryNames, totals };
}

const publicNetwork = Symbol('public network ratings');
type Scope = string | typeof publicNetwork;

async function projectEvents(
  profileId: Scope,
  blocks: ChainFeedBlock[]
): Promise<CompletedRatingEvent[] | null> {
  const result = await mappedChanges(blocks);
  if (!result) return null;
  const { changes, mapped, categoryNames, totals } = result;
  const [ledger, initialTotals] = await Promise.all([
    db.ratingLedgerOf(changes),
    db.ratingLedgerTotalsOf(changes)
  ]);
  const values = new Map<string, number>();
  const running = new Map<string, number>();
  const roots = new Map(blocks.map((b) => [b.height, b.root]));
  const rows: CompletedRatingEvent[] = [];
  for (const change of changes) {
    const key = ledgerKeyOf(change);
    const totalKey = totalKeyOf(change);
    const row = ledger.get(key);
    const initial = initialTotals.get(totalKey);
    const before = values.get(key) ?? row?.value ?? 0;
    const after = change.value;
    if (row?.stale || after === null || !Number.isSafeInteger(before))
      return null;
    values.set(key, after);
    const blockTotal = totals.get(change.height)?.get(totalKey);
    if (blockTotal === undefined && !running.has(totalKey) && initial?.stale)
      return null;
    const sum =
      blockTotal ??
      (running.get(totalKey) ?? initial?.total ?? 0) + after - before;
    if (!Number.isSafeInteger(sum)) return null;
    running.set(totalKey, sum);
    const rater = mapped.get(change.rater);
    const target = mapped.get(change.target);
    if (
      before === after ||
      (profileId !== publicNetwork &&
        rater !== profileId &&
        target !== profileId)
    )
      continue;
    const name = change.categoryId ? categoryNames.get(change.categoryId) : '';
    if (name === undefined || !rater || !target) return null;
    if (change.matter === 'REP' && isHelpBotCreditCategory(name)) continue;
    rows.push({
      height: change.height,
      block_time_ms: change.blockTimeMs,
      blockRoot: roots.get(change.height)!,
      txId: change.writer?.kind === 'tx' ? change.writer.txId : null,
      proxy_grant: proxyGrantOf(change),
      rater_principal: change.rater,
      rater_profile_id: rater,
      target_principal: change.target,
      target_profile_id: target,
      matter: change.matter,
      matter_category: name,
      old_rating: before,
      new_rating: after,
      total_after: sum,
      origin: ratingEventOrigin(change.writer, change.byImport),
      by_import: change.byImport === true,
      writer: writerText(change.writer)
    });
  }
  return rows;
}

/** Request-local history. Never persist events or use them for notification delivery. */
export function completedRatings(profileId: string) {
  return readRatings(profileId);
}

/** The public activity feed explicitly opts in. Missing identity mappings still invalidate the projection. */
export function completedNetworkRatings() {
  return readRatings(publicNetwork);
}

async function readRatings(profileId: Scope) {
  if (!isIdentityOnChain()) return null;
  const state = await db.getState();
  if (!state?.chain_id || state.events_next_height === null) return null;
  const from = state.events_next_height;
  const network = state.chain_id;
  const base = {
    status: 'finalized' as const,
    from,
    network,
    events: [] as CompletedRatingEvent[]
  };
  if (state.events_rebuild_height !== null) return base;
  try {
    const blocks = await completedRatingBlocks(network, from);
    if (!blocks) return base;
    const events = await projectEvents(profileId, blocks);
    if (!events) return base;
    const end = await db.getState();
    if (
      end?.chain_id !== network ||
      end.events_rebuild_height !== null ||
      end.events_next_height !== from
    )
      return base;
    return { status: 'completed' as const, from, network, events };
  } catch {
    return base;
  }
}
