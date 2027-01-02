import { CustomApiCompliantException } from '@/exceptions';
import { DB_TEXT_COLLATION } from '@/db/db-collation';
import { inSequence } from '@/db/in-sequence';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '../sql-executor';
import { IdentityEntity } from '../entities/IIdentity';
import {
  ADDRESS_CONSOLIDATION_KEY,
  CONSOLIDATED_WALLETS_TDH_TABLE,
  DROP_BOOSTS_TABLE,
  DROPS_TABLE,
  ENS_TABLE,
  IDENTITIES_TABLE,
  MEMES_PREVOTE_ARTIST_PROFILES_TABLE,
  PROFILES_ARCHIVE_TABLE,
  PROFILES_TABLE,
  CHAIN_TDH_CARD,
  CHAIN_TDH_GROUP,
  CHAIN_TDH_WALLET,
  CHAIN_TDH_DAY,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  UUID_REGEX,
  WALLET_REGEX,
  WALLETS_TDH_TABLE,
  WAVES_TABLE,
  MEME_COLLABORATION_INVITATIONS_TABLE
} from '@/constants';
import { Profile, ProfileClassification } from '../entities/IProfile';
import { AddressConsolidationKey } from '../entities/IAddressConsolidationKey';
import { randomUUID } from 'crypto';
import { RequestContext } from '../request.context';
import { Timer } from '../time';
import { Wallet } from '../entities/IWallet';
import { collections } from '../collections';
import { env } from '../env';
import { DropType } from '../entities/IDrop';
import { appFeatures } from '../app-features';
import { nativeMainStageEntriesSource } from '@/competitions/competition-main-stage.repository';
import { legacyTypedDropsSql } from '@/competitions/legacy-typed-drops';
import { DbPoolName } from '@/db-query.options';
import {
  chunkSqlInListValues,
  querySqlInListChunks,
  SQL_IN_LIST_CHUNK_BYTES,
  SQL_IN_LIST_PAGE_VALUES
} from '@/db/sql-in-list-chunks';
import {
  isLegacyCompetitionGetFacadeScope,
  legacyGetView,
  withoutLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import {
  normalizeWaveVotingCreditNfts,
  waveVotingCreditNftKey
} from '@/waves/wave-voting-credit-nfts';

import {
  chainIdResolver,
  ChainIdResolver
} from '@/chain-ids/chain-id.resolver';
import { chainIdOf } from '@/waves-chain-mirror/waves-chain-mirror.ids';
import {
  addressIdentityId,
  addressIdentityIdsFrom,
  pickAddressIdentityId
} from '@/identities/address-identity-id';

const mysql = require('mysql');

/** Addresses per statement when giving address-only identities. */
const ADDRESS_ONLY_CHUNK = 40;
/** Derived candidates checked per address and round. */
const ADDRESS_ID_CANDIDATES = 4;

/**
 * Escapes the characters `like` reads as wildcards, so the text matches
 * itself: a handle can hold `_`, and `___` would otherwise match every row.
 */
function asLiteralLikeText(text: string): string {
  return text.replace(/[\\%_]/g, String.raw`\$&`);
}

/**
 * What GET /identities narrows a text search by. `groupSql` is the
 * membership SQL of the group to keep, as the user groups service builds
 * it; null means no group filter.
 */
export interface IdentityTextSearchFilters {
  readonly groupSql: { sql: string; params: Record<string, unknown> } | null;
  readonly classification: ProfileClassification | null;
  readonly subclassification: string | null;
}

export interface WaveMentionSearchCandidate {
  readonly id: string;
  readonly handle: string;
  readonly display: string | null;
  readonly pfp: string | null;
  readonly level_raw: number;
}

/**
 * The main stage wave's drops of one type by the profiles in :profileIds.
 * Only drop_type needs the legacy compatibility projection: inside the
 * legacy GET facade it comes from base tables with the view's rows (see
 * legacyTypedDropsSql), because reading the view defeats the index.
 * Call it before entering withoutLegacyCompetitionGetFacade (it reads the
 * caller's scope), and run the SQL inside it so the base tables are not
 * rewritten.
 */
function mainStageTypedDropsSql(
  dropType: DropType.PARTICIPATORY | DropType.WINNER,
  legacyFacade: boolean
): string {
  return legacyFacade
    ? legacyTypedDropsSql(dropType, {
        profileIds: ':profileIds',
        waveId: ':mainStageWaveId'
      })
    : `select author_id as profile_id, id as drop_id from ${DROPS_TABLE}
      where author_id in (:profileIds) and wave_id = :mainStageWaveId
        and drop_type = '${dropType}'`;
}

function groupDropIdsByProfile(
  rows: { profile_id: string; drop_id: string }[]
): Record<string, string[]> {
  return rows.reduce(
    (acc, it) => {
      if (!acc[it.profile_id]) {
        acc[it.profile_id] = [];
      }
      acc[it.profile_id].push(it.drop_id);
      return acc;
    },
    {} as Record<string, string[]>
  );
}

export class IdentitiesDb extends LazyDbAccessCompatibleService {
  constructor(
    supplyDb: () => SqlExecutor,
    private readonly chainIds?: Pick<ChainIdResolver, 'toSiteIds'>
  ) {
    super(supplyDb);
  }

  /**
   * The resolver given, else the shared one, read when it is used: an
   * import cycle could leave the shared one undefined while this is built.
   */
  private get chainIdLookup(): Pick<ChainIdResolver, 'toSiteIds'> {
    return this.chainIds ?? chainIdResolver;
  }

  async getEverythingRelatedToIdentitiesByAddresses(
    addresses: string[],
    connection: ConnectionWrapper<any>
  ): Promise<
    Record<
      string,
      {
        consolidations: AddressConsolidationKey[];
        identity: IdentityEntity;
        profile: Profile | null;
      }
    >
  > {
    if (!addresses.length) {
      return {};
    }
    const consolidations = await this.db.execute<AddressConsolidationKey>(
      `
      select * from ${ADDRESS_CONSOLIDATION_KEY} where address in (:addresses)
    `,
      { addresses },
      { wrappedConnection: connection }
    );
    const identities = await this.db.execute<IdentityEntity>(
      `select * from ${IDENTITIES_TABLE} identity where identity.consolidation_key in (
      select distinct i.consolidation_key from ${ADDRESS_CONSOLIDATION_KEY} a join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key where a.address in (:addresses)
      )`,
      { addresses },
      { wrappedConnection: connection }
    );
    const profiles = await this.db.execute<Profile>(
      `select p.* from ${PROFILES_TABLE} p where p.external_id in (
      select distinct i.profile_id from ${ADDRESS_CONSOLIDATION_KEY} a join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key where a.address in (:addresses) and i.handle is not null
      )`,
      { addresses },
      { wrappedConnection: connection }
    );
    return addresses.reduce(
      (acc, address) => {
        const consolidationKeys = consolidations.filter(
          (consolidation) => consolidation.address === address
        );
        if (consolidationKeys.length > 0) {
          const consolidationKey = consolidationKeys[0].consolidation_key;
          const identity = identities.find(
            (i) => i.consolidation_key === consolidationKey
          );
          if (!identity) {
            return acc;
          }
          const profile =
            profiles.find((p) => p.external_id === identity.profile_id) ?? null;
          acc[address] = {
            consolidations: consolidationKeys,
            identity,
            profile
          };
        }
        return acc;
      },
      {} as Record<
        string,
        {
          consolidations: AddressConsolidationKey[];
          identity: IdentityEntity;
          profile: Profile | null;
        }
      >
    );
  }

  public async insertIdentity(
    identityEntity: IdentityEntity,
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `
        insert into ${IDENTITIES_TABLE} (consolidation_key,
                                         profile_id,
                                         primary_address,
                                         handle,
                                         normalised_handle,
                                         tdh,
                                         rep,
                                         cic,
                                         level_raw,
                                         pfp,
                                         banner1,
                                         banner2,
                                         classification,
                                         sub_classification,
                                         xtdh,
                                         produced_xtdh,
                                         granted_xtdh)
        values (:consolidation_key,
                :profile_id,
                :primary_address,
                :handle,
                :normalised_handle,
                :tdh,
                :rep,
                :cic,
                :level_raw,
                :pfp,
                :banner1,
                :banner2,
                :classification,
                :sub_classification,
                :xtdh,
                :produced_xtdh,
                :granted_xtdh)
    `,
      identityEntity,
      { wrappedConnection: connection }
    );
    for (const address of identityEntity.consolidation_key.split('-')) {
      await this.db.execute(
        `
          insert into ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key)
          values (:address, :consolidation_key) on duplicate key update consolidation_key = :consolidation_key
        `,
        { address, consolidation_key: identityEntity.consolidation_key },
        { wrappedConnection: connection }
      );
    }
  }

  /**
   * The ids of these that an identities row or a profile already holds
   * (identities.profile_id, profiles.external_id), lowercase: a new
   * address-only id must be none of them (pickAddressIdentityId).
   */
  public async takenProfileIds(
    ids: readonly string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Set<string>> {
    const wanted = Array.from(new Set(ids.map((it) => it.toLowerCase())));
    if (!wanted.length) return new Set();
    const rows = await this.db.execute<{ id: string }>(
      `select profile_id as id from ${IDENTITIES_TABLE} where profile_id in (:ids)
       union
       select external_id as id from ${PROFILES_TABLE} where external_id in (:ids)`,
      { ids: wanted },
      connection ? { wrappedConnection: connection } : undefined
    );
    return new Set(rows.map((it) => it.id.toLowerCase()));
  }

  /**
   * Identities rows for listed addresses that hold none, as 6529.io's group
   * create gives them, and a profile id for an address's own row (its key
   * the address) that has none: never a second row for an address.
   * - From switch-on, as of `idTimeMillis` (a chain writer passes the block
   *   time of the event that lists the addresses, the API the wall time), an
   *   address's id is its derived one: the first that no identities row or
   *   profile holds (address-identity-id.ts). Before it, a random one.
   * - Addresses are lowercased. One mapped to another row (an identity of
   *   several wallets) is left as it is.
   * - A row or mapping another writer made first is left as it is. Rows are
   *   written in address order, so two writers listing the same addresses
   *   lock them in the same order.
   * Returns each address's profile id as it now stands, read with a lock so
   * a row another writer committed meanwhile is seen; an address whose row
   * has no id (one mapped to another row) is absent.
   */
  public async insertIdentitiesOnAddressesOnly(
    addresses: readonly string[],
    connection: ConnectionWrapper<any>,
    idTimeMillis: number
  ): Promise<Map<string, string>> {
    const wanted = collections
      .distinct(addresses.map((it) => it.toLowerCase()))
      .sort((a, b) => (a < b ? -1 : Number(a > b)));
    const out = new Map<string, string>();
    for (let i = 0; i < wanted.length; i += ADDRESS_ONLY_CHUNK) {
      const chunk = wanted.slice(i, i + ADDRESS_ONLY_CHUNK);
      const ids = await this.insertAddressOnlyChunk(
        chunk,
        connection,
        idTimeMillis
      );
      ids.forEach((id, address) => out.set(address, id));
    }
    return out;
  }

  private async insertAddressOnlyChunk(
    addresses: readonly string[],
    connection: ConnectionWrapper<any>,
    idTimeMillis: number
  ): Promise<Map<string, string>> {
    const opts = { wrappedConnection: connection };
    const own = new Map<string, string | null>(
      (
        await this.db.execute<{
          consolidation_key: string;
          profile_id: string | null;
        }>(
          `select consolidation_key, profile_id from ${IDENTITIES_TABLE}
            where consolidation_key in (:addresses)`,
          { addresses },
          opts
        )
      ).map((it) => [it.consolidation_key.toLowerCase(), it.profile_id])
    );
    const mappedTo = new Map<string, string>(
      (
        await this.db.execute<{ address: string; consolidation_key: string }>(
          `select address, consolidation_key from ${ADDRESS_CONSOLIDATION_KEY}
            where address in (:addresses)`,
          { addresses },
          opts
        )
      ).map((it) => [
        it.address.toLowerCase(),
        it.consolidation_key.toLowerCase()
      ])
    );
    const ours = addresses.filter((address) => {
      const key = mappedTo.get(address);
      return key === undefined || key === address;
    });
    const inserts = ours.filter((address) => !own.has(address));
    const updates = ours.filter(
      (address) => own.has(address) && !own.get(address)
    );
    const ids = await this.addressOnlyIds(
      [...inserts, ...updates],
      connection,
      idTimeMillis
    );
    if (inserts.length) {
      // A row another writer made first stays as it is.
      await this.db.execute(
        `insert into ${IDENTITIES_TABLE}
           (profile_id, consolidation_key, primary_address, tdh, rep, cic, level_raw)
         values ${inserts
           .map(
             (address) =>
               `(${mysql.escape(ids.get(address))}, ${mysql.escape(
                 address
               )}, ${mysql.escape(address)}, 0, 0, 0, 0)`
           )
           .join(', ')}
         on duplicate key update consolidation_key = consolidation_key`,
        undefined,
        opts
      );
    }
    if (updates.length) {
      // Only a row still without an id: one another writer gave an id keeps it.
      await this.db.execute(
        `update ${IDENTITIES_TABLE}
            set profile_id = case consolidation_key ${updates
              .map(
                (address) =>
                  `when ${mysql.escape(address)} then ${mysql.escape(
                    ids.get(address)
                  )}`
              )
              .join(' ')} end
          where consolidation_key in (:updates) and profile_id is null`,
        { updates },
        opts
      );
    }
    const unmapped = ours.filter((address) => !mappedTo.has(address));
    if (unmapped.length) {
      // Only to a row under the address's own key: an insert left out (its
      // address another row's primary) maps nothing.
      await this.db.execute(
        `insert into ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key)
         select consolidation_key, consolidation_key from ${IDENTITIES_TABLE}
          where consolidation_key in (:unmapped)
         on duplicate key update consolidation_key = ${ADDRESS_CONSOLIDATION_KEY}.consolidation_key`,
        { unmapped },
        opts
      );
    }
    if (inserts.length) {
      // A row this call made that no mapping points to (another writer
      // mapped its address elsewhere after the reads above) goes again.
      await this.db.execute(
        `delete from ${IDENTITIES_TABLE}
          where (consolidation_key, profile_id) in (${inserts
            .map(
              (address) =>
                `(${mysql.escape(address)}, ${mysql.escape(ids.get(address))})`
            )
            .join(', ')})
            and not exists (
              select 1 from ${ADDRESS_CONSOLIDATION_KEY} a
               where a.consolidation_key = ${IDENTITIES_TABLE}.consolidation_key)`,
        undefined,
        opts
      );
    }
    const rows = await this.db.execute<{
      address: string;
      profile_id: string | null;
    }>(
      `select a.address, i.profile_id
         from ${ADDRESS_CONSOLIDATION_KEY} a
         join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key
        where a.address in (:addresses)
        lock in share mode`,
      { addresses },
      opts
    );
    return new Map(
      rows
        .filter((it) => !!it.profile_id)
        .map((it) => [it.address.toLowerCase(), it.profile_id!])
    );
  }

  /**
   * A new profile id for each address: from switch-on (as of
   * `idTimeMillis`) its derived one, the first candidate no identities row
   * or profile holds and no other address here takes; before it, a random
   * one.
   */
  private async addressOnlyIds(
    addresses: readonly string[],
    connection: ConnectionWrapper<any>,
    idTimeMillis: number
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!addressIdentityIdsFrom(idTimeMillis)) {
      addresses.forEach((address) => out.set(address, randomUUID()));
      return out;
    }
    const held = new Set<string>();
    const chosen = new Set<string>();
    const window = (address: string, from: number) =>
      Array.from({ length: ADDRESS_ID_CANDIDATES }, (_, i) =>
        addressIdentityId(address, from + i)
      );
    let open = [...addresses];
    // A few candidates at a time; more only for an address whose candidates
    // are all held.
    for (let from = 0; open.length; from += ADDRESS_ID_CANDIDATES) {
      const taken = await this.takenProfileIds(
        open.flatMap((address) => window(address, from)),
        connection
      );
      taken.forEach((id) => held.add(id));
      const isTaken = (id: string) => held.has(id) || chosen.has(id);
      const next: string[] = [];
      for (const address of open) {
        if (window(address, from).every(isTaken)) {
          next.push(address);
          continue;
        }
        const id = pickAddressIdentityId(address, isTaken);
        chosen.add(id);
        out.set(address, id);
      }
      open = next;
    }
    return out;
  }

  async updateIdentityProfile(
    consolidationKey: string,
    profile: {
      profile_id: string;
      handle: string;
      classification: ProfileClassification | null;
      normalised_handle: string;
      sub_classification: string | null;
      banner1: string | null;
      banner2: string | null;
      pfp: string | null;
    },
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `
      update ${IDENTITIES_TABLE} 
      set profile_id = :profile_id,
          handle = :handle,
          banner2 = :banner2,
          classification = :classification,
          normalised_handle = :normalised_handle,
          sub_classification = :sub_classification,
          banner1 = :banner1,
          pfp = :pfp
      where consolidation_key = :consolidationKey
    `,
      { consolidationKey, ...profile },
      { wrappedConnection: connection }
    );
  }

  async deleteAddressConsolidations(
    addresses: string[],
    connection: ConnectionWrapper<any>
  ) {
    if (addresses.length === 0) return;
    await this.db.execute(
      `
      delete from ${ADDRESS_CONSOLIDATION_KEY} where address in (:addresses)
    `,
      { addresses },
      { wrappedConnection: connection }
    );
  }

  async deleteIdentities(
    param: { consolidationKeys: string[] },
    connection: ConnectionWrapper<any>
  ) {
    if (param.consolidationKeys.length === 0) return;
    await this.db.execute(
      `
      delete from ${IDENTITIES_TABLE} where consolidation_key in (:consolidationKeys)
    `,
      param,
      { wrappedConnection: connection }
    );
  }

  async bulkInsertIdentities(
    identities: IdentityEntity[],
    connection: ConnectionWrapper<any>
  ) {
    if (!identities.length) {
      return;
    }

    const identityRows = identities.map((identity) => ({
      profile_id: identity.profile_id ?? null,
      consolidation_key: identity.consolidation_key,
      primary_address: identity.primary_address,
      handle: identity.handle ?? null,
      normalised_handle: identity.normalised_handle ?? null,
      tdh: identity.tdh ?? 0,
      rep: identity.rep ?? 0,
      cic: identity.cic ?? 0,
      level_raw: identity.level_raw ?? 0,
      pfp: identity.pfp ?? null,
      banner1: identity.banner1 ?? null,
      banner2: identity.banner2 ?? null,
      classification: identity.classification ?? null,
      sub_classification: identity.sub_classification ?? null
    }));

    await this.db.bulkUpsert(
      IDENTITIES_TABLE,
      identityRows,
      [
        'profile_id',
        'consolidation_key',
        'primary_address',
        'handle',
        'normalised_handle',
        'tdh',
        'rep',
        'cic',
        'level_raw',
        'pfp',
        'banner1',
        'banner2',
        'classification',
        'sub_classification'
      ],
      [
        'profile_id',
        'primary_address',
        'handle',
        'normalised_handle',
        'tdh',
        'rep',
        'cic',
        'level_raw',
        'pfp',
        'banner1',
        'banner2',
        'classification',
        'sub_classification'
      ],
      undefined,
      { connection }
    );

    const addressRows = identities.flatMap((identity) =>
      identity.consolidation_key.split('-').map((address) => ({
        address,
        consolidation_key: identity.consolidation_key
      }))
    );

    await this.db.bulkUpsert(
      ADDRESS_CONSOLIDATION_KEY,
      addressRows,
      ['address', 'consolidation_key'],
      ['consolidation_key'],
      undefined,
      { connection }
    );
  }

  async unlinkedTdh(key: string) {
    const row = await this.db.oneOrNull<{ day: number; tdh: number | null }>(
      `select d.day,coalesce(g.boosted_tdh,w.wallet_tdh) tdh from ${CHAIN_TDH_DAY} d
     left join ${CHAIN_TDH_GROUP} g on g.day=d.day and g.consolidation_key=:key
     left join ${CHAIN_TDH_WALLET} w on w.day=d.day and w.wallet=:key where d.id=1`,
      { key }
    );
    if (!row || (row.tdh == null && key.includes('-')))
      throw new CustomApiCompliantException(
        503,
        'Daily TDH is unavailable. Please try again shortly.',
        'TDH_UNAVAILABLE'
      );
    return { tdh: Number(row.tdh ?? 0), day: row.day };
  }

  async getIdentityByProfileId(
    id: string,
    connectionHolder?: ConnectionWrapper<any>
  ) {
    return await this.db.oneOrNull<IdentityEntity>(
      `select * from ${IDENTITIES_TABLE} where profile_id = :id`,
      { id },
      { wrappedConnection: connectionHolder }
    );
  }

  public async getSingleNftVotingCreditByProfileId(
    profileId: string,
    creditNft: { contract: string; tokenId: number },
    ctx: RequestContext
  ): Promise<number> {
    const creditKey = `${creditNft.contract.toLowerCase()}:${creditNft.tokenId}`;
    return (
      (
        await this.getSingleNftVotingCreditsByProfileId(
          profileId,
          [creditNft],
          ctx
        )
      )[creditKey] ?? 0
    );
  }

  public async getSingleNftVotingCreditsByProfileId(
    profileId: string,
    creditNfts: { contract: string; tokenId: number }[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    const timerKey = `${this.constructor.name}->getSingleNftVotingCreditsByProfileId`;
    ctx.timer?.start(timerKey);
    try {
      const normalizedCreditNfts = normalizeWaveVotingCreditNfts(creditNfts);
      if (!normalizedCreditNfts.length) {
        return {};
      }
      // The daily group, not a wallet's current consolidation, owns card credit.
      const credits = await this.db.execute<{
        contract: string;
        token_id: number;
        boosted_tdh: number;
      }>(
        `select nft.contract, nft.token_id, coalesce(sum(t.tdh),0) as boosted_tdh
         from ${CHAIN_TDH_DAY} d
         cross join json_table(:cards, '$[*]' columns (
            contract varchar(42) path '$.contract', token_id bigint path '$.tokenId'
         )) nft
         left join ${IDENTITY_CHAIN_PRINCIPALS_TABLE} p on p.profile_id=:profileId
         left join ${CHAIN_TDH_CARD} t on t.day=d.day and t.principal_id=p.principal_id
          and t.contract=convert(nft.contract using utf8mb4) collate ${DB_TEXT_COLLATION}
          and t.token_id=nft.token_id
         where d.id=1 group by nft.contract,nft.token_id`,
        { profileId, cards: JSON.stringify(normalizedCreditNfts) },
        { wrappedConnection: ctx.connection }
      );
      if (credits.length !== normalizedCreditNfts.length)
        throw new CustomApiCompliantException(
          503,
          'Daily TDH is unavailable. Please try again shortly.',
          'TDH_UNAVAILABLE'
        );
      const creditByKey = normalizedCreditNfts.reduce(
        (acc, creditNft) => {
          acc[waveVotingCreditNftKey(creditNft.contract, creditNft.tokenId)] =
            0;
          return acc;
        },
        {} as Record<string, number>
      );
      for (const credit of credits) {
        creditByKey[
          waveVotingCreditNftKey(credit.contract, Number(credit.token_id))
        ] = Number(credit.boosted_tdh);
      }
      return creditByKey;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async getIdentityByHandle(
    handle: string,
    ctx: RequestContext
  ): Promise<IdentityEntity | null> {
    return await this.db.oneOrNull<IdentityEntity>(
      `select * from ${IDENTITIES_TABLE} where normalised_handle = :handle`,
      { handle: handle.toLowerCase() },
      { wrappedConnection: ctx.connection }
    );
  }

  /**
   * Copies identities.primary_address to profiles.primary_wallet for the given
   * profiles where they differ. Callers pass every profile whose identity or
   * profile row they changed (consolidation step B: the identities it wrote
   * and the merged profiles); no other profile is read or locked.
   */
  async syncProfileAddressesFromIdentitiesToProfiles(
    profileIds: string[],
    connection: ConnectionWrapper<any>
  ) {
    // A broad UPDATE locks unchanged profiles until the consolidation's
    // transaction commits, blocking posting's moderation lock. Discover
    // differences without locks, then force indexed writes only for those
    // stable profile IDs. Callers finish identity consolidation writes on this
    // connection first. Concurrent primary-address writers update profiles and
    // identities together in updatePrimaryAddress; this snapshot need not
    // chase their later commits.
    const sortedIds = collections
      .distinct(profileIds)
      .sort((a, b) => a.localeCompare(b));
    for (const ids of chunkSqlInListValues(
      sortedIds,
      SQL_IN_LIST_CHUNK_BYTES,
      SQL_IN_LIST_PAGE_VALUES
    )) {
      // external_id is a nonunique index here; the profile PK is its handle.
      const changedProfiles: { external_id: string }[] = await this.db.execute(
        `select distinct p.external_id
         from ${PROFILES_TABLE} p force index (idx_profile_external_id)
         join ${IDENTITIES_TABLE} i on i.profile_id = p.external_id
         where p.external_id in (:profileIds)
           and p.primary_wallet != i.primary_address
         order by p.external_id asc`,
        { profileIds: ids },
        { wrappedConnection: connection }
      );
      // An IN batch can still choose a full index scan and lock unchanged
      // rows. Point lookups keep that lock scope narrow. The connection is
      // shared, so writes must execute sequentially.
      for (const profile of changedProfiles) {
        await this.db.execute(
          `update ${PROFILES_TABLE} p force index (idx_profile_external_id)
           join ${IDENTITIES_TABLE} i on i.profile_id = p.external_id
           set p.primary_wallet = i.primary_address
           where p.external_id = :profileId
             and p.primary_wallet != i.primary_address`,
          { profileId: profile.external_id },
          { wrappedConnection: connection }
        );
      }
    }
  }

  /**
   * The all-profiles check, for any writer that leaves profiles.primary_wallet
   * behind identities.primary_address. Run outside any transaction, so it
   * holds no locks: discovery is a plain read in keyset pages on the reader
   * (a repair: replica lag only defers a fix to the next run), and each
   * correction is its own indexed point update on the writer, which re-checks
   * the difference. Returns the profiles fixed.
   */
  async syncAllProfileAddresses(): Promise<number> {
    let fixed = 0;
    let afterProfileId: string | null = null;
    for (;;) {
      // external_id is a nonunique index here; the profile PK is its handle.
      const changedProfiles: { external_id: string }[] = await this.db.execute(
        `select distinct p.external_id
         from ${PROFILES_TABLE} p
         join ${IDENTITIES_TABLE} i on i.profile_id = p.external_id
         where p.primary_wallet != i.primary_address
           and (:afterProfileId is null or p.external_id > :afterProfileId)
         order by p.external_id asc
         limit 100`,
        { afterProfileId },
        { forcePool: DbPoolName.READ }
      );
      if (!changedProfiles.length) return fixed;
      for (const profile of changedProfiles) {
        const result = await this.db.execute(
          `update ${PROFILES_TABLE} p force index (idx_profile_external_id)
           join ${IDENTITIES_TABLE} i on i.profile_id = p.external_id
           set p.primary_wallet = i.primary_address
           where p.external_id = :profileId
             and p.primary_wallet != i.primary_address`,
          { profileId: profile.external_id }
        );
        if (this.db.getAffectedRows(result) > 0) fixed++;
      }
      afterProfileId = changedProfiles[changedProfiles.length - 1].external_id;
    }
  }

  async updateIdentityProfilesOfIds(profileIds: string[], ctx: RequestContext) {
    if (!profileIds.length) {
      return;
    }
    ctx.timer?.start(`${this.constructor.name}->updateIdentityProfilesOfIds`);
    await this.db.execute(
      `update ${IDENTITIES_TABLE} inner join ${PROFILES_TABLE} on ${IDENTITIES_TABLE}.profile_id = ${PROFILES_TABLE}.external_id
                           set
                               ${IDENTITIES_TABLE}.handle = ${PROFILES_TABLE}.handle,
                               ${IDENTITIES_TABLE}.normalised_handle = ${PROFILES_TABLE}.normalised_handle,
                               ${IDENTITIES_TABLE}.classification = ${PROFILES_TABLE}.classification
                           where ${IDENTITIES_TABLE}.profile_id in (:profileIds)`,
      { profileIds },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(`${this.constructor.name}->updateIdentityProfilesOfIds`);
  }

  async bulkUpdateReps(
    repBulkUpdates: { profileId: string; newRep: number }[],
    ctx: RequestContext
  ) {
    if (appFeatures.isExperimentalBulkRepEnabled()) {
      if (!repBulkUpdates.length) return;
      const sql = `
        UPDATE ${IDENTITIES_TABLE} 
        SET rep = rep + CASE profile_id ${repBulkUpdates.map((_, i) => `WHEN :profileId${i} THEN :newRep${i}`).join(' ')} END,
            level_raw = level_raw + CASE profile_id ${repBulkUpdates.map((_, i) => `WHEN :profileId${i} THEN :newRep${i}`).join(' ')} END
        WHERE profile_id IN (${repBulkUpdates.map((_, i) => `:profileId${i}`).join(', ')})
      `;

      const params = repBulkUpdates.reduce(
        (acc, update, i) => {
          acc[`profileId${i}`] = update.profileId;
          acc[`newRep${i}`] = update.newRep;
          return acc;
        },
        {} as Record<string, any>
      );

      await this.db.execute(sql, params, { wrappedConnection: ctx.connection });
    } else {
      await inSequence(
        repBulkUpdates.map(
          (update) => () =>
            this.db.execute(
              `update ${IDENTITIES_TABLE} set rep = rep + :newRep, level_raw = level_raw + :newRep where profile_id = :profileId`,
              update,
              { wrappedConnection: ctx.connection }
            )
        )
      );
    }
  }

  async searchIdentitiesWithDisplays(
    param: {
      limit: number;
      handle: string | null;
      classification: ProfileClassification | null;
      subclassification: string | null;
    },
    base: {
      sql: string;
      params: Record<string, any>;
    } | null,
    ctx: RequestContext
  ): Promise<(IdentityEntity & { display: string | null })[]> {
    ctx.timer?.start(`${this.constructor.name}->searchIdentities`);
    try {
      const handle = param.handle?.toLowerCase() ?? null;
      const queryParams: Record<string, unknown> = {
        ...(base?.params ?? {}),
        limit: param.limit
      };
      const whereClauses: string[] = [];

      if (handle !== null) {
        whereClauses.push('i.normalised_handle like :likeHandle');
        queryParams['likeHandle'] = `%${handle}%`;
        queryParams['prefixHandle'] = `${handle}%`;
        queryParams['handle'] = handle;
      }
      if (param.classification !== null) {
        whereClauses.push('i.classification = :classification');
        queryParams['classification'] = param.classification;
      }
      if (param.subclassification !== null) {
        whereClauses.push('i.sub_classification = :subclassification');
        queryParams['subclassification'] = param.subclassification;
      }

      const prelude = base?.sql ?? '';
      const join = base
        ? `join user_groups_view ug on i.profile_id = ug.profile_id`
        : '';
      const where = whereClauses.length
        ? `where ${whereClauses.join('\n        and ')}`
        : '';
      const orderBy =
        handle === null
          ? 'i.level_raw desc'
          : `(i.normalised_handle = :handle) desc,
      (i.normalised_handle like :prefixHandle) desc,
      i.level_raw desc,
      i.normalised_handle asc,
      i.profile_id asc`;

      const query = `
      ${prelude}
      select i.*, cwt.consolidation_display as display
      from ${IDENTITIES_TABLE} i
      ${join}
      left join ${CONSOLIDATED_WALLETS_TDH_TABLE} cwt
        on i.consolidation_key = cwt.consolidation_key
      ${where}
      order by
        ${orderBy}
      limit :limit
    `;

      return await this.db.execute<IdentityEntity & { display: string | null }>(
        query,
        queryParams,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->searchIdentities`);
    }
  }

  async searchWaveMentionCandidates(
    param: {
      handle: string;
      limit: number;
      excludedProfileId: string | null;
    },
    eligibility: {
      sql: string;
      params: Record<string, any>;
    } | null,
    ctx: RequestContext
  ): Promise<WaveMentionSearchCandidate[]> {
    const timerKey = `${this.constructor.name}->searchWaveMentionCandidates`;
    ctx.timer?.start(timerKey);
    try {
      const eligibilityJoin = eligibility
        ? `join user_groups_view ug on ug.profile_id = i.profile_id`
        : '';
      const excludedProfileClause = param.excludedProfileId
        ? `and i.profile_id <> :mentionExcludedProfileId`
        : '';
      return await this.db.execute<WaveMentionSearchCandidate>(
        `
          ${eligibility?.sql ?? ''}
          select
            i.profile_id as id,
            i.handle,
            cwt.consolidation_display as display,
            i.pfp,
            i.level_raw
          from ${IDENTITIES_TABLE} i force index (identity_normalised_handle_idx)
          ${eligibilityJoin}
          left join ${CONSOLIDATED_WALLETS_TDH_TABLE} cwt
            on cwt.consolidation_key = i.consolidation_key
          where i.profile_id is not null
            and i.handle is not null
            and i.normalised_handle like :mentionHandlePrefix
            ${excludedProfileClause}
          order by
            i.level_raw desc,
            i.normalised_handle asc,
            i.profile_id asc
          limit :mentionLimit
        `,
        {
          ...(eligibility?.params ?? {}),
          mentionHandlePrefix: `${param.handle.toLowerCase()}%`,
          mentionExcludedProfileId: param.excludedProfileId,
          mentionLimit: param.limit
        },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async getProfileIdByWallet(
    wallet: string,
    timer?: Timer
  ): Promise<string | null> {
    timer?.start(`${this.constructor.name}->getProfileIdByWallet`);
    const profileId = await this.db
      .oneOrNull<{ profile_id: string }>(
        `
      select i.profile_id as profile_id from ${IDENTITIES_TABLE} i
      join ${ADDRESS_CONSOLIDATION_KEY} a on a.consolidation_key = i.consolidation_key
      where a.address = :wallet
      `,
        { wallet }
      )
      .then((it) => it?.profile_id ?? null);
    timer?.stop(`${this.constructor.name}->getProfileIdByWallet`);
    return profileId;
  }

  async getIdentityByWallet(
    wallet: string,
    connection?: ConnectionWrapper<any>
  ): Promise<IdentityEntity | null> {
    return this.db.oneOrNull<IdentityEntity>(
      `
    select i.* from ${IDENTITIES_TABLE} i
    join ${ADDRESS_CONSOLIDATION_KEY} a on a.consolidation_key = i.consolidation_key
    where a.address = :wallet
    `,
      { wallet },
      { wrappedConnection: connection }
    );
  }

  async getProfileIdByIdentityKeyFast(
    {
      identityKey
    }: {
      identityKey: string;
    },
    ctx: RequestContext
  ): Promise<string | null> {
    const key = identityKey.toLowerCase();
    const timerKey = `${this.constructor.name}->getProfileIdByIdentityKeyFast`;
    try {
      ctx.timer?.start(timerKey);
      if (UUID_REGEX.exec(key)) {
        return await this.db
          .oneOrNull<{
            profile_id: string;
          }>(
            `select profile_id from ${IDENTITIES_TABLE} where profile_id = :profileId`,
            { profileId: key },
            { wrappedConnection: ctx.connection }
          )
          .then((it) => it?.profile_id ?? null);
      }
      if (chainIdOf(key)) {
        const profileId = (
          await this.chainIdLookup.toSiteIds('identity', [key], ctx)
        ).get(key);
        return profileId
          ? await this.db
              .oneOrNull<{
                profile_id: string;
              }>(
                `select profile_id from ${IDENTITIES_TABLE} where profile_id = :profileId`,
                { profileId },
                { wrappedConnection: ctx.connection }
              )
              .then((it) => it?.profile_id ?? null)
          : null;
      }
      if (WALLET_REGEX.exec(key)) {
        return await this.db
          .oneOrNull<{ profile_id: string }>(
            `
              select i.profile_id as profile_id from ${IDENTITIES_TABLE} i
              join ${ADDRESS_CONSOLIDATION_KEY} a on a.consolidation_key = i.consolidation_key
              where a.address = :wallet
            `,
            { wallet: key },
            { wrappedConnection: ctx.connection }
          )
          .then((it) => it?.profile_id ?? null);
      }
      if (key.endsWith('.eth')) {
        // Resolves a name through the cached reverse record (ens.display),
        // not a forward resolution. New reverse records are stored only in
        // ENS normalised form (see ens-lookup.ts); rows cached earlier may
        // still hold other spellings until the ENS refresh loop revisits
        // them, and lower() keeps those reachable.
        return await this.db
          .oneOrNull<{ profile_id: string }>(
            `
              select i.profile_id as profile_id
              from ${ENS_TABLE} e
              join ${ADDRESS_CONSOLIDATION_KEY} a on lower(e.wallet) = a.address
              join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key
              where lower(e.display) = :ens
            `,
            { ens: key },
            { wrappedConnection: ctx.connection }
          )
          .then((it) => it?.profile_id ?? null);
      }
      return await this.db
        .oneOrNull<{
          profile_id: string;
        }>(
          `select profile_id from ${IDENTITIES_TABLE} where normalised_handle = :handle`,
          { handle: key },
          { wrappedConnection: ctx.connection }
        )
        .then((it) => it?.profile_id ?? null);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async getConsolidationInfoForAddress(
    address: string,
    connection?: ConnectionWrapper<any>
  ): Promise<
    {
      blockNo: number;
      consolidation_display: string | null;
      balance: number;
      wallets: string[];
    }[]
  > {
    const opts = connection ? { wrappedConnection: connection } : undefined;
    return this.db
      .execute<{
        balance: number;
        consolidation_display: string;
        block: number;
        wallets: string;
      }>(
        `
        SELECT 
               t.balance,
               t.consolidation_display,
               t.block,
               t.wallets
        FROM ${CONSOLIDATED_WALLETS_TDH_TABLE} t
                 join ${ADDRESS_CONSOLIDATION_KEY} a on a.consolidation_key = t.consolidation_key
        WHERE a.address = :address
        `,
        { address: address.toLowerCase() },
        opts
      )
      .then((result) => {
        return result.map((it) => ({
          blockNo: it.block,
          consolidation_display: it.consolidation_display,
          balance: it.balance,
          wallets: JSON.parse(it.wallets)
        }));
      });
  }

  public async getWalletsTdhs(
    {
      wallets,
      blockNo
    }: {
      wallets: string[];
      blockNo: number;
    },
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    const normalisedWallets = wallets.map((w) => w.toLowerCase());
    if (!normalisedWallets.length) {
      return {};
    }
    const result: { wallet: string; tdh: number }[] = await this.db.execute(
      `select lower(wallet) as wallet, boosted_tdh as tdh from ${WALLETS_TDH_TABLE} where block = :blockNo and lower(wallet) in (:wallets)`,
      {
        blockNo,
        wallets: normalisedWallets
      },
      { wrappedConnection: ctx.connection }
    );
    return normalisedWallets.reduce(
      (acc: Record<string, number>, wallet: string) => {
        acc[wallet.toLowerCase()] =
          result.find((r) => r.wallet.toLowerCase() === wallet.toLowerCase())
            ?.tdh ?? 0;
        return acc;
      },
      {}
    );
  }

  public async getPrediscoveredEnsNames(
    walletAddresses: string[],
    ctx: RequestContext
  ): Promise<Wallet[]> {
    if (!walletAddresses.length) {
      return [];
    }
    const results: Wallet[] = await this.db.execute(
      `SELECT wallet as address, display as ens FROM ${ENS_TABLE} WHERE LOWER(wallet) IN (:walletAddresses)`,
      {
        walletAddresses: walletAddresses.map((walletAddress) =>
          walletAddress.toLowerCase()
        )
      },
      { wrappedConnection: ctx.connection }
    );
    return walletAddresses.map((walletAddress) => ({
      address: walletAddress,
      ens: results.find((row) => row.address.toLowerCase() === walletAddress)
        ?.ens
    }));
  }

  async getIdentitiesByIds(
    ids: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<IdentityEntity[]> {
    if (!ids.length) {
      return [];
    }
    return this.db.execute<IdentityEntity>(
      `select * from ${IDENTITIES_TABLE} where profile_id in (:ids)`,
      { ids },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async getIdentitiesForOverviewsByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<
    {
      id: string;
      handle?: string;
      primary_address: string;
      pfp?: string;
      level_raw: number;
      classification: ProfileClassification;
    }[]
  > {
    ctx.timer?.start(
      `${this.constructor.name}->getIdentitiesForOverviewaByIds`
    );
    try {
      if (!ids.length) {
        return [];
      }
      const dbResponse = await this.db.execute<{
        id: string;
        handle: string | null;
        primary_address: string;
        pfp: string | null;
        level_raw: number;
        classification: ProfileClassification;
      }>(
        `
       select 
        i.profile_id as id,
        i.handle as handle,
        i.primary_address as primary_address,
        i.pfp as pfp,
        i.level_raw as level_raw,
        i.classification as classification
       from ${IDENTITIES_TABLE} i where i.profile_id in (:ids)`,
        { ids },
        { wrappedConnection: ctx.connection }
      );
      return dbResponse.map((it) => ({
        id: it.id,
        handle: it.handle === null ? undefined : it.handle,
        primary_address: it.primary_address,
        pfp: it.pfp === null ? undefined : it.pfp,
        level_raw: it.level_raw,
        classification: it.classification
      }));
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getIdentitiesForOverviewaByIds`
      );
    }
  }

  async findProfileHandlesByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Record<string, string>> {
    if (!ids.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->findProfileHandlesByIds`);
    try {
      const rows = await this.db.execute<{
        id: string;
        handle: string | null;
      }>(
        `
        select profile_id as id, handle
        from ${IDENTITIES_TABLE}
        where profile_id in (:ids)
          and handle is not null
      `,
        { ids },
        { wrappedConnection: ctx.connection }
      );
      return rows.reduce(
        (acc, row) => {
          if (row.handle !== null) {
            acc[row.id] = row.handle;
          }
          return acc;
        },
        {} as Record<string, string>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findProfileHandlesByIds`);
    }
  }

  async getNewestVersionHandlesOfArchivedProfiles(
    profileIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<
    {
      external_id: string;
      handle: string | null;
      banner1: string | null;
      banner2: string | null;
      primary_address: string;
      classification: ProfileClassification | null;
      sub_classification: string | null;
    }[]
  > {
    if (profileIds.length === 0) {
      return [];
    }
    return this.db.execute(
      `with prof_ids_w_latest_versions as (select external_id, max(id) as id from ${PROFILES_ARCHIVE_TABLE} group by 1)
            select p.external_id as external_id,
                   p.handle as handle,
                   p.banner_1 as banner1,
                   p.banner_2 as banner2,
                   p.primary_wallet as primary_address,
                   p.classification as classification,
                   p.sub_classification as sub_classification
            from ${PROFILES_ARCHIVE_TABLE} p
                     join prof_ids_w_latest_versions l on p.id = l.id
            where l.external_id in (:profileIds)`,
      { profileIds },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  public async insertProfileArchiveRecord(
    param: Omit<
      IdentityEntity,
      | 'cic'
      | 'rep'
      | 'tdh'
      | 'level_raw'
      | 'consolidation_key'
      | 'xtdh'
      | 'produced_xtdh'
      | 'granted_xtdh'
      | 'xtdh_rate'
      | 'basetdh_rate'
    >,
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `insert into ${PROFILES_ARCHIVE_TABLE}
       (handle,
        normalised_handle,
        primary_wallet,
        created_at,
        created_by_wallet,
        banner_1,
        banner_2,
        website,
        classification,
        updated_at,
        updated_by_wallet,
        external_id,
        sub_classification,
        pfp_url
       )
       values (:handle,
               :normalisedHandle,
               :primaryWallet,
               :createdAt,
               :createdByWallet,
               :banner1,
               :banner2,
               :website,
               :classification,
               :updatedAt,
               :updatedByWallet,
               :externalId,
               :subClassification,
               :pfp_url)`,
      {
        handle: param.handle,
        normalisedHandle: param.normalised_handle,
        primaryWallet: param.primary_address,
        createdAt: new Date(),
        createdByWallet: param.primary_address,
        updatedAt: new Date(),
        updatedByWallet: param.primary_address,
        banner1: param.banner1 ?? null,
        banner2: param.banner2 ?? null,
        website: null,
        classification: param.classification,
        externalId: param.profile_id,
        subClassification: param.sub_classification ?? null,
        pfp_url: param.pfp ?? null
      },
      { wrappedConnection: connection }
    );
  }

  async getHandlesByPrimaryWallets(
    addresses: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<string[]> {
    if (!addresses.length) {
      return [];
    }
    const result = await this.db.execute(
      `select handle from ${IDENTITIES_TABLE} where primary_address in (:addresses)`,
      { addresses },
      { wrappedConnection: connection }
    );
    return result.map((it) => it.handle);
  }

  async getConsolidationKeyFromTdhConsolidations(
    wallet: string
  ): Promise<string | null> {
    return this.db
      .oneOrNull<{ consolidation_key: string }>(
        `
      SELECT consolidation_key FROM ${CONSOLIDATED_WALLETS_TDH_TABLE} where consolidation_key like :wallet
      `,
        { wallet: `%${wallet.toLowerCase()}%` }
      )
      .then((it) => it?.consolidation_key ?? null);
  }

  async updatePrimaryAddress(
    param: {
      profileId: string;
      primaryAddress: string;
    },
    connection: ConnectionWrapper<any>
  ) {
    await inSequence([
      () =>
        this.db.execute(
          `update ${PROFILES_TABLE} set primary_wallet = :primaryAddress where external_id = :profileId`,
          param,
          { wrappedConnection: connection }
        ),
      () =>
        this.db.execute(
          `update ${IDENTITIES_TABLE} set primary_address = :primaryAddress where profile_id = :profileId`,
          param,
          { wrappedConnection: connection }
        )
    ]);
  }

  async updateWalletsEnsName(
    param: { wallet: string; ensName: string | null },
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `insert into ${ENS_TABLE} (display, wallet, created_at) values (:ensName, :wallet, current_time) on duplicate key update display = :ensName`,
      param,
      { wrappedConnection: connection }
    );
  }

  async searchCommunityMembersWhereEnsLike({
    limit,
    onlyProfileOwners,
    ensCandidate,
    sortByLevel = false,
    filters
  }: {
    limit: number;
    onlyProfileOwners: boolean;
    ensCandidate: string;
    sortByLevel?: boolean;
    filters?: IdentityTextSearchFilters;
  }): Promise<(IdentityEntity & { ens: string })[]> {
    if (ensCandidate.endsWith('eth') && ensCandidate.length <= 6) {
      return [];
    }
    {
      const filter = this.identityTextSearchFilterSql(filters);
      const orderBy = sortByLevel
        ? `
          i.level_raw desc,
          lower(e.display) asc,
          i.profile_id asc
        `
        : 'i.tdh desc';
      const sql = `
      ${filter.prelude}
      select i.*,
             e.display as ens
      from ${IDENTITIES_TABLE} i
               ${filter.join}
               join ${ADDRESS_CONSOLIDATION_KEY} a on i.consolidation_key = a.consolidation_key
               left join ${ENS_TABLE} e on a.address = lower(e.wallet)
      where e.display like concat('%', :ensLike ,'%') 
      ${onlyProfileOwners ? ' and i.profile_id is not null ' : ''}
      ${filter.where}
      order by ${orderBy}
      limit :limit
    `;
      return this.db.execute(sql, {
        ...filter.params,
        ensLike: asLiteralLikeText(ensCandidate),
        limit
      });
    }
  }

  async searchCommunityMembersWhereHandleLike({
    limit,
    handle,
    sortByLevel = false,
    onlyProfileOwners = false,
    filters
  }: {
    limit: number;
    handle: string;
    sortByLevel?: boolean;
    onlyProfileOwners?: boolean;
    filters?: IdentityTextSearchFilters;
  }): Promise<(IdentityEntity & { ens: string })[]> {
    const filter = this.identityTextSearchFilterSql(filters);
    const orderBy = sortByLevel
      ? `
        case
          when i.normalised_handle not like 'id-0x%'
            and i.normalised_handle = lower(:handle) then 300
          when i.normalised_handle not like 'id-0x%'
            and i.normalised_handle like concat(lower(:handleLike), '%') then 200
          when i.normalised_handle not like 'id-0x%' then 100
          when lower(e.display) like concat('%', lower(:handleLike), '%') then 50
          else 0
        end desc,
        i.level_raw desc,
        i.normalised_handle asc,
        i.profile_id asc
      `
      : 'i.tdh desc';
    const sql = `
      ${filter.prelude}
      select
          i.*,
          e.display as ens
      from ${IDENTITIES_TABLE} i
           ${filter.join}
           left join ${ENS_TABLE} e on lower(e.wallet) = i.primary_address
      where i.normalised_handle like concat('%', lower(:handleLike), '%')
      ${onlyProfileOwners ? ' and i.profile_id is not null ' : ''}
      ${filter.where}
      order by ${orderBy}
      limit :limit
    `;
    return this.db.execute(sql, {
      ...filter.params,
      handle,
      handleLike: asLiteralLikeText(handle),
      limit
    });
  }

  /**
   * The SQL pieces that apply a text search's filters to a query over
   * identities `i`. Without filters, every piece is empty.
   */
  private identityTextSearchFilterSql(filters?: IdentityTextSearchFilters): {
    prelude: string;
    join: string;
    where: string;
    params: Record<string, unknown>;
  } {
    const params: Record<string, unknown> = {
      ...(filters?.groupSql?.params ?? {})
    };
    const clauses: string[] = [];
    if (filters?.classification) {
      clauses.push('and i.classification = :classification');
      params['classification'] = filters.classification;
    }
    if (filters?.subclassification) {
      clauses.push('and i.sub_classification = :subclassification');
      params['subclassification'] = filters.subclassification;
    }
    return {
      prelude: filters?.groupSql?.sql ?? '',
      join: filters?.groupSql
        ? 'join user_groups_view ug on i.profile_id = ug.profile_id'
        : '',
      where: clauses.join(' '),
      params
    };
  }

  /**
   * Of the given consolidation keys, the ones whose identity passes the
   * text search's filters.
   */
  async findConsolidationKeysPassingTextSearchFilters(
    consolidationKeys: string[],
    filters: IdentityTextSearchFilters,
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!consolidationKeys.length) {
      return new Set();
    }
    const filter = this.identityTextSearchFilterSql(filters);
    const rows = await this.db.execute<{ consolidation_key: string }>(
      `
      ${filter.prelude}
      select i.consolidation_key
      from ${IDENTITIES_TABLE} i
           ${filter.join}
      where i.consolidation_key in (:consolidationKeys)
      ${filter.where}
    `,
      { ...filter.params, consolidationKeys },
      { wrappedConnection: ctx.connection }
    );
    return new Set(rows.map((it) => it.consolidation_key));
  }

  /**
   * The display names of the given consolidations, by consolidation key.
   * A consolidation without one is left out.
   */
  async findConsolidationDisplays(
    consolidationKeys: string[],
    ctx: RequestContext
  ): Promise<Record<string, string>> {
    if (!consolidationKeys.length) {
      return {};
    }
    const rows = await this.db.execute<{
      consolidation_key: string;
      consolidation_display: string | null;
    }>(
      `
      select consolidation_key, consolidation_display
      from ${CONSOLIDATED_WALLETS_TDH_TABLE}
      where consolidation_key in (:consolidationKeys)
    `,
      { consolidationKeys },
      { wrappedConnection: ctx.connection }
    );
    return rows.reduce<Record<string, string>>((acc, it) => {
      if (it.consolidation_display) {
        acc[it.consolidation_key] = it.consolidation_display;
      }
      return acc;
    }, {});
  }

  public async getIdsByHandles(
    handles: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, string>> {
    if (!handles.length) {
      return {};
    }
    const opts = connection ? { wrappedConnection: connection } : undefined;
    return this.db
      .execute<{
        profile_id: string;
        handle: string;
      }>(
        `select profile_id, handle from ${IDENTITIES_TABLE} where normalised_handle in (:handles)`,
        { handles: handles.map((it) => it.toLowerCase()) },
        opts
      )
      .then((result) =>
        result.reduce(
          (acc, it) => {
            acc[it.handle] = it.profile_id;
            return acc;
          },
          {} as Record<string, string>
        )
      );
  }

  async getProfileTdh(profileId: string): Promise<number> {
    return this.db
      .oneOrNull<{ tdh: number }>(
        `
        select tdh from ${IDENTITIES_TABLE} where profile_id = :profileId`,
        { profileId }
      )
      .then((result) => result?.tdh ?? 0);
  }

  async getTdhCredit(
    profileId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<number> {
    return this.db
      .oneOrNull<{ res: number }>(
        `
        select floor(i.tdh) as res from ${IDENTITIES_TABLE} i where i.profile_id = :profileId`,
        { profileId },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((result) => result?.res ?? 0);
  }

  async getProfileHandlesByIds(
    profileIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, string>> {
    ctx.timer?.start(`${this.constructor.name}->getProfileHandlesByIds`);
    const distinctProfileIds = collections.distinct(profileIds);
    if (!distinctProfileIds.length) {
      return {};
    }
    const result = await this.db
      .execute<{ profile_id: string; handle: string }>(
        `select profile_id, handle from ${IDENTITIES_TABLE} where profile_id in (:profileIds)`,
        {
          profileIds: distinctProfileIds
        },
        { wrappedConnection: ctx.connection }
      )
      .then((result) =>
        result.reduce(
          (
            acc: Record<string, string>,
            it: { profile_id: string; handle: string }
          ) => {
            acc[it.profile_id] = it.handle;
            return acc;
          },
          {}
        )
      );
    ctx.timer?.stop(`${this.constructor.name}->getProfileHandlesByIds`);
    return result;
  }

  /**
   * The main stage's drops of one type by these profiles: legacy typed
   * drops, native entries and accepted collaborations. The statement inlines
   * the profile list once per source, so the list is chunked to keep each
   * statement under the RDS Proxy pinning size. Every row belongs to one
   * listed profile, so the chunks' rows together are exactly the full query's.
   */
  private async findMainStageDropRows(
    profileIds: string[],
    dropType: DropType.PARTICIPATORY | DropType.WINNER,
    ctx: RequestContext
  ): Promise<{ profile_id: string; drop_id: string }[]> {
    const mainStageWaveId = env.getStringOrNull(`MAIN_STAGE_WAVE_ID`);
    const status = dropType === DropType.WINNER ? 'WINNER' : 'ACTIVE';
    // Decided in the caller's scope, before the facade is switched off.
    const typedDrops = mainStageTypedDropsSql(
      dropType,
      isLegacyCompetitionGetFacadeScope()
    );
    const sql = `
      ${typedDrops}
      union select submitter_id as profile_id, drop_id from (${nativeMainStageEntriesSource(status)}) native_entry
      where submitter_id in (:profileIds)
      union select invitation.profile_id, invitation.drop_id
      from ${MEME_COLLABORATION_INVITATIONS_TABLE} invitation
      join (${nativeMainStageEntriesSource(status)}) collaboration_entry on collaboration_entry.drop_id=invitation.drop_id
      where invitation.profile_id in (:profileIds) and invitation.status='ACCEPTED'
      `;
    const listCopies = sql.split(':profileIds').length - 1;
    return withoutLegacyCompetitionGetFacade(() =>
      querySqlInListChunks(
        profileIds,
        (chunk) =>
          this.db.execute<{ profile_id: string; drop_id: string }>(
            sql,
            { profileIds: chunk, mainStageWaveId },
            { wrappedConnection: ctx.connection }
          ),
        {
          maxBytes: Math.floor(SQL_IN_LIST_CHUNK_BYTES / listCopies),
          // One caller-owned connection runs one statement at a time.
          sequential: !!ctx.connection
        }
      )
    );
  }

  async getActiveMainStageDropIds(
    profileIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, string[]>> {
    if (!profileIds.length) {
      return {};
    }
    const results = await this.findMainStageDropRows(
      profileIds,
      DropType.PARTICIPATORY,
      ctx
    );
    const hiddenDropIds = await competitionAnonymityService.hiddenDropIds(
      results.map((row) => row.drop_id),
      ctx
    );
    return groupDropIdsByProfile(
      results.filter((row) => !hiddenDropIds.has(row.drop_id))
    );
  }

  async getMainStageWinnerDropIds(
    profileIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, string[]>> {
    if (!profileIds.length) {
      return {};
    }
    return groupDropIdsByProfile(
      await this.findMainStageDropRows(profileIds, DropType.WINNER, ctx)
    );
  }

  async getArtistOfPrevoteCards(
    profileIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, number[]>> {
    if (!profileIds.length) {
      return {};
    }
    const results = await this.db.execute<{
      profile_id: string;
      card_no: number;
    }>(
      `
      select profile_id, card_no
      from ${MEMES_PREVOTE_ARTIST_PROFILES_TABLE}
      where profile_id in (:profileIds)
      order by card_no asc
      `,
      { profileIds },
      { wrappedConnection: ctx.connection }
    );
    return results.reduce(
      (acc, it) => {
        if (!acc[it.profile_id]) {
          acc[it.profile_id] = [];
        }
        acc[it.profile_id].push(it.card_no);
        return acc;
      },
      {} as Record<string, number[]>
    );
  }

  async migrateBoosterIdsInBoosts(
    param: { previous_id: string; new_id: string | undefined },
    ctx: RequestContext
  ) {
    if (param.new_id) {
      await this.db.execute(
        `INSERT INTO ${DROP_BOOSTS_TABLE} (drop_id, booster_id, boosted_at, wave_id)
       SELECT drop_id, :new_id, boosted_at, wave_id
       FROM ${DROP_BOOSTS_TABLE}
       WHERE booster_id = :previous_id
       ON DUPLICATE KEY UPDATE booster_id = VALUES(booster_id)`,
        param,
        { wrappedConnection: ctx.connection }
      );
    }

    await this.db.execute(
      `DELETE FROM ${DROP_BOOSTS_TABLE}
     WHERE booster_id = :previous_id`,
      param,
      { wrappedConnection: ctx.connection }
    );
  }

  async getWaveCreatorProfileIds(
    profileIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Set<string>> {
    if (!profileIds.length) {
      return new Set();
    }
    const results = await this.db.execute<{ created_by: string }>(
      `SELECT DISTINCT created_by FROM ${WAVES_TABLE} WHERE created_by IN (:profileIds) AND is_direct_message = false`,
      { profileIds },
      connection ? { wrappedConnection: connection } : undefined
    );
    return new Set(results.map((it) => it.created_by));
  }
}

export const identitiesDb = new IdentitiesDb(dbSupplier);
