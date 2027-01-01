import { createHash } from 'node:crypto';
import {
  ApiNftActivityEvent,
  ApiNftActivityEventKindEnum
} from '@/api/generated/models/ApiNftActivityEvent';
import { ApiNftActivityPage } from '@/api/generated/models/ApiNftActivityPage';
import { ApiTransaction } from '@/api/generated/models/ApiTransaction';
import { GetNftMarketActivityQuery } from '@/api/generated/routes/operations';
import {
  MANIFOLD,
  ENS_TABLE,
  MARKET_DEPTH_EVENTS_TABLE,
  NULL_ADDRESS,
  NULL_ADDRESS_DEAD,
  TRANSACTIONS_TABLE
} from '@/constants';
import { resolveEns } from '@/db-api';
import { DbPoolName } from '@/db-query.options';
import {
  MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX,
  MARKET_DEPTH_TOKEN_ACTIVITY_INDEX,
  MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX
} from '@/entities/IMarketDepth';
import { BadRequestException } from '@/exceptions';
import { marketDepthEventRetentionCutoff } from '@/market-depth/market-depth-retention';
import { MarketDepthEventInput } from '@/market-depth/market-depth.types';
import { RequestContext } from '@/request.context';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import { MARKET_CONTRACTS, marketDepthApiDb } from './market-depth-api.db';
import {
  decodeMarketCursor,
  encodeMarketCursor
} from './market-depth.validation';

const ADDRESS = /^0x[0-9a-f]{40}$/;
const ACTIVITY_NOTES = [
  'Sales, mints, transfers and burns come from indexed on-chain transactions.',
  'Sales and purchases select the same trades without a wallet filter; with wallets, sales select sellers and purchases select buyers.',
  'Marketplace history combines recorded OpenSea events and observed order statuses. Live delivery is best effort; events before capture may be unavailable.'
];

const MARKET_ACTIONS: Record<string, string> = {
  listing: 'listing',
  item_listed: 'listing',
  listing_created: 'listing',
  offer: 'offer',
  item_received_bid: 'offer',
  offer_created: 'offer',
  collection_offer: 'offer',
  trait_offer: 'offer',
  cancellation: 'cancellation',
  cancel: 'cancellation',
  cancelled: 'cancellation',
  item_cancelled: 'cancellation',
  listing_cancelled: 'cancellation',
  offer_cancelled: 'cancellation',
  expiration: 'expiration',
  expire: 'expiration',
  expired: 'expiration',
  invalidation: 'invalidation',
  inactive: 'invalidation',
  invalidate: 'invalidation',
  order_invalidate: 'invalidation',
  revalidation: 'revalidation',
  revalidate: 'revalidation',
  order_revalidate: 'revalidation'
};
const CHAIN_MARKET_KINDS = [
  'sale',
  'sold',
  'item_sold',
  'transfer',
  'item_transferred',
  'mint'
];

interface ActivityCursor {
  v: 1;
  fingerprint: string;
  at: string;
  id: string;
}

interface TransactionRow extends ApiTransaction {
  event_key: string;
  exact_token_id: string;
  occurred_at: Date;
}

interface MarketEventRow extends MarketDepthEventInput {
  occurred_at: Date;
}

interface IndexChoice {
  /** Goes after `SELECT`: an optimizer hint, ignored if the index is missing. */
  select: string;
  /** Goes after the table alias: `FORCE INDEX`, an error if it is missing. */
  table: string;
}

const NO_INDEX_CHOICE: IndexChoice = { select: '', table: '' };

function forceIndex(name: string): IndexChoice {
  return { select: '', table: ` FORCE INDEX (\`${name}\`)` };
}

function indexHint(name: string): IndexChoice {
  return { select: `/*+ INDEX(e \`${name}\`) */ `, table: '' };
}

interface ActivitySelection {
  contracts: string[];
  tokenId?: string;
  wallets: string[];
  walletRequested: boolean;
  slugs?: string[];
  filter: string;
  limit: number;
  cursor: ActivityCursor | null;
  historyCutoff: Date;
}

function classifyTransaction(row: ApiTransaction): string {
  const from = row.from_address.toLowerCase();
  const to = row.to_address.toLowerCase();
  if (
    to === NULL_ADDRESS.toLowerCase() ||
    to === NULL_ADDRESS_DEAD.toLowerCase()
  )
    return 'burn';
  if (from === NULL_ADDRESS.toLowerCase() || from === MANIFOLD.toLowerCase())
    return row.value > 0 ? 'mint' : 'airdrop';
  return row.value > 0 ? 'sale' : 'transfer';
}

export function transactionToActivity(
  row: TransactionRow
): ApiNftActivityEvent {
  const date = new Date(row.transaction_date);
  return {
    event_id: `t:${row.event_key}`,
    kind: ApiNftActivityEventKindEnum.Transaction,
    action: classifyTransaction(row),
    occurred_at: date,
    observed_at: new Date(row.created_at),
    source: 'ethereum',
    evidence: 'chain',
    contract: row.contract.toLowerCase(),
    token_id: row.exact_token_id,
    collection_slug: null,
    quantity: String(row.token_count),
    maker: row.from_address,
    taker: row.to_address,
    price: String(row.value),
    currency: { address: NULL_ADDRESS, symbol: 'ETH', decimals: 18 },
    order_id: null,
    transaction_hash: row.transaction,
    transaction_details: row
  };
}

export function marketEventToActivity(
  row: MarketEventRow
): ApiNftActivityEvent {
  return {
    event_id: `m:${row.event_id}`,
    kind: ApiNftActivityEventKindEnum.Market,
    action: MARKET_ACTIONS[row.kind.toLowerCase()] ?? row.kind.toLowerCase(),
    occurred_at: new Date(row.provider_at ?? row.observed_at),
    observed_at: new Date(row.observed_at),
    source: row.source,
    evidence: row.source_evidence ?? 'observed_status',
    contract: row.contract,
    token_id: row.token_id,
    collection_slug: row.collection_slug,
    quantity: row.quantity,
    maker: row.maker,
    taker: row.taker,
    price: row.price_decimal,
    ...(row.currency_contract &&
    row.currency_symbol &&
    row.currency_decimals !== null
      ? {
          currency: {
            address: row.currency_contract,
            symbol: row.currency_symbol,
            decimals: row.currency_decimals
          }
        }
      : {}),
    order_id: row.order_id,
    transaction_hash: row.transaction_hash
  };
}

function compareActivity(
  a: ApiNftActivityEvent,
  b: ApiNftActivityEvent
): number {
  return (
    b.occurred_at.getTime() - a.occurred_at.getTime() ||
    b.event_id.localeCompare(a.event_id)
  );
}

function selectedMarketKinds(filter: string): string[] | null {
  if (filter === 'all') return null;
  const action = (
    {
      listings: 'listing',
      offers: 'offer',
      cancellations: 'cancellation',
      expirations: 'expiration',
      invalidations: 'invalidation',
      revalidations: 'revalidation'
    } as Record<string, string>
  )[filter];
  return Object.entries(MARKET_ACTIONS)
    .filter(([, value]) => value === action)
    .map(([key]) => key);
}

function transactionTypePredicate(filter: string): string | null {
  const ordinary =
    't.from_address NOT IN (:zero,:manifold) AND t.to_address NOT IN (:zero,:dead)';
  switch (filter) {
    case 'all':
      return '1=1';
    case 'sales':
    case 'purchases':
      return `t.value > 0 AND ${ordinary}`;
    case 'mints':
      return 't.value > 0 AND t.from_address IN (:zero,:manifold) AND t.to_address NOT IN (:zero,:dead)';
    case 'airdrops':
      return 't.value = 0 AND t.from_address IN (:zero,:manifold) AND t.to_address NOT IN (:zero,:dead)';
    case 'burns':
      return 't.to_address IN (:zero,:dead)';
    case 'transfers':
      return `t.value = 0 AND ${ordinary}`;
    default:
      return null;
  }
}

type MarketEventScope = [name: string, predicate: string, index?: IndexChoice];

/** The query parameter holding the action filter's `index`-th kind. */
function kindParam(index: number): string {
  return `kind${index}`;
}

function kindParams(kinds: string[] | null): Record<string, string> {
  return Object.fromEntries(
    (kinds ?? []).map((kind, index) => [kindParam(index), kind])
  );
}

/**
 * A token page's collection-level branch: events with `token_id IS NULL`.
 * Many collection offers share it, while some actions (listings, for one)
 * never happen at collection level. A time-ordered index would then read
 * every collection-level event of the 30-day window to find none. With an
 * action filter, each of its kinds gets a branch on the kind-first index,
 * which reads that kind's newest events and stops at the row limit; a kind
 * with no events is one index lookup. The column's case-insensitive
 * collation makes `kind=` match what `LOWER(kind) IN` matches.
 */
function collectionLevelScopes(
  selection: ActivitySelection,
  kinds: string[] | null,
  tokenIndex: IndexChoice
): MarketEventScope[] {
  const predicate = 'e.token_id IS NULL AND e.collection_slug IN (:slugs)';
  // No token index has the maker or taker, so MySQL chooses with a wallet.
  if (selection.walletRequested)
    return [['collection_events', predicate, NO_INDEX_CHOICE]];
  if (!kinds) return [['collection_events', predicate, tokenIndex]];
  return kinds.map(
    (_, index): MarketEventScope => [
      `collection_events_${index}`,
      `${predicate} AND e.kind=:${kindParam(index)}`,
      indexHint(MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX.name)
    ]
  );
}

/** The branches selected separately before their IDs are merged. */
function marketEventScopes(
  selection: ActivitySelection,
  kinds: string[] | null,
  splitByWalletRole: boolean
): MarketEventScope[] {
  if (selection.tokenId) {
    // The token indexes read one token's events newest first. Left to
    // choose, MySQL can take the contract/time/kind index instead and read
    // every recent event of the collection to find a few of the token's.
    // Without an action filter nearly every event matches, so the token
    // index stops at the row limit. With one, matches can be rare: the
    // token index would read each event of the 30-day window from the
    // table to test its kind, while the token/time/kind index tests it on
    // index entries. One token has few enough events for that. Both
    // filtered-query indexes are migration-managed, so optimizer hints name
    // them; MySQL ignores a hint while its index is missing.
    const tokenIndex = kinds
      ? indexHint(MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX.name)
      : forceIndex(MARKET_DEPTH_TOKEN_ACTIVITY_INDEX.name);
    const scopes: MarketEventScope[] = [
      ['token_events', 'e.token_id=:tokenId', tokenIndex]
    ];
    if (selection.slugs?.length)
      scopes.push(...collectionLevelScopes(selection, kinds, tokenIndex));
    return scopes;
  }
  if (splitByWalletRole)
    return [
      ['maker_events', 'e.maker IN (:wallets)'],
      ['taker_events', 'e.taker IN (:wallets)']
    ];
  return [];
}

export class NftMarketActivityService extends LazyDbAccessCompatibleService {
  constructor(
    supplyDb: () => SqlExecutor,
    private readonly now: () => Date = () => new Date()
  ) {
    super(supplyDb);
  }

  private async transactionEvents(
    selection: ActivitySelection,
    ctx: RequestContext
  ): Promise<ApiNftActivityEvent[]> {
    const type = transactionTypePredicate(selection.filter);
    if (!type) return [];
    const eventKey =
      "SHA2(CONCAT_WS(':',t.transaction,t.from_address,t.to_address,t.contract,CAST(t.token_id AS CHAR)),256)";
    const conditions = ['t.contract IN (:contracts)', `(${type})`];
    if (selection.tokenId) conditions.push('t.token_id=:tokenId');
    if (selection.walletRequested) {
      if (selection.filter === 'purchases')
        conditions.push('t.to_address IN (:wallets)');
      else if (selection.filter === 'sales' || selection.filter === 'burns')
        conditions.push('t.from_address IN (:wallets)');
      else
        conditions.push(
          '(t.from_address IN (:wallets) OR t.to_address IN (:wallets))'
        );
    }
    if (selection.cursor)
      conditions.push(
        `(t.transaction_date < :beforeAt OR (t.transaction_date=:beforeAt AND CONCAT('t:',${eventKey}) < :beforeId))`
      );
    const timer = 'NftMarketActivityService->transactionEvents';
    ctx.timer?.start(timer);
    const rows = await this.db
      .execute<TransactionRow>(
        `SELECT t.*, CAST(t.token_id AS CHAR) AS exact_token_id, ${eventKey} AS event_key,
          t.transaction_date AS occurred_at, from_ens.display AS from_display, to_ens.display AS to_display
       FROM ${TRANSACTIONS_TABLE} t
       LEFT JOIN ${ENS_TABLE} from_ens ON from_ens.wallet=t.from_address
       LEFT JOIN ${ENS_TABLE} to_ens ON to_ens.wallet=t.to_address
       WHERE ${conditions.join(' AND ')}
       ORDER BY t.transaction_date DESC, event_key DESC LIMIT :rowLimit`,
        this.queryParams(selection),
        { forcePool: DbPoolName.READ, wrappedConnection: ctx.connection }
      )
      .finally(() => ctx.timer?.stop(timer));
    return rows.map(transactionToActivity);
  }

  private async marketEvents(
    selection: ActivitySelection,
    ctx: RequestContext
  ): Promise<ApiNftActivityEvent[]> {
    const kinds = selectedMarketKinds(selection.filter);
    if (kinds?.length === 0) return [];
    const splitByWalletRole =
      selection.filter === 'cancellations' &&
      !selection.tokenId &&
      selection.contracts.length === 1 &&
      selection.wallets.length === 1;
    const date = 'e.occurred_at';
    // Older order-book events are purged; the few kept for live orders would
    // otherwise appear before the reported market history start.
    const conditions = [
      "e.chain_id='1'",
      'e.contract IN (:contracts)',
      'LOWER(e.kind) NOT IN (:chainKinds)',
      `${date} >= :historyCutoff`
    ];
    if (selection.walletRequested && !splitByWalletRole)
      conditions.push('(e.maker IN (:wallets) OR e.taker IN (:wallets))');
    if (kinds) conditions.push('LOWER(e.kind) IN (:kinds)');
    if (selection.cursor)
      conditions.push(
        `(${date} < :beforeAt OR (${date}=:beforeAt AND CONCAT('m:',e.event_id) < :beforeId))`
      );
    const columns = `e.event_id, e.kind, e.source, e.source_evidence, e.contract,
          e.token_id, e.collection_slug, e.quantity, e.maker, e.taker,
          e.price_decimal, e.currency_contract, e.currency_symbol, e.currency_decimals,
          e.order_id, e.transaction_hash, e.provider_at, e.observed_at, e.occurred_at`;
    const candidateQuery = (scope: string, index = NO_INDEX_CHOICE) =>
      `SELECT ${index.select}e.event_id, e.occurred_at FROM ${MARKET_DEPTH_EVENTS_TABLE} e${index.table}
       WHERE ${conditions.join(' AND ')} AND ${scope}
       ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT :rowLimit`;
    const scopes = marketEventScopes(selection, kinds, splitByWalletRole);
    // Apply all filters before each branch limit. The same event can match
    // both wallet roles, so deduplicate their IDs before the final limit.
    const branches = scopes
      .map(
        ([name, predicate, index]) =>
          `${name} AS (${candidateQuery(predicate, index)})`
      )
      .join(', ');
    const union = splitByWalletRole ? ' UNION DISTINCT ' : ' UNION ALL ';
    const candidateIds = scopes
      .map(([name]) => `SELECT event_id, occurred_at FROM ${name}`)
      .join(union);
    const sql = scopes.length
      ? `WITH ${branches},
         selected_events AS (
           ${candidateIds}
           ORDER BY occurred_at DESC, event_id DESC LIMIT :rowLimit
         )
         SELECT ${columns} FROM selected_events selected
         INNER JOIN ${MARKET_DEPTH_EVENTS_TABLE} e ON e.event_id=selected.event_id
         ORDER BY selected.occurred_at DESC, selected.event_id DESC`
      : `SELECT ${columns} FROM ${MARKET_DEPTH_EVENTS_TABLE} e
         WHERE ${conditions.join(' AND ')}
         ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT :rowLimit`;
    const timer = 'NftMarketActivityService->marketEvents';
    ctx.timer?.start(timer);
    const rows = await this.db
      .execute<MarketEventRow>(
        sql,
        {
          ...this.queryParams(selection),
          ...kindParams(kinds),
          kinds,
          chainKinds: CHAIN_MARKET_KINDS
        },
        { forcePool: DbPoolName.READ, wrappedConnection: ctx.connection }
      )
      .finally(() => ctx.timer?.stop(timer));
    return rows.map(marketEventToActivity);
  }

  private queryParams(selection: ActivitySelection) {
    return {
      contracts: selection.contracts,
      tokenId: selection.tokenId ?? null,
      wallets: selection.wallets,
      slugs: selection.slugs ?? [],
      rowLimit: selection.limit + 1,
      beforeAt: selection.cursor ? new Date(selection.cursor.at) : null,
      beforeId: selection.cursor?.id ?? null,
      historyCutoff: selection.historyCutoff,
      zero: NULL_ADDRESS,
      dead: NULL_ADDRESS_DEAD,
      manifold: MANIFOLD
    };
  }

  private async historyStartedAt(
    contracts: readonly string[],
    historyCutoff: Date,
    ctx: RequestContext
  ): Promise<Date | null> {
    // Match the (chain_id, contract, observed_at) index. MIN over several
    // partitions can scan the entire retained history on every feed request.
    const timer = 'NftMarketActivityService->historyStartedAt';
    ctx.timer?.start(timer);
    const firstEvents = await Promise.all(
      contracts.map((contract) =>
        this.db.oneOrNull<{ started_at: Date }>(
          `SELECT observed_at AS started_at FROM ${MARKET_DEPTH_EVENTS_TABLE}
         WHERE chain_id='1' AND contract=:contract
         ORDER BY observed_at ASC LIMIT 1`,
          { contract },
          { forcePool: DbPoolName.READ, wrappedConnection: ctx.connection }
        )
      )
    ).finally(() => ctx.timer?.stop(timer));
    const earliest = firstEvents.reduce<Date | null>((earliest, event) => {
      if (!event) return earliest;
      const at = new Date(event.started_at);
      return earliest === null || at < earliest ? at : earliest;
    }, null);
    // History older than the retention window is no longer complete.
    return earliest !== null && earliest < historyCutoff
      ? historyCutoff
      : earliest;
  }

  async getActivity(
    query: GetNftMarketActivityQuery,
    ctx: RequestContext = {}
  ): Promise<ApiNftActivityPage> {
    const contracts = query.contract
      ? Array.from(
          new Set(
            query.contract
              .split(',')
              .map((contract) => contract.trim().toLowerCase())
          )
        )
      : MARKET_CONTRACTS;
    if (
      contracts.length > 4 ||
      contracts.some((contract) => !MARKET_CONTRACTS.includes(contract))
    ) {
      throw new BadRequestException('Unsupported market collection');
    }
    const walletInputs = query.wallet?.split(',') ?? [];
    if (walletInputs.length > 30)
      throw new BadRequestException('Use at most 30 wallets');
    const wallets = query.wallet
      ? (await resolveEns(query.wallet))
          .map((wallet) => wallet.toLowerCase())
          .filter((wallet) => ADDRESS.test(wallet))
      : [];
    const filter = query.filter ?? 'all';
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({ contracts, tokenId: query.token_id, wallets, filter })
      )
      .digest('hex');
    const cursor = query.cursor
      ? decodeMarketCursor<ActivityCursor>(query.cursor)
      : null;
    if (
      cursor &&
      (cursor.v !== 1 ||
        cursor.fingerprint !== fingerprint ||
        typeof cursor.at !== 'string' ||
        !Number.isFinite(Date.parse(cursor.at)) ||
        typeof cursor.id !== 'string' ||
        !/^[tm]:[a-f0-9]{64}$/.test(cursor.id))
    ) {
      throw new BadRequestException(
        'Invalid activity cursor for these filters'
      );
    }
    let slugs: string[] | undefined;
    if (query.token_id) {
      const token = await marketDepthApiDb.getToken(
        contracts[0],
        query.token_id
      );
      slugs = (await marketDepthApiDb.getActivityPartitions(token, ctx)).map(
        (partition) => partition.collection_slug
      );
    }
    const selection: ActivitySelection = {
      contracts,
      tokenId: query.token_id,
      wallets,
      walletRequested: Boolean(query.wallet),
      slugs,
      filter,
      limit: query.page_size ?? 50,
      cursor,
      historyCutoff: marketDepthEventRetentionCutoff(this.now())
    };
    if (query.wallet && wallets.length === 0)
      return {
        data: [],
        next: null,
        market_history_started_at: null,
        notes: ACTIVITY_NOTES
      };
    const [transactions, market, history] = await Promise.all([
      this.transactionEvents(selection, ctx),
      this.marketEvents(selection, ctx),
      this.historyStartedAt(contracts, selection.historyCutoff, ctx)
    ]);
    const merged = [...transactions, ...market].sort(compareActivity);
    const data = merged.slice(0, selection.limit);
    const last = data.at(-1);
    return {
      data,
      next:
        merged.length > selection.limit && last
          ? encodeMarketCursor({
              v: 1,
              fingerprint,
              at: last.occurred_at.toISOString(),
              id: last.event_id
            })
          : null,
      market_history_started_at: history,
      notes: ACTIVITY_NOTES
    };
  }
}

export const nftMarketActivityService = new NftMarketActivityService(
  dbSupplier
);
