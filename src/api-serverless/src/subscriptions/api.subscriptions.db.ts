import {
  preparationKey,
  rankedQueue,
  usesSubscriptionQueues
} from '@/drop-forge/drop-forge.subscription-queue';
import type { PreparationResults } from '@/drop-forge/drop-forge.preparation.repository';
import { RequestContext } from '@/request.context';
import { PaginatedResponse } from '@/api/api-constants';
import { constructFilters } from '@/api/api-helpers';
import {
  ApiUpcomingMemeSubscriptionStatus,
  ApiUpcomingMemeSubscriptionStatusSourceEnum
} from '@/api/generated/models/ApiUpcomingMemeSubscriptionStatus';
import { NFTFinalSubscription } from '@/api/generated/models/NFTFinalSubscription';
import { NFTSubscription } from '@/api/generated/models/NFTSubscription';
import { PhaseAirdrop } from '@/api/generated/models/PhaseAirdrop';
import { RedeemedSubscription } from '@/api/generated/models/RedeemedSubscription';
import { RedeemedSubscriptionCounts } from '@/api/generated/models/RedeemedSubscriptionCounts';
import { SubscriptionCounts } from '@/api/generated/models/SubscriptionCounts';
import { SubscriptionDetails } from '@/api/generated/models/SubscriptionDetails';
import { SubscriptionLog } from '@/api/generated/models/SubscriptionLog';
import { SubscriptionTopUp } from '@/api/generated/models/SubscriptionTopUp';
import {
  DROP_FORGE_PREPARATIONS_TABLE,
  ADDRESS_CONSOLIDATION_KEY,
  MEMES_CONTRACT,
  MEMES_EXTENDED_DATA_TABLE,
  MEMES_MINT_PRICE,
  NFTS_TABLE,
  SUBSCRIPTIONS_BALANCES_TABLE,
  SUBSCRIPTIONS_LOGS_TABLE,
  SUBSCRIPTIONS_MODE_TABLE,
  SUBSCRIPTIONS_NFTS_FINAL_UPLOAD_TABLE,
  SUBSCRIPTIONS_NFTS_TABLE,
  SUBSCRIPTIONS_REDEEMED_TABLE,
  SUBSCRIPTIONS_TOP_UP_TABLE
} from '@/constants';
import { fetchPaginated } from '@/db-api';
import { DbPoolName } from '@/db-query.options';
import {
  NFTSubscription as StoredSubscription,
  SubscriptionBalance,
  SubscriptionMode
} from '@/entities/ISubscription';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { getMaxMemeId } from '@/nftsLoop/db.nfts';
import { sqlExecutor } from '@/sql-executor';
import {
  MINIMUM_SUBSCRIPTION_ELIGIBILITY,
  ELIGIBILITY_PENDING_MESSAGE,
  SUBSCRIPTION_ELIGIBILITY_PENDING,
  SUBSCRIPTION_OVER_ELIGIBILITY,
  subscriptionOverEligibilityMessage
} from '@/subscriptionsDaily/subscription-eligibility';
import {
  fetchSubscriptionEligibilityForecast,
  fetchSubscriptionEligibilityForecasts,
  SubscriptionEligibilityForecast,
  getRolloverCardEligibility,
  getSubscriptionCardCounts,
  SUBSCRIPTION_OPENING_CARDS
} from '@/subscriptionsDaily/subscription-eligibility.db';
import {
  assertSubscriptionOpen,
  getSubscriptionCutoffMemeId
} from '@/api/subscriptions/subscription-cutoff';
import { markSubscriptionCoverageDirty } from '@/subscription-coverage/subscription-coverage-dirty';
import { synchronizeAutomaticSubscriptionQuantities } from '@/subscriptionsDaily/subscription-quantity-sync.db';
import {
  deferralMessage,
  deferralReason,
  executorSink
} from '@/subscription-key-width/subscription-deferred-writes';
import {
  hasMinimumBalanceForAutomaticMode,
  InsufficientSubscriptionBalanceException
} from '@/api/subscriptions/insufficient-subscription-balance.exception';
import { SubscriptionKeyHeldBackException } from '@/api/subscriptions/subscription-key-held-back.exception';
import { mirrorIdentityDirectory } from '@/subscriptions-identity/identity/identity-directory';
import {
  LEGACY_SUBSCRIPTION_TABLES,
  subscriptionReadScope,
  SubscriptionTables,
  subscriptionTables
} from '@/subscriptions-identity/identity/subscription-tables';

const SUBSCRIPTIONS_START_ID = 220;

export interface RedeemedMemeSubscriptionCountsDownloadRow {
  meme_id: number;
  artist: string;
  drop_date: string | null;
  unique_profiles: number;
  subscriptions_count: number;
  proceeds: number;
}

async function getForConsolidationKey(
  consolidationKey: string,
  table: string,
  wrappedConnection?: any,
  keyColumn: SubscriptionTables['key'] = 'consolidation_key'
) {
  const result = await sqlExecutor.execute(
    `SELECT * FROM ${table} WHERE ${keyColumn} = :consolidationKey`,
    { consolidationKey },
    { wrappedConnection }
  );
  if (result.length === 1) {
    return result[0];
  }
  return null;
}

export async function fetchDetailsForConsolidationKey(
  consolidationKey: string
): Promise<SubscriptionDetails> {
  const scope = await subscriptionReadScope(consolidationKey);
  const balance: SubscriptionBalance = await getForConsolidationKey(
    scope.key,
    scope.tables.balances,
    undefined,
    scope.tables.key
  );
  const mode: SubscriptionMode = await getForConsolidationKey(
    scope.key,
    scope.tables.mode,
    undefined,
    scope.tables.key
  );

  let lastUpdate = 0;
  if (mode?.automatic && mode.updated_at) {
    lastUpdate = new Date(mode.updated_at.toString()).getTime();
  }

  const { nextEligibility, rollover } =
    await fetchSubscriptionEligibilityForecast(scope.consolidationKey);

  return {
    consolidation_key: consolidationKey,
    last_update: lastUpdate,
    balance: balance?.balance ?? 0,
    automatic: !!mode?.automatic,
    subscribe_all_editions: !!mode?.subscribe_all_editions,
    subscription_eligibility_count: nextEligibility,
    ...(rollover &&
    rollover.nextCardPosition > 0 &&
    rollover.nextCardPosition <= SUBSCRIPTION_OPENING_CARDS
      ? {
          eligibility_rollover: {
            next_card_position: rollover.nextCardPosition,
            current_season_eligibility: rollover.currentSeasonEligibility
          }
        }
      : {})
  };
}

export async function fetchLogsForConsolidationKey(
  consolidationKey: string,
  pageSize: number,
  page: number
): Promise<PaginatedResponse<SubscriptionLog>> {
  const scope = await subscriptionReadScope(consolidationKey);
  const filters = constructFilters(
    '',
    `${scope.tables.key} = :consolidationKey`
  );
  const params = { consolidationKey: scope.key };

  return fetchPaginated(
    scope.tables.logs,
    params,
    'id desc',
    pageSize,
    page,
    filters,
    ''
  );
}

export async function fetchConsolidationAddresses(
  consolidationKey: string
): Promise<string[]> {
  return (
    await sqlExecutor.execute<{ address: string }>(
      `SELECT address FROM ${ADDRESS_CONSOLIDATION_KEY} WHERE consolidation_key = :consolidationKey`,
      { consolidationKey }
    )
  ).map((address) => address.address);
}

/*
 * The four writes below are today's write of a person's change to the
 * legacy tables. Whether a change may be made, and on which path, is
 * decided before them (subscription-writes.ts): paused during go-live,
 * today's write before the identity switch, and after it a signed record
 * applied to the identity tables, with these as the legacy dual write.
 */

/**
 * Refuses a change for a key whose subscription writes must wait: the key
 * does not fit every subscription table (an identity of more wallets than
 * the key columns hold), or the key has earlier writes still queued. The
 * person is told when changes resume; nothing is queued for them.
 */
async function assertSubscriptionKeyWritable(
  consolidationKey: string
): Promise<void> {
  const reason = await deferralReason(consolidationKey, executorSink());
  if (reason) {
    throw new SubscriptionKeyHeldBackException(
      await deferralMessage(reason),
      reason
    );
  }
}

export async function updateSubscriptionMode(
  consolidationKey: string,
  automatic: boolean,
  connection?: any
) {
  // A caller with its own transaction (the first top-up) has already
  // checked the key as part of its own write.
  if (!connection) {
    await assertSubscriptionKeyWritable(consolidationKey);
  }
  if (automatic) {
    const balance = await getForConsolidationKey(
      consolidationKey,
      SUBSCRIPTIONS_BALANCES_TABLE,
      connection
    );

    if (!hasMinimumBalanceForAutomaticMode(balance?.balance)) {
      throw new InsufficientSubscriptionBalanceException();
    }
  }

  if (connection) {
    await updateSubscriptionModeInternal(
      consolidationKey,
      automatic,
      connection
    );
  } else {
    await sqlExecutor.executeNativeQueriesInTransaction(
      async (wrappedConnection) =>
        updateSubscriptionModeInternal(
          consolidationKey,
          automatic,
          wrappedConnection
        )
    );
    await markSubscriptionCoverageDirty([consolidationKey], 'MODE_CHANGED');
  }

  return {
    consolidation_key: consolidationKey,
    automatic
  };
}

async function updateSubscriptionModeInternal(
  consolidationKey: string,
  automatic: boolean,
  wrappedConnection?: any
) {
  await sqlExecutor.execute(
    `
      INSERT INTO ${SUBSCRIPTIONS_MODE_TABLE} (consolidation_key, automatic)
      VALUES (:consolidation_key, :automatic)
      ON DUPLICATE KEY UPDATE automatic = VALUES(automatic)
    `,
    {
      consolidation_key: consolidationKey,
      automatic: automatic,
      subscribe_all_editions: false
    },
    { wrappedConnection }
  );
  const log = `Subscription Mode set to ${automatic ? 'Automatic' : 'Manual'}`;
  await sqlExecutor.execute(
    `
      INSERT INTO ${SUBSCRIPTIONS_LOGS_TABLE} (consolidation_key, log)
      VALUES (:consolidationKey, :log)
    `,
    { consolidationKey, log },
    { wrappedConnection }
  );
  const cutoff = await updateSubscriptionsAfterModeChange(
    consolidationKey,
    automatic,
    wrappedConnection
  );
  await synchronizeAutomaticSubscriptionQuantities(
    [consolidationKey],
    {
      connection: wrappedConnection,
      timer: undefined
    },
    cutoff
  );
}

async function updateSubscriptionsAfterModeChange(
  consolidationKey: string,
  automatic: boolean,
  wrappedConnection: any
) {
  const promises: Promise<any>[] = [];
  // Preserve the cutoff used to select rows even if the mode update finishes
  // after midnight. This also applies when a first top-up enables Automatic.
  const maxMemeId = await getSubscriptionCutoffMemeId({ wrappedConnection });
  const upcomingSubscriptions: NFTSubscription[] = await sqlExecutor.execute(
    `SELECT * FROM ${SUBSCRIPTIONS_NFTS_TABLE} WHERE consolidation_key = :consolidationKey AND contract = :memesContract AND token_id > :maxMemeId AND subscribed = :subscribed`,
    {
      consolidationKey,
      memesContract: MEMES_CONTRACT,
      maxMemeId,
      subscribed: !automatic
    },
    { wrappedConnection }
  );

  const logLine = automatic ? 'Subscribed to' : 'Unsubscribed from';

  upcomingSubscriptions.forEach((subscription) => {
    promises.push(
      sqlExecutor.execute(
        `
        UPDATE ${SUBSCRIPTIONS_NFTS_TABLE}
        SET subscribed = :subscribed
        WHERE consolidation_key = :consolidationKey
          AND contract = :contract
          AND token_id = :tokenId
        `,
        {
          consolidationKey,
          contract: subscription.contract,
          tokenId: subscription.token_id,
          subscribed: automatic
        },
        { wrappedConnection }
      )
    );
    promises.push(
      sqlExecutor.execute(
        `
        INSERT INTO ${SUBSCRIPTIONS_LOGS_TABLE} (consolidation_key, log)
        VALUES (:consolidationKey, :log)
        `,
        {
          consolidationKey,
          log: `${logLine} Meme #${subscription.token_id}`
        },
        { wrappedConnection }
      )
    );
  });
  await Promise.all(promises);
  return maxMemeId;
}

export async function updateSubscribeAllEditions(
  consolidationKey: string,
  subscribe_all_editions: boolean,
  connection?: any
) {
  if (!connection) {
    await assertSubscriptionKeyWritable(consolidationKey);
  }
  if (connection) {
    await updateSubscribeAllEditionsInternal(
      consolidationKey,
      subscribe_all_editions,
      connection
    );
  } else {
    await sqlExecutor.executeNativeQueriesInTransaction(
      async (wrappedConnection) =>
        updateSubscribeAllEditionsInternal(
          consolidationKey,
          subscribe_all_editions,
          wrappedConnection
        )
    );
    await markSubscriptionCoverageDirty(
      [consolidationKey],
      'EDITION_PREFERENCE_CHANGED'
    );
  }

  return {
    consolidation_key: consolidationKey,
    subscribe_all_editions
  };
}

async function updateSubscribeAllEditionsInternal(
  consolidation_key: string,
  subscribe_all_editions: boolean,
  wrappedConnection?: any
) {
  await sqlExecutor.execute(
    `INSERT INTO ${SUBSCRIPTIONS_MODE_TABLE} 
      (consolidation_key, subscribe_all_editions) 
      VALUES (:consolidation_key, :subscribe_all_editions)
      ON DUPLICATE KEY UPDATE 
        subscribe_all_editions = VALUES(subscribe_all_editions)`,
    {
      consolidation_key,
      subscribe_all_editions
    },
    { wrappedConnection }
  );

  const log = `Edition preference set to ${subscribe_all_editions ? 'All eligible editions' : 'One edition'}`;
  await sqlExecutor.execute(
    `
      INSERT INTO ${SUBSCRIPTIONS_LOGS_TABLE} (consolidation_key, log)
      VALUES (:consolidation_key, :log)
    `,
    { consolidation_key, log },
    { wrappedConnection }
  );
  await synchronizeAutomaticSubscriptionQuantities([consolidation_key], {
    connection: wrappedConnection,
    timer: undefined
  });
}

// Open automatic rows follow the current preference, even if the daily job
// already saved a provisional quantity. Manual choices keep their request.
function followsAutomaticQuantity(
  subscription: StoredSubscription | undefined,
  mode: SubscriptionMode | null | undefined
): boolean {
  return !!(
    subscription?.subscribed &&
    subscription.automatic_subscription &&
    mode?.automatic
  );
}

export async function fetchUpcomingMemeSubscriptions(
  consolidationKey: string,
  cardCount: number
): Promise<NFTSubscription[]> {
  const maxMemeId = await getMaxMemeId(true);
  const cutoffMemeId = await getSubscriptionCutoffMemeId();
  const scope = await subscriptionReadScope(consolidationKey);

  const mode: SubscriptionMode = await getForConsolidationKey(
    scope.key,
    scope.tables.mode,
    undefined,
    scope.tables.key
  );

  const results: StoredSubscription[] = await sqlExecutor.execute(
    `SELECT
          *
        FROM
          ${scope.tables.nfts}
        WHERE
          ${scope.tables.key} = :consolidationKey
          AND contract = :memesContract
          AND token_id > :maxMemeId
      `,
    { consolidationKey: scope.key, memesContract: MEMES_CONTRACT, maxMemeId }
  );

  const subscriptions: NFTSubscription[] = [];
  const forecast = await fetchSubscriptionEligibilityForecast(
    scope.consolidationKey
  );
  const subscribeAllEditions = mode?.subscribe_all_editions ?? false;
  for (let i = 1; i <= cardCount; i++) {
    const id = maxMemeId + i;
    const sub = results.find((r) => Number(r.token_id) === id);
    const eligibility = getRolloverCardEligibility(id, forecast.rollover);
    const defaultCount = subscribeAllEditions
      ? getSubscriptionCardCounts(id, forecast).defaultCount
      : 1;

    subscriptions.push({
      consolidation_key:
        sub && !scope.tables.identity
          ? sub.consolidation_key
          : consolidationKey,
      contract: sub?.contract ?? MEMES_CONTRACT,
      token_id: sub?.token_id ?? id,
      subscribed: sub
        ? sub.subscribed
        : id > cutoffMemeId && (mode?.automatic ?? false),
      subscribed_count:
        id > cutoffMemeId && followsAutomaticQuantity(sub, mode)
          ? defaultCount
          : (sub?.subscribed_count ?? defaultCount),
      ...(eligibility
        ? {
            eligibility_count: eligibility.count,
            eligibility_is_estimate: eligibility.estimated
          }
        : {})
    });
  }
  return subscriptions;
}

export async function fetchUpcomingMemeSubscriptionStatusForConsolidationKey(
  consolidationKey: string,
  memeId: number
): Promise<ApiUpcomingMemeSubscriptionStatus> {
  const maxMemeId = await getMaxMemeId();
  if (memeId <= maxMemeId) {
    throw new BadRequestException(`Meme #${memeId} already dropped.`);
  }

  const scope = await subscriptionReadScope(consolidationKey);
  const [forecast, mode, subscription] = await Promise.all([
    fetchSubscriptionEligibilityForecast(scope.consolidationKey),
    getForConsolidationKey(
      scope.key,
      scope.tables.mode,
      undefined,
      scope.tables.key
    ) as Promise<SubscriptionMode | null>,
    fetchSubscriptionForConsolidationKey(
      scope.key,
      MEMES_CONTRACT,
      memeId,
      scope.tables
    )
  ]);
  const { defaultCount: subscriptionEligibility } = getSubscriptionCardCounts(
    memeId,
    forecast
  );
  const automaticCount = automaticEditionCount(mode, subscriptionEligibility);
  if (subscription && !subscription.subscribed) {
    return {
      subscribed: false,
      eligibility: subscriptionEligibility
    };
  }

  if (subscription?.subscribed) {
    const projected =
      followsAutomaticQuantity(subscription, mode) &&
      memeId > (await getSubscriptionCutoffMemeId());
    return {
      subscribed: true,
      eligibility: subscriptionEligibility,
      count: projected ? automaticCount : (subscription.subscribed_count ?? 1),
      source: projected
        ? ApiUpcomingMemeSubscriptionStatusSourceEnum.Automatic
        : ApiUpcomingMemeSubscriptionStatusSourceEnum.Manual
    };
  }

  const cutoffMemeId = await getSubscriptionCutoffMemeId();
  if (memeId <= cutoffMemeId || !(mode?.automatic ?? false)) {
    return {
      subscribed: false,
      eligibility: subscriptionEligibility
    };
  }

  return {
    subscribed: true,
    eligibility: subscriptionEligibility,
    count: automaticCount,
    source: ApiUpcomingMemeSubscriptionStatusSourceEnum.Automatic
  };
}

export async function updateSubscription(
  consolidationKey: string,
  contract: string,
  tokenId: number,
  subscribed: boolean
) {
  await assertSubscriptionKeyWritable(consolidationKey);
  if (subscribed) {
    const balance = await getForConsolidationKey(
      consolidationKey,
      SUBSCRIPTIONS_BALANCES_TABLE
    );
    if (!balance || balance.balance < MEMES_MINT_PRICE) {
      throw new BadRequestException(
        `Not enough balance to subscribe. Need at least ${MEMES_MINT_PRICE} ETH.`
      );
    }
  }
  await assertSubscriptionOpen(tokenId);

  const mode = await fetchSubscriptionModeForConsolidationKey(consolidationKey);
  let subscribedCount = 1;
  const { defaultCount: subscriptionEligibility, awaitingHoldings } =
    getSubscriptionCardCounts(
      tokenId,
      await fetchSubscriptionEligibilityForecast(consolidationKey)
    );
  if (subscribed && mode?.subscribe_all_editions && awaitingHoldings) {
    throw new CustomApiCompliantException(
      400,
      ELIGIBILITY_PENDING_MESSAGE,
      SUBSCRIPTION_ELIGIBILITY_PENDING
    );
  }
  if (mode?.subscribe_all_editions) {
    subscribedCount = subscriptionEligibility;
  }

  await sqlExecutor.executeNativeQueriesInTransaction(
    async (wrappedConnection) => {
      let log: string;
      let additionalInfo: string = '';
      if (subscribed) {
        log = `Subscribed for Meme #${tokenId}`;
        additionalInfo = `Edition Preference: ${mode?.subscribe_all_editions ? 'All eligible' : 'One edition'} - Eligibility: x${subscriptionEligibility} - Subscription Count: x${subscribedCount}`;
      } else {
        log = `Unsubscribed from Meme #${tokenId}`;
      }

      await sqlExecutor.execute(
        `
        INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE} (consolidation_key, contract, token_id, subscribed, subscribed_count, automatic_subscription)
        VALUES (:consolidation_key, :contract, :token_id, :subscribed, :subscribed_count, false)
        ON DUPLICATE KEY UPDATE subscribed = VALUES(subscribed), subscribed_count = VALUES(subscribed_count), automatic_subscription = false
        `,
        {
          consolidation_key: consolidationKey,
          contract,
          token_id: tokenId,
          subscribed,
          subscribed_count: subscribedCount
        },
        { wrappedConnection }
      );
      await sqlExecutor.execute(
        `
          INSERT INTO ${SUBSCRIPTIONS_LOGS_TABLE} (consolidation_key, log, additional_info)
          VALUES (:consolidationKey, :log, :additionalInfo)
        `,
        { consolidationKey, log, additionalInfo },
        { wrappedConnection }
      );
      // Roll back if the cutoff passed while eligibility checks or writes ran.
      await assertSubscriptionOpen(tokenId, { wrappedConnection });
    }
  );
  await markSubscriptionCoverageDirty([consolidationKey], 'SELECTION_CHANGED');

  return {
    consolidation_key: consolidationKey,
    contract,
    token_id: tokenId,
    subscribed,
    subscribed_count: subscribedCount
  };
}

export async function updateSubscriptionCount(
  consolidationKey: string,
  contract: string,
  tokenId: number,
  count: number
) {
  await assertSubscriptionKeyWritable(consolidationKey);
  await assertSubscriptionOpen(tokenId);

  const subscription = await fetchSubscriptionForConsolidationKey(
    consolidationKey,
    contract,
    tokenId
  );
  if (subscription && !subscription.subscribed) {
    throw new BadRequestException(
      `You are not currently subscribed for Meme #${tokenId}`
    );
  }

  const { requestLimit: subscriptionEligibility } = getSubscriptionCardCounts(
    tokenId,
    await fetchSubscriptionEligibilityForecast(consolidationKey)
  );

  if (count > subscriptionEligibility) {
    throw new CustomApiCompliantException(
      400,
      subscriptionOverEligibilityMessage(tokenId, subscriptionEligibility),
      SUBSCRIPTION_OVER_ELIGIBILITY
    );
  }

  const balance = await getForConsolidationKey(
    consolidationKey,
    SUBSCRIPTIONS_BALANCES_TABLE
  );
  const requiredBalance = count * MEMES_MINT_PRICE;
  if (!balance || balance.balance < requiredBalance) {
    throw new BadRequestException(
      `Not enough balance to subscribe for ${count} editions. Need at least ${requiredBalance} ETH.`
    );
  }

  await sqlExecutor.executeNativeQueriesInTransaction(
    async (wrappedConnection) => {
      const log = `Updated subscription count for Meme #${tokenId} to x${count}`;
      const additionalInfo = `Eligibility: x${subscriptionEligibility}`;

      await sqlExecutor.execute(
        `
          INSERT INTO ${SUBSCRIPTIONS_NFTS_TABLE} (consolidation_key, contract, token_id, subscribed_count, automatic_subscription)
          VALUES (:consolidation_key, :contract, :token_id, :subscribed_count, false)
          ON DUPLICATE KEY UPDATE subscribed_count = VALUES(subscribed_count), automatic_subscription = false
        `,
        {
          consolidation_key: consolidationKey,
          contract,
          token_id: tokenId,
          subscribed_count: count
        },
        { wrappedConnection }
      );
      await sqlExecutor.execute(
        `
          INSERT INTO ${SUBSCRIPTIONS_LOGS_TABLE} (consolidation_key, log, additional_info)
          VALUES (:consolidationKey, :log, :additionalInfo)
        `,
        { consolidationKey, log, additionalInfo },
        { wrappedConnection }
      );
      await assertSubscriptionOpen(tokenId, { wrappedConnection });
    }
  );
  await markSubscriptionCoverageDirty([consolidationKey], 'QUANTITY_CHANGED');

  return {
    consolidation_key: consolidationKey,
    contract,
    token_id: tokenId,
    count
  };
}

export async function fetchTopUpsForConsolidationKey(
  consolidationKey: string,
  pageSize: number,
  page: number
): Promise<PaginatedResponse<SubscriptionTopUp>> {
  const scope = await subscriptionReadScope(consolidationKey);
  if (scope.tables.identity) {
    // Each top-up is credited to the identity it was attributed to.
    return fetchPaginated(
      scope.tables.topUp,
      { identityKey: scope.key },
      'block desc',
      pageSize,
      page,
      constructFilters('', `identity_key = :identityKey`),
      ''
    );
  }
  let wallets = await fetchConsolidationAddresses(consolidationKey);
  if (wallets.length === 0) {
    wallets = [consolidationKey];
  }
  const filters = constructFilters('', `from_wallet IN (:wallets)`);
  const params = { wallets };

  return fetchPaginated(
    SUBSCRIPTIONS_TOP_UP_TABLE,
    params,
    'block desc',
    pageSize,
    page,
    filters,
    ''
  );
}

export async function fetchRedeemedSubscriptionsForConsolidationKey(
  consolidationKey: string,
  pageSize: number,
  page: number
): Promise<PaginatedResponse<RedeemedSubscription>> {
  const scope = await subscriptionReadScope(consolidationKey);
  const filters = constructFilters(
    '',
    `${scope.tables.key} = :consolidationKey`
  );
  const params = { consolidationKey: scope.key };

  return fetchPaginated(
    scope.tables.redeemed,
    params,
    'transaction_date desc',
    pageSize,
    page,
    filters
  );
}

export async function fetchSubscriptionUploads(
  contract: string,
  pageSize: number,
  page: number
) {
  let filters = '';
  let params: any = {};
  if (contract) {
    filters = constructFilters(filters, `contract = :contract`);
    params = { contract };
  }

  return fetchPaginated(
    (await subscriptionTables()).upload,
    params,
    'token_id desc',
    pageSize,
    page,
    filters
  );
}

export async function fetchFinalSubscription(
  consolidationKey: string,
  contract: string,
  tokenId: number
): Promise<NFTFinalSubscription | null> {
  const scope = await subscriptionReadScope(consolidationKey);
  const results = await sqlExecutor.execute(
    `SELECT * FROM ${scope.tables.final}
    WHERE
      ${scope.tables.key} = :consolidationKey
      AND contract = :contract
      AND token_id = :tokenId
    ORDER BY id ASC`,
    { consolidationKey: scope.key, contract, tokenId }
  );
  // An identity can hold two rows of a past list (people who consolidated
  // later); its first row answers, as the legacy key's one row did.
  if (results.length === 1 || (scope.tables.identity && results.length > 1)) {
    return results[0];
  }
  return null;
}

export async function fetchFinalSubscriptionsByPhase(
  contract: string,
  tokenId: number,
  phaseName: string
): Promise<PhaseAirdrop[]> {
  if (usesSubscriptionQueues(contract, tokenId)) {
    const rows = await fetchRankedFinalSubscriptions(
      contract,
      tokenId,
      {},
      phaseName
    );
    return rows.map(({ wallet, amount }) => ({ wallet, amount }));
  }
  return sqlExecutor.execute<PhaseAirdrop>(
    `SELECT airdrop_address as wallet, subscribed_count as amount
     FROM ${(await subscriptionTables()).final}
     WHERE contract = :contract
       AND token_id = :tokenId
       AND phase = :phaseName
     ORDER BY phase_position ASC, id ASC`,
    { contract, tokenId, phaseName }
  );
}

export async function fetchRankedFinalSubscriptions(
  contract: string,
  tokenId: number,
  ctx: RequestContext,
  phaseName?: string
): Promise<Array<PhaseAirdrop & { phase: string }>> {
  if (usesSubscriptionQueues(contract, tokenId)) {
    const row = await sqlExecutor.oneOrNull<{
      results: string | PreparationResults;
    }>(
      `SELECT results FROM ${DROP_FORGE_PREPARATIONS_TABLE} WHERE id = :id`,
      { id: preparationKey(contract, tokenId) },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
    return rankedQueue(
      typeof row?.results === 'string'
        ? JSON.parse(row.results)
        : (row?.results ?? {}),
      phaseName
    );
  }
  return sqlExecutor.execute<PhaseAirdrop & { phase: string }>(
    `SELECT phase, airdrop_address as wallet, subscribed_count as amount
     FROM ${(await subscriptionTables()).final}
     WHERE contract = :contract
       AND token_id = :tokenId
       AND ${phaseName === undefined ? 'phase IS NOT NULL' : 'phase = :phaseName'}
     ORDER BY phase, phase_position ASC, id ASC`,
    { contract, tokenId, phaseName },
    phaseName === undefined
      ? { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      : { wrappedConnection: ctx.connection }
  );
}

export async function hasUnassignedFinalSubscriptions(
  contract: string,
  tokenId: number,
  ctx: RequestContext
): Promise<boolean> {
  const row = await sqlExecutor.oneOrNull<{ id: number }>(
    `SELECT id FROM ${(await subscriptionTables()).final}
     WHERE contract = :contract AND token_id = :tokenId AND phase IS NULL
     LIMIT 1`,
    { contract, tokenId },
    { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
  );
  return row !== null;
}

export async function fetchAllNftFinalSubscriptionsForContractAndToken(
  contract: string,
  token_id: number,
  tables?: SubscriptionTables,
  ctx: RequestContext = {}
): Promise<NFTFinalSubscription[]> {
  return sqlExecutor.execute(
    `SELECT * FROM ${(tables ?? (await subscriptionTables())).final}
    WHERE
      contract = :contract
      AND token_id = :token_id
    ORDER BY subscribed_at ASC`,
    { contract, token_id },
    { wrappedConnection: ctx.connection }
  );
}

export async function fetchAllPublicFinalSubscriptionsForContractAndToken(
  contract: string,
  token_id: number,
  tables?: SubscriptionTables,
  ctx: RequestContext = {}
): Promise<NFTFinalSubscription[]> {
  return sqlExecutor.execute(
    `SELECT * FROM ${(tables ?? (await subscriptionTables())).final}
    WHERE
      contract = :contract
      AND token_id = :token_id
      AND phase IS NULL
    ORDER BY subscribed_at ASC`,
    { contract, token_id },
    { wrappedConnection: ctx.connection }
  );
}

async function fetchFinalMemeSubscriptionCount(
  tokenId: number
): Promise<SubscriptionCounts> {
  const results = await sqlExecutor.execute<{ count: number | string | null }>(
    `SELECT COALESCE(SUM(subscribed_count), 0) AS count
    FROM ${(await subscriptionTables()).final}
    WHERE contract = :contract
      AND token_id = :tokenId`,
    { contract: MEMES_CONTRACT, tokenId }
  );

  return {
    contract: MEMES_CONTRACT,
    token_id: tokenId,
    count: Number(results[0]?.count ?? 0)
  };
}

function getEffectiveSubscriptionCount(
  balance: number,
  requestedCount: number
): number {
  const affordableCount = Math.floor(balance / MEMES_MINT_PRICE);
  return Math.min(requestedCount, Math.max(0, affordableCount));
}

function projectedEligibility(
  tokenId: number,
  forecast: SubscriptionEligibilityForecast | undefined
): number {
  return forecast
    ? getSubscriptionCardCounts(tokenId, forecast).defaultCount
    : MINIMUM_SUBSCRIPTION_ELIGIBILITY;
}

function automaticEditionCount(
  mode: SubscriptionMode | null | undefined,
  eligibility: number
) {
  return mode?.subscribe_all_editions ? eligibility : 1;
}

function countUpcomingSubscriptions(
  tokenId: number,
  subscriptions: StoredSubscription[],
  modes: Map<string, SubscriptionMode>,
  balances: Map<string, number>,
  forecasts: Map<string, SubscriptionEligibilityForecast>
): number {
  const explicit = new Set<string>();
  let total = 0;
  for (const sub of subscriptions) {
    if (sub.token_id !== tokenId) continue;
    const key = sub.consolidation_key.toLowerCase();
    // A saved opt-out also takes precedence over automatic mode.
    explicit.add(key);
    if (!sub.subscribed) continue;
    const eligibility = projectedEligibility(tokenId, forecasts.get(key));
    const mode = modes.get(key);
    const requested = followsAutomaticQuantity(sub, mode)
      ? automaticEditionCount(mode, eligibility)
      : Math.min(sub.subscribed_count ?? 1, eligibility);
    total += getEffectiveSubscriptionCount(balances.get(key) ?? 0, requested);
  }
  modes.forEach((mode, key) => {
    if (explicit.has(key)) return;
    const requested = mode.subscribe_all_editions
      ? projectedEligibility(tokenId, forecasts.get(key))
      : 1;
    total += getEffectiveSubscriptionCount(balances.get(key) ?? 0, requested);
  });
  return total;
}

async function fetchEffectiveUpcomingMemeSubscriptionCounts(
  tokenIds: number[]
): Promise<SubscriptionCounts[]> {
  if (tokenIds.length === 0) {
    return [];
  }

  const cutoffMemeId = await getSubscriptionCutoffMemeId();
  const tables = await subscriptionTables();
  // The identity tables' key column, read as consolidation_key so the
  // counting below is the same for both table sets. The legacy queries are
  // unchanged.
  const columns =
    tables.key === 'consolidation_key'
      ? '*'
      : `*, ${tables.key} AS consolidation_key`;

  const autoSubs: SubscriptionMode[] = await sqlExecutor.execute(
    `SELECT ${columns} FROM ${tables.mode} WHERE automatic = :automatic`,
    { automatic: true }
  );

  // Fetch all subscription records (both subscribed = true and false)
  // to check if someone manually unsubscribed from a specific card
  const subs = (
    await sqlExecutor.execute<StoredSubscription>(
      `SELECT ${columns} FROM ${tables.nfts} WHERE token_id IN (:tokenIds)`,
      { tokenIds }
    )
  ).map((s) => ({ ...s, token_id: Number(s.token_id) }));

  // Get all unique consolidation keys from subscriptions and auto subscriptions
  const allConsolidationKeys = new Set<string>();
  subs.forEach((s) => allConsolidationKeys.add(s.consolidation_key));
  autoSubs.forEach((s) => allConsolidationKeys.add(s.consolidation_key));

  // Fetch all balances for these consolidation keys
  const balances: SubscriptionBalance[] =
    allConsolidationKeys.size > 0
      ? await sqlExecutor.execute(
          `SELECT ${columns} FROM ${tables.balances} WHERE ${tables.key} IN (:consolidationKeys)`,
          { consolidationKeys: Array.from(allConsolidationKeys) }
        )
      : [];

  // Create a map for quick balance lookup
  const balanceMap = new Map<string, number>();
  balances.forEach((b) => {
    balanceMap.set(b.consolidation_key.toLowerCase(), b.balance);
  });

  const modes = new Map(
    autoSubs.map((mode) => [mode.consolidation_key.toLowerCase(), mode])
  );
  const forecastKeys = new Set(
    autoSubs
      .filter((mode) => mode.subscribe_all_editions)
      .map((mode) => mode.consolidation_key.toLowerCase())
  );
  // A single edition always fits the minimum eligibility.
  for (const sub of subs) {
    if (
      sub.token_id > cutoffMemeId &&
      sub.subscribed &&
      sub.subscribed_count > 1
    ) {
      forecastKeys.add(sub.consolidation_key.toLowerCase());
    }
  }
  const forecasts = await forecastsByRowKey(Array.from(forecastKeys), tables);

  const counts: SubscriptionCounts[] = [];
  for (const id of tokenIds) {
    if (id <= cutoffMemeId) {
      counts.push(await fetchFinalMemeSubscriptionCount(id));
      continue;
    }

    counts.push({
      contract: MEMES_CONTRACT,
      token_id: id,
      count: countUpcomingSubscriptions(id, subs, modes, balanceMap, forecasts)
    });
  }
  return counts;
}

export async function fetchMemeSubscriptionCount(
  tokenId: number
): Promise<SubscriptionCounts> {
  const cutoffMemeId = await getSubscriptionCutoffMemeId();

  if (tokenId <= cutoffMemeId) {
    return fetchFinalMemeSubscriptionCount(tokenId);
  }

  const [count] = await fetchEffectiveUpcomingMemeSubscriptionCounts([tokenId]);
  return (
    count ?? {
      contract: MEMES_CONTRACT,
      token_id: tokenId,
      count: 0
    }
  );
}

export async function fetchUpcomingMemeSubscriptionCounts(
  cardCount: number
): Promise<SubscriptionCounts[]> {
  const maxMemeId = await getMaxMemeId();

  const tokenIds = Array.from(
    { length: cardCount },
    (_value, index) => maxMemeId + index + 1
  );

  return fetchEffectiveUpcomingMemeSubscriptionCounts(tokenIds);
}

function redeemedCountsJoins(redeemed: string): string {
  return `
    LEFT JOIN ${redeemed}
      ON ${redeemed}.contract = ${NFTS_TABLE}.contract
      AND ${redeemed}.token_id = ${NFTS_TABLE}.id
    LEFT JOIN ${MEMES_EXTENDED_DATA_TABLE}
      ON ${MEMES_EXTENDED_DATA_TABLE}.id = ${NFTS_TABLE}.id
  `;
}

/**
 * Eligibility for rows keyed by the tables' key column. Identity rows are
 * read by the consolidation key their identity has now, as eligibility is.
 */
async function forecastsByRowKey(
  rowKeys: string[],
  tables: SubscriptionTables
): Promise<Map<string, SubscriptionEligibilityForecast>> {
  if (!rowKeys.length) return new Map();
  if (!tables.identity) {
    return fetchSubscriptionEligibilityForecasts(rowKeys);
  }
  const consolidationKeys =
    await mirrorIdentityDirectory.consolidationKeysOf(rowKeys);
  const forecasts = await fetchSubscriptionEligibilityForecasts(
    rowKeys.map((key) => consolidationKeys.get(key.toLowerCase()) ?? key)
  );
  const byRowKey = new Map<string, SubscriptionEligibilityForecast>();
  for (const rowKey of rowKeys) {
    const key = consolidationKeys.get(rowKey.toLowerCase()) ?? rowKey;
    const value = forecasts.get(key.toLowerCase());
    if (value !== undefined) {
      byRowKey.set(rowKey.toLowerCase(), value);
    }
  }
  return byRowKey;
}

export async function fetchPastMemeSubscriptionCounts(
  pageSize: number,
  page: number
): Promise<PaginatedResponse<RedeemedSubscriptionCounts>> {
  const redeemed = (await subscriptionTables()).redeemed;
  const joins = redeemedCountsJoins(redeemed);

  const fields = `
    ${NFTS_TABLE}.contract,
    ${NFTS_TABLE}.id AS token_id,
    COALESCE(SUM(${redeemed}.count), 0) AS count,
    ${NFTS_TABLE}.name AS name,
    ${NFTS_TABLE}.thumbnail AS image_url,
    ${NFTS_TABLE}.mint_date AS mint_date,
    ${MEMES_EXTENDED_DATA_TABLE}.season AS szn
  `;

  const groupBy = `${NFTS_TABLE}.contract, ${NFTS_TABLE}.id`;
  const orderBy = `${NFTS_TABLE}.id DESC`;

  const filters = constructFilters(
    'id',
    `${NFTS_TABLE}.id >= :startId AND ${NFTS_TABLE}.contract = :contract`
  );

  return fetchPaginated<RedeemedSubscriptionCounts>(
    NFTS_TABLE,
    { startId: SUBSCRIPTIONS_START_ID, contract: MEMES_CONTRACT },
    orderBy,
    pageSize,
    page,
    filters,
    fields,
    joins,
    groupBy,
    { skipJoinsOnCountQuery: false }
  );
}

export async function fetchRedeemedMemeSubscriptionCountsDownload(
  szn?: number
): Promise<RedeemedMemeSubscriptionCountsDownloadRow[]> {
  let filters = constructFilters(
    '',
    `${NFTS_TABLE}.id >= :startId AND ${NFTS_TABLE}.contract = :contract`
  );
  const params: Record<string, number | string> = {
    startId: SUBSCRIPTIONS_START_ID,
    contract: MEMES_CONTRACT,
    mintPrice: MEMES_MINT_PRICE
  };

  if (szn !== undefined) {
    filters = constructFilters(
      filters,
      `${MEMES_EXTENDED_DATA_TABLE}.season = :szn`
    );
    params.szn = szn;
  }

  const tables = await subscriptionTables();
  const redeemed = tables.redeemed;
  const results =
    await sqlExecutor.execute<RedeemedMemeSubscriptionCountsDownloadRow>(
      `SELECT
      ${NFTS_TABLE}.id AS meme_id,
      ${NFTS_TABLE}.artist AS artist,
      DATE_FORMAT(${NFTS_TABLE}.mint_date, '%Y/%m/%d') AS drop_date,
      COALESCE(COUNT(DISTINCT ${redeemed}.${tables.key}), 0) AS unique_profiles,
      COALESCE(SUM(${redeemed}.count), 0) AS subscriptions_count,
      COALESCE(SUM(${redeemed}.count), 0) * :mintPrice AS proceeds
    FROM ${NFTS_TABLE}
    ${redeemedCountsJoins(redeemed)}
    ${filters}
    GROUP BY ${NFTS_TABLE}.id, ${NFTS_TABLE}.artist, ${NFTS_TABLE}.mint_date
    ORDER BY ${NFTS_TABLE}.id DESC`,
      params
    );

  if (results.length === 0) {
    throw new BadRequestException('No data found for the selected filters');
  }

  return results;
}

async function fetchSubscriptionModeForConsolidationKey(
  consolidationKey: string
): Promise<SubscriptionMode | undefined> {
  const result = await sqlExecutor.execute(
    `SELECT * FROM ${SUBSCRIPTIONS_MODE_TABLE} WHERE consolidation_key = :consolidationKey`,
    { consolidationKey }
  );
  if (result.length === 1) {
    return result[0];
  }
  return undefined;
}

async function fetchSubscriptionForConsolidationKey(
  consolidationKey: string,
  contract: string,
  tokenId: number,
  tables: SubscriptionTables = LEGACY_SUBSCRIPTION_TABLES
): Promise<StoredSubscription | undefined> {
  const result = await sqlExecutor.execute<StoredSubscription>(
    `SELECT * FROM ${tables.nfts} WHERE ${tables.key} = :consolidationKey AND contract = :contract AND token_id = :tokenId`,
    { consolidationKey, contract, tokenId }
  );
  if (result.length === 1) {
    return result[0];
  }
  return undefined;
}
