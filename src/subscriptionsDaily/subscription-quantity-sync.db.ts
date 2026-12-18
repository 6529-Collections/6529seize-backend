import {
  MEMES_CONTRACT,
  SUBSCRIPTIONS_MODE_TABLE,
  SUBSCRIPTIONS_NFTS_TABLE
} from '@/constants';
import { getSubscriptionCutoffMemeId } from '@/api/subscriptions/subscription-cutoff';
import { DbQueryOptions } from '@/db-query.options';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { fetchSubscriptionEligibilityForecasts } from './subscription-eligibility.db';
import {
  getSubscriptionCardCounts,
  MINIMUM_SUBSCRIPTION_ELIGIBILITY
} from './subscription-eligibility';
import { invalidateUpcomingSubscriptionCaches } from './subscription-cache';

const BATCH_SIZE = 500;

interface AutomaticSubscriptionQuantity {
  id: number;
  token_id: number;
  consolidation_key: string;
  subscribed_count: number;
  subscribe_all_editions: boolean;
}

/** Reconcile a committed reset in bounded transactions, evicting each committed page. */
export async function synchronizeAutomaticSubscriptionQuantitiesAfterReset(
  ctx?: RequestContext
): Promise<void> {
  if (ctx?.connection)
    throw new Error('Reset reconciliation must run after commit');
  const timerName = 'synchronizeAutomaticSubscriptionQuantitiesAfterReset';
  ctx?.timer?.start(timerName);
  try {
    let afterId = 0;
    for (;;) {
      const page = await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const options = { wrappedConnection: connection };
          // A reset can span midnight UTC. Each page must skip any cards
          // that closed since the previous transaction committed.
          const subscriptions = await fetchAutomaticQuantityPage(
            undefined,
            afterId,
            await getSubscriptionCutoffMemeId(options),
            options
          );
          const changedKeys = await synchronizeBatch(subscriptions, options);
          return { subscriptions, changedKeys };
        }
      );
      await invalidateUpcomingSubscriptionCaches(page.changedKeys);
      if (page.subscriptions.length < BATCH_SIZE) return;
      afterId = page.subscriptions.at(-1)!.id;
    }
  } finally {
    ctx?.timer?.stop(timerName);
  }
}

/** Run in the writer's transaction, after eligibility or mode has been saved. */
export async function synchronizeAutomaticSubscriptionQuantities(
  consolidationKeys: readonly string[] | undefined,
  ctx: RequestContext,
  modeChangeCutoff?: number
): Promise<string[]> {
  if (!ctx.connection) {
    throw new Error(
      'Subscription quantity synchronization requires a transaction'
    );
  }
  const keys = consolidationKeys && Array.from(new Set(consolidationKeys));
  if (keys?.length === 0) {
    return [];
  }
  const timerName = 'synchronizeAutomaticSubscriptionQuantities';
  ctx.timer?.start(timerName);
  try {
    const options = { wrappedConnection: ctx.connection };
    // A mint-day row stays visible after it closes. Never apply the
    // following card's eligibility to that row.
    const cutoff =
      modeChangeCutoff ?? (await getSubscriptionCutoffMemeId(options));
    const changedKeys = new Set<string>();
    const batches = keys ?? [undefined];
    for (let start = 0; start < batches.length; start += BATCH_SIZE) {
      const chunk = keys ? keys.slice(start, start + BATCH_SIZE) : undefined;
      let afterId = 0;
      for (;;) {
        const subscriptions = await fetchAutomaticQuantityPage(
          chunk,
          afterId,
          cutoff,
          options
        );
        for (const key of await synchronizeBatch(subscriptions, options)) {
          changedKeys.add(key);
        }
        if (subscriptions.length < BATCH_SIZE) break;
        afterId = subscriptions.at(-1)!.id;
      }
    }
    return Array.from(changedKeys);
  } finally {
    ctx.timer?.stop(timerName);
  }
}

async function fetchAutomaticQuantityPage(
  chunk: string[] | undefined,
  afterId: number,
  cutoff: number,
  options: DbQueryOptions
): Promise<AutomaticSubscriptionQuantity[]> {
  return sqlExecutor.execute<AutomaticSubscriptionQuantity>(
    `SELECT subscription.id, subscription.token_id, subscription.consolidation_key, subscription.subscribed_count, mode.subscribe_all_editions
         FROM ${SUBSCRIPTIONS_NFTS_TABLE} subscription
         JOIN ${SUBSCRIPTIONS_MODE_TABLE} mode USING (consolidation_key)
         WHERE subscription.contract = :contract AND subscription.token_id > :cutoff
           AND subscription.subscribed = true AND subscription.automatic_subscription = true
           AND mode.automatic = true
           AND (mode.subscribe_all_editions = true OR subscription.subscribed_count <> 1)
           AND subscription.id > :afterId
           ${chunk ? 'AND subscription.consolidation_key IN (:chunk)' : ''}
         ORDER BY subscription.id LIMIT ${BATCH_SIZE}`,
    { contract: MEMES_CONTRACT, cutoff, chunk, afterId },
    options
  );
}

async function synchronizeBatch(
  subscriptions: AutomaticSubscriptionQuantity[],
  options: DbQueryOptions
): Promise<string[]> {
  const forecasts = await fetchSubscriptionEligibilityForecasts(
    subscriptions
      .filter((row) => row.subscribe_all_editions)
      .map((row) => row.consolidation_key),
    options
  );
  const singleIds: number[] = [];
  const idsByCount = new Map<number, number[]>();
  const changedKeys = new Set<string>();
  for (const subscription of subscriptions) {
    if (!subscription.subscribe_all_editions) {
      singleIds.push(subscription.id);
      changedKeys.add(subscription.consolidation_key);
      continue;
    }
    const forecast = forecasts.get(
      subscription.consolidation_key.toLowerCase()
    );
    const count = forecast
      ? getSubscriptionCardCounts(subscription.token_id, forecast).defaultCount
      : MINIMUM_SUBSCRIPTION_ELIGIBILITY;
    if (subscription.subscribed_count === count) continue;
    const ids = idsByCount.get(count) ?? [];
    ids.push(subscription.id);
    idsByCount.set(count, ids);
    changedKeys.add(subscription.consolidation_key);
  }
  if (singleIds.length)
    await updateAutomaticQuantities(1, singleIds, false, options);
  for (const [count, ids] of Array.from(idsByCount)) {
    await updateAutomaticQuantities(count, ids, true, options);
  }
  return Array.from(changedKeys);
}

async function updateAutomaticQuantities(
  count: number,
  ids: number[],
  allEditions: boolean,
  options: DbQueryOptions
): Promise<void> {
  // Recheck intent at WRITE time: a manual update committed after the
  // SELECT must win. Keep timestamps used for subscription priority.
  await sqlExecutor.execute(
    `UPDATE ${SUBSCRIPTIONS_NFTS_TABLE} subscription
     JOIN ${SUBSCRIPTIONS_MODE_TABLE} mode USING (consolidation_key)
     SET subscription.subscribed_count = :count,
         subscription.updated_at = subscription.updated_at
     WHERE subscription.id IN (:ids)
       AND subscription.subscribed = true AND subscription.automatic_subscription = true
       AND mode.automatic = true AND mode.subscribe_all_editions = :allEditions
       AND subscription.subscribed_count <> :count`,
    { count, ids, allEditions },
    options
  );
}
