import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { ChainIdentity } from '@/chain-gateway/chain-gateway.types';
import {
  CHAIN_DECISIONS_TABLE,
  CHAIN_ENTRIES_TABLE,
  CHAIN_GROUPS_TABLE,
  CHAIN_WAVES_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITIONS_TABLE,
  IDENTITIES_TABLE,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  USER_GROUPS_TABLE
} from '@/constants';
import { DbQueryOptions } from '@/db-query.options';
import { forEachConcurrent } from '@/for-each-concurrent';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import {
  expectedChainNetwork,
  IMPORTED_ORIGIN,
  isMissingTableError,
  NATIVE_ORIGIN
} from '@/waves-chain-index/waves-chain-mapping';
import {
  chainIdOf,
  legacyUuidOfGroupId
} from '@/waves-chain-mirror/waves-chain-mirror.ids';
import {
  identityMirrorReadySql,
  WavesIndexNetworkGate
} from './chain-id.gates';

/** The 6529 chain objects that have both a chain id and a 6529.io id. */
export type ChainKind = 'wave' | 'group' | 'entry' | 'competition' | 'identity';

export const CHAIN_KINDS: readonly ChainKind[] = [
  'wave',
  'group',
  'entry',
  'competition',
  'identity'
];

/** How far a merged identity is followed to the one it was merged into. */
const MAX_MERGE_HOPS = 8;

/**
 * Of a call's principals whose profile has no identity row, how many the
 * chain is asked about, and how many of those at once. The rest keep their
 * mapped profile.
 */
const MAX_UNWRITTEN_ASKED = 25;
const UNWRITTEN_ASK_CONCURRENCY = 5;
/** Gateway reads per call, merge hops included; past it the mapping stands. */
const MAX_GATEWAY_READS = 50;

type Gateway = Pick<
  typeof identityReadsGatewayClient,
  'getIdentityByPrincipal' | 'lastSeenNetwork'
>;

export interface ChainIdResolverDeps {
  /** The chain's network id the waves-side tables must be of, or null. */
  readonly wavesNetwork: () => string | null;
  /** Whether the waves-side tables count (WavesIndexNetworkGate). */
  readonly wavesIndex?: WavesIndexNetworkGate;
  /** The chain's network id the identity tables must be of, or null. */
  readonly identityNetwork: () => string | null;
  /** Asked only for a principal whose profile has no identity row. */
  readonly gateway: () => Gateway;
}

const defaultDeps: ChainIdResolverDeps = {
  wavesNetwork: () => expectedChainNetwork(),
  identityNetwork: () =>
    expectedChainNetwork() ??
    identityReadsGatewayClient.lastSeenNetwork()?.trim().toLowerCase() ??
    null,
  gateway: () => identityReadsGatewayClient
};

/** The given ids by their lookup form; several spellings may share one. */
class IdsByKey {
  private readonly byKey = new Map<string, string[]>();

  constructor(ids: readonly string[], key: (id: string) => string | null) {
    for (const id of ids) {
      const k = key(id);
      if (k === null) continue;
      const given = this.byKey.get(k);
      if (!given) this.byKey.set(k, [id]);
      else if (!given.includes(id)) given.push(id);
    }
  }

  get keys(): string[] {
    return Array.from(this.byKey.keys());
  }

  given(key: string): readonly string[] {
    return this.byKey.get(key) ?? [];
  }
}

const lower = (id: string) => id.trim().toLowerCase() || null;

/** A 6529.io id that isn't a chain id, in its lookup form. */
const legacySiteKey = (id: string) => (chainIdOf(id) ? null : lower(id));

/**
 * Translates between an object's chain id (`0x` + 64 hex digits) and its
 * 6529.io id, by the chain mirror's id rules
 * (src/waves-chain-mirror/waves-chain-mirror.ids.ts). Each call is one
 * indexed query, rarely two; ids it doesn't know are left out of the map.
 *
 * - Keys: toSiteIds' are the chain ids in lowercase; toChainIds' are the
 *   site ids as given. Values: site ids as 6529.io stores them; chain ids
 *   in lowercase.
 * - The waves-side tables (chain_waves, chain_groups, chain_decisions,
 *   chain_entries) count while the index's state row is there and, when
 *   WAVES_SETTLEMENT_NETWORK_ID is set, of that network
 *   (WavesIndexNetworkGate); a full read isn't needed. A legacy id counts
 *   only on a row the import made (origin `legacy`). An object they don't
 *   name is unknown: its id is left out, never guessed.
 * - identity_chain_principals counts once the identity mirror has listed
 *   its placeholders on the expected network (as mirroredNetwork does).
 * - A wave, entry or group made on the chain has its chain id as its
 *   6529.io id, so toChainIds gives such an id back as it is.
 * - A competition's 6529.io id: an imported decision's own id, or the
 *   competition whose row carries the chain id (one made on the chain,
 *   stored under its UUIDv5), which needs no index.
 * - A principal merged into another resolves to the identity it was merged
 *   into, as a consolidated wallet does; a closed one is unknown. When the
 *   chain can't be asked, the mapped profile stands (it has no identity
 *   row, so it reads as no identity).
 * - A group chain id that more than one 6529.io group derives
 *   (legacyUuidOfGroupId) is unknown, as the mirror's importedGroupId
 *   treats it; such groups get no chain id either.
 */
export class ChainIdResolver extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(this.constructor.name);
  private readonly wavesIndex: WavesIndexNetworkGate;

  constructor(
    db: () => SqlExecutor = dbSupplier,
    private readonly deps: ChainIdResolverDeps = defaultDeps
  ) {
    super(db);
    this.wavesIndex = deps.wavesIndex ?? new WavesIndexNetworkGate();
  }

  /** Chain id -> 6529.io id, for the chain ids the tables know. */
  async toSiteIds(
    kind: ChainKind,
    chainIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const ids = distinctChainIds(chainIds);
    if (!ids.length) return new Map();
    return this.timed(ctx, `toSiteIds(${kind})`, () => {
      switch (kind) {
        case 'wave':
          return this.waveSiteIds(ids, ctx);
        case 'entry':
          return this.entrySiteIds(ids, ctx);
        case 'group':
          return this.groupSiteIds(ids, ctx);
        case 'competition':
          return this.competitionSiteIds(ids, ctx);
        case 'identity':
          return this.identitySiteIds(ids, ctx);
      }
    });
  }

  /** 6529.io id -> chain id, for the objects on the chain. */
  async toChainIds(
    kind: ChainKind,
    siteIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const ids = siteIds.filter(
      (id) => typeof id === 'string' && id.trim() !== ''
    );
    if (!ids.length) return new Map();
    return this.timed(ctx, `toChainIds(${kind})`, () => {
      switch (kind) {
        case 'wave':
          return this.waveOrEntryChainIds(
            CHAIN_WAVES_TABLE,
            'wave_id',
            ids,
            ctx
          );
        case 'entry':
          return this.waveOrEntryChainIds(
            CHAIN_ENTRIES_TABLE,
            'entry_id',
            ids,
            ctx
          );
        case 'group':
          return this.groupChainIds(ids, ctx);
        case 'competition':
          return this.competitionChainIds(ids, ctx);
        case 'identity':
          return this.identityChainIds(ids, ctx);
      }
    });
  }

  /**
   * Chain entry id -> `competition_entries.id` of that entry in the given
   * competition (v3 `entry_id`): the entry's drop (entryDropIdOf), then
   * that drop's row in the competition.
   */
  async competitionEntryIds(
    competitionId: string,
    chainEntryIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const ids = distinctChainIds(chainEntryIds);
    if (!ids.length || !competitionId) return new Map();
    return this.timed(ctx, 'competitionEntryIds', async () => {
      if (!(await this.wavesIndexOpen(ctx))) return new Map();
      const rows = await this.read<{ entry_id: string; row_id: string }>(
        `select ce.entry_id, e.id as row_id
           from ${CHAIN_ENTRIES_TABLE} ce
           join ${COMPETITION_ENTRIES_TABLE} e
             on e.competition_id = :competitionId
            and e.drop_id = case
                  when ce.origin = '${IMPORTED_ORIGIN}' and ce.legacy_id is not null
                    then ce.legacy_id
                  else ce.entry_id
                end
          where ce.entry_id in (:ids)`,
        { ids, competitionId },
        ctx
      );
      return new Map(
        rows.map((row) => [row.entry_id.toLowerCase(), row.row_id])
      );
    });
  }

  // ------------------------------------------------------------ waves side

  private async waveSiteIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    if (!(await this.wavesIndexOpen(ctx))) return new Map();
    const rows = await this.read<{
      wave_id: string;
      legacy_id: string | null;
      origin: string;
    }>(
      `select wave_id, legacy_id, origin from ${CHAIN_WAVES_TABLE}
        where wave_id in (:ids)`,
      { ids },
      ctx
    );
    return siteIdsOfRows(
      rows.map((row) => ({
        chainId: row.wave_id,
        legacyId: row.legacy_id,
        origin: row.origin
      }))
    );
  }

  private async entrySiteIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    if (!(await this.wavesIndexOpen(ctx))) return new Map();
    const rows = await this.read<{
      entry_id: string;
      legacy_id: string | null;
      origin: string;
    }>(
      `select entry_id, legacy_id, origin from ${CHAIN_ENTRIES_TABLE}
        where entry_id in (:ids)`,
      { ids },
      ctx
    );
    return siteIdsOfRows(
      rows.map((row) => ({
        chainId: row.entry_id,
        legacyId: row.legacy_id,
        origin: row.origin
      }))
    );
  }

  /**
   * A native wave or drop's chain id is its id; an imported one's is the
   * chain row the import made of it. A legacy id two chain rows claim is
   * left out.
   */
  private async waveOrEntryChainIds(
    table: string,
    idColumn: 'wave_id' | 'entry_id',
    siteIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of siteIds) {
      const chainId = chainIdOf(id);
      if (chainId) out.set(id, chainId);
    }
    const legacy = new IdsByKey(siteIds, legacySiteKey);
    if (!legacy.keys.length || !(await this.wavesIndexOpen(ctx))) return out;
    const rows = await this.read<{ chain_id: string; legacy_id: string }>(
      `select ${idColumn} as chain_id, legacy_id from ${table}
        where legacy_id in (:ids) and origin = '${IMPORTED_ORIGIN}'`,
      { ids: legacy.keys },
      ctx
    );
    for (const [legacyId, chainId] of entriesOf(
      uniqueByKey(
        rows.map((row) => [row.legacy_id.toLowerCase(), row.chain_id])
      )
    )) {
      for (const id of legacy.given(legacyId)) out.set(id, chainId);
    }
    return out;
  }

  /**
   * The competition whose row carries the chain id (one made on the
   * chain, once the mirror has written it; no index needed), else the
   * import row's legacy id. A decision neither names is unknown.
   */
  private async competitionSiteIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const indexed = await this.wavesIndexOpen(ctx);
    const rows = await this.read<{
      chain_id: string;
      site_id: string | null;
      own: number | string;
    }>(
      `select c.chain_id, c.id as site_id, 1 as own
         from ${COMPETITIONS_TABLE} c
        where c.chain_id in (:ids)${
          indexed
            ? `
       union all
       select d.decision_id, d.legacy_id, 0
         from ${CHAIN_DECISIONS_TABLE} d
        where d.decision_id in (:ids) and d.origin = '${IMPORTED_ORIGIN}'
          and d.legacy_id is not null`
            : ''
        }`,
      { ids },
      ctx
    );
    const own = new Map<string, string>();
    const imported = new Map<string, string>();
    for (const row of rows) {
      const chainId = chainIdOf(row.chain_id);
      if (!chainId || !row.site_id) continue;
      (Number(row.own) === 1 ? own : imported).set(chainId, row.site_id);
    }
    const out = new Map<string, string>();
    for (const id of ids) {
      const site = own.get(id) ?? imported.get(id);
      if (site) out.set(id, site);
    }
    return out;
  }

  /**
   * The chain id the mirror wrote on the competition (one made on the
   * chain), else the chain row the import made of it.
   */
  private async competitionChainIds(
    siteIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const given = new IdsByKey(siteIds, lower);
    if (!given.keys.length) return new Map();
    const indexed = await this.wavesIndexOpen(ctx);
    const rows = await this.read<{
      site_id: string;
      chain_id: string;
      own: number | string;
    }>(
      `select c.id as site_id, c.chain_id, 1 as own from ${COMPETITIONS_TABLE} c
        where c.id in (:ids) and c.chain_id is not null${
          indexed
            ? `
       union all
       select d.legacy_id as site_id, d.decision_id as chain_id, 0 as own
         from ${CHAIN_DECISIONS_TABLE} d
        where d.legacy_id in (:ids) and d.origin = '${IMPORTED_ORIGIN}'`
            : ''
        }`,
      { ids: given.keys },
      ctx
    );
    const own = new Map<string, string>();
    const imported: [string, string][] = [];
    for (const row of rows) {
      const chainId = chainIdOf(row.chain_id);
      if (!chainId) continue;
      const key = row.site_id.toLowerCase();
      if (Number(row.own) === 1) own.set(key, chainId);
      else imported.push([key, chainId]);
    }
    const chosen = new Map([
      ...entriesOf(uniqueByKey(imported)),
      ...entriesOf(own)
    ]);
    const out = new Map<string, string>();
    for (const [key, chainId] of entriesOf(chosen)) {
      for (const id of given.given(key)) out.set(id, chainId);
    }
    return out;
  }

  // ---------------------------------------------------------------- groups

  /**
   * A native group's id is its chain id. An imported one is the chain
   * group whose legacy id is the UUID derived from its id, computed here
   * so it doesn't wait for the stored column; the stored column, and the
   * ids given, rule out a UUID more than one group derives.
   */
  private async groupChainIds(
    siteIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of siteIds) {
      const chainId = chainIdOf(id);
      if (chainId) out.set(id, chainId);
    }
    const byUuid = new IdsByKey(siteIds, (id) =>
      chainIdOf(id) ? null : legacyUuidOfGroupId(id)
    );
    if (!byUuid.keys.length || !(await this.wavesIndexOpen(ctx))) return out;
    const rows = await this.read<{ group_id: string; legacy_id: string }>(
      `select cg.group_id, cg.legacy_id from ${CHAIN_GROUPS_TABLE} cg
        where cg.legacy_id in (:uuids) and cg.origin = '${IMPORTED_ORIGIN}'
          and (select count(*) from ${USER_GROUPS_TABLE} g
                where g.chain_legacy_uuid = cg.legacy_id
                  and g.is_direct_message = false) <= 1`,
      { uuids: byUuid.keys },
      ctx
    );
    for (const [uuid, chainId] of entriesOf(
      uniqueByKey(
        rows.map((row) => [row.legacy_id.toLowerCase(), row.group_id])
      )
    )) {
      const sites = byUuid.given(uuid);
      // Group ids compare case-insensitively: two spellings are one group.
      if (new Set(sites.map((id) => id.toLowerCase())).size > 1) continue;
      for (const id of sites) out.set(id, chainId);
    }
    return out;
  }

  /**
   * A native chain group is stored under its chain id. An imported one is
   * the 6529.io group whose stored chain_legacy_uuid is its legacy id,
   * when exactly one group has it.
   */
  private async groupSiteIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    if (!(await this.wavesIndexOpen(ctx))) return new Map();
    const rows = await this.read<{
      group_id: string;
      origin: string;
      site_id: string | null;
    }>(
      `select cg.group_id, cg.origin, g.id as site_id
         from ${CHAIN_GROUPS_TABLE} cg
         left join ${USER_GROUPS_TABLE} g
           on cg.origin = '${IMPORTED_ORIGIN}'
          and g.chain_legacy_uuid = cg.legacy_id
          and g.is_direct_message = false
        where cg.group_id in (:ids)`,
      { ids },
      ctx
    );
    const matches = new Map<string, Set<string>>();
    for (const row of rows) {
      const chainId = row.group_id.toLowerCase();
      const site = row.origin === NATIVE_ORIGIN ? chainId : row.site_id;
      if (site === null) continue;
      const set = matches.get(chainId) ?? new Set<string>();
      set.add(site);
      matches.set(chainId, set);
    }
    const out = new Map<string, string>();
    for (const [chainId, sites] of entriesOf(matches)) {
      if (sites.size === 1) out.set(chainId, sites.values().next().value!);
    }
    return out;
  }

  // ------------------------------------------------------------ identities

  private async identityChainIds(
    siteIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const given = new IdsByKey(siteIds, lower);
    if (!given.keys.length) return new Map();
    const rows = await this.read<{ profile_id: string; principal_id: string }>(
      `select profile_id, principal_id from ${IDENTITY_CHAIN_PRINCIPALS_TABLE}
        where profile_id in (:ids) and ${identityMirrorReadySql()}`,
      { ids: given.keys, ...this.identityGate() },
      ctx
    );
    const out = new Map<string, string>();
    for (const row of rows) {
      const chainId = chainIdOf(row.principal_id);
      if (!chainId) continue;
      for (const id of given.given(row.profile_id.toLowerCase())) {
        out.set(id, chainId);
      }
    }
    return out;
  }

  /**
   * A principal's mapped profile. One whose profile has no identity row
   * may have been merged or closed on the chain (the mirror writes no rows
   * for either): the chain says which. A merged one resolves as the
   * identity it was merged into; a closed one is left out.
   */
  private async identitySiteIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    const rows = await this.principalRows(ids, true, ctx);
    const out = new Map<string, string>();
    const unwritten: string[] = [];
    for (const row of rows) {
      const principal = row.principal_id.toLowerCase();
      out.set(principal, row.profile_id);
      if (!Number(row.written)) unwritten.push(principal);
    }
    if (unwritten.length) {
      await this.resolveUnwritten(unwritten, out, ctx);
    }
    return out;
  }

  private async principalRows(
    ids: string[],
    withWritten: boolean,
    ctx: RequestContext
  ) {
    return this.read<{
      principal_id: string;
      profile_id: string;
      written: number | string;
    }>(
      `select p.principal_id, p.profile_id, ${
        withWritten
          ? `exists (select 1 from ${IDENTITIES_TABLE} i where i.profile_id = p.profile_id)`
          : '1'
      } as written
         from ${IDENTITY_CHAIN_PRINCIPALS_TABLE} p
        where p.principal_id in (:ids) and ${identityMirrorReadySql()}`,
      { ids, ...this.identityGate() },
      ctx
    );
  }

  private async resolveUnwritten(
    principals: string[],
    out: Map<string, string>,
    ctx: RequestContext
  ): Promise<void> {
    if (principals.length > MAX_UNWRITTEN_ASKED) {
      this.logger.warn(
        `[${principals.length} PRINCIPALS HAVE NO IDENTITY ROW] [ASKING THE CHAIN ABOUT ${MAX_UNWRITTEN_ASKED}]`
      );
    }
    const identities = new IdentityLookups(this.deps.gateway());
    const survivors = new Map<string, string>();
    await forEachConcurrent(
      principals.slice(0, MAX_UNWRITTEN_ASKED),
      async (principal) => {
        let fate: IdentityFate;
        try {
          fate = await fateOf(principal, identities);
        } catch (error) {
          // The mapping stands: as good an answer as before the chain moved.
          this.logger.warn(
            `[PRINCIPAL ${principal} HAS NO IDENTITY ROW AND THE CHAIN COULD NOT SAY WHY] ${String(error)}`
          );
          return;
        }
        if (fate.kind === 'closed') out.delete(principal);
        else if (fate.kind === 'merged') survivors.set(principal, fate.into);
      },
      { concurrency: UNWRITTEN_ASK_CONCURRENCY }
    );
    if (!survivors.size) return;
    const rows = await this.principalRows(
      Array.from(new Set(survivors.values())),
      false,
      ctx
    );
    const profiles = new Map(
      rows.map((row) => [row.principal_id.toLowerCase(), row.profile_id])
    );
    for (const [principal, into] of entriesOf(survivors)) {
      const profileId = profiles.get(into);
      if (profileId) out.set(principal, profileId);
      else out.delete(principal);
    }
  }

  // --------------------------------------------------------------- helpers

  /** Whether the waves chain index's tables count (WavesIndexNetworkGate). */
  private wavesIndexOpen(ctx: RequestContext): Promise<boolean> {
    return this.wavesIndex.isOpen(
      this.db,
      normalisedNetwork(this.deps.wavesNetwork()),
      queryOptions(ctx)
    );
  }

  private identityGate(): { identityNetwork: string | null } {
    return { identityNetwork: normalisedNetwork(this.deps.identityNetwork()) };
  }

  /** A read; a chain table that doesn't exist yet reads as no rows. */
  private async read<T>(
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext
  ): Promise<T[]> {
    try {
      return await this.db.execute<T>(sql, params, queryOptions(ctx));
    } catch (error) {
      if (isMissingTableError(error)) return [];
      throw error;
    }
  }

  private async timed<T>(
    ctx: RequestContext,
    name: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const timerName = `${this.constructor.name}->${name}`;
    ctx.timer?.start(timerName);
    try {
      return await fn();
    } finally {
      ctx.timer?.stop(timerName);
    }
  }
}

type IdentityFate =
  | { readonly kind: 'live' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'merged'; readonly into: string };

/**
 * One call's gateway reads: each principal is asked once, and at most
 * MAX_GATEWAY_READS principals in all.
 */
class IdentityLookups {
  private readonly asked = new Map<string, Promise<ChainIdentity | null>>();

  constructor(private readonly gateway: Gateway) {}

  get(principal: string): Promise<ChainIdentity | null> {
    let identity = this.asked.get(principal);
    if (!identity) {
      if (this.asked.size >= MAX_GATEWAY_READS) {
        return Promise.reject(
          new Error(`${MAX_GATEWAY_READS} gateway reads this call`)
        );
      }
      identity = this.gateway.getIdentityByPrincipal(principal);
      this.asked.set(principal, identity);
    }
    return identity;
  }
}

/** What the chain says of a principal: live, closed, or merged into one. */
async function fateOf(
  principal: string,
  identities: IdentityLookups
): Promise<IdentityFate> {
  let current = principal;
  for (let hop = 0; hop <= MAX_MERGE_HOPS; hop++) {
    const identity = await identities.get(current);
    if (!identity) return { kind: 'closed' };
    const into = chainIdOf(identity.mergedInto);
    if (into) {
      current = into;
      continue;
    }
    if (!isActive(identity)) return { kind: 'closed' };
    return current === principal
      ? { kind: 'live' }
      : { kind: 'merged', into: current };
  }
  return { kind: 'closed' };
}

function isActive(identity: ChainIdentity): boolean {
  return (
    identity.wallets.length > 0 &&
    (!identity.status || identity.status.toLowerCase() === 'active')
  );
}

function queryOptions(ctx: RequestContext): DbQueryOptions | undefined {
  return ctx.connection ? { wrappedConnection: ctx.connection } : undefined;
}

function normalisedNetwork(network: string | null): string | null {
  return network?.trim().toLowerCase() || null;
}

/** The distinct chain ids among `ids`, in lowercase; anything else dropped. */
export function distinctChainIds(ids: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const id of ids) {
    const chainId = chainIdOf(id);
    if (chainId) out.add(chainId);
  }
  return Array.from(out);
}

/** A map's entries as an array (the build targets ES5). */
function entriesOf<K, V>(map: Map<K, V>): [K, V][] {
  return Array.from(map.entries());
}

/** key -> value for the keys with exactly one distinct value. */
function uniqueByKey(pairs: readonly [string, string][]): Map<string, string> {
  const values = new Map<string, Set<string>>();
  for (const [key, value] of pairs) {
    const v = value.toLowerCase();
    const set = values.get(key) ?? new Set<string>();
    set.add(v);
    values.set(key, set);
  }
  const out = new Map<string, string>();
  for (const [key, set] of entriesOf(values)) {
    if (set.size === 1) out.set(key, set.values().next().value!);
  }
  return out;
}

/**
 * Chain rows to chain id -> 6529.io id: an imported row's legacy id, a
 * native one's own chain id.
 */
function siteIdsOfRows(
  rows: readonly {
    chainId: string;
    legacyId: string | null;
    origin: string;
  }[]
): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) {
    const chainId = row.chainId.toLowerCase();
    if (row.origin === IMPORTED_ORIGIN && row.legacyId) {
      out.set(chainId, row.legacyId.toLowerCase());
    } else if (row.origin === NATIVE_ORIGIN) {
      out.set(chainId, chainId);
    }
  }
  return out;
}

export const chainIdResolver = new ChainIdResolver();
