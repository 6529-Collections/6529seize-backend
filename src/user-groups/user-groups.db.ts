import { withoutHelpBotCreditsSql } from '@/rates/rating-credit';
import { inSequence } from '@/db/in-sequence';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../sql-executor';
import {
  GroupBeneficiaryGrantMatchMode,
  UserGroupEntity
} from '../entities/IUserGroup';
import {
  ADDRESS_CONSOLIDATION_KEY,
  COMPETITIONS_TABLE,
  EXTERNAL_INDEXED_OWNERSHIP_721_TABLE,
  IDENTITIES_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  NFT_OWNERS_TABLE,
  PROFILE_GROUP_CHANGES,
  PROFILE_GROUPS_TABLE,
  RATINGS_TABLE,
  USER_GROUP_VISIBILITY_REQUESTS_TABLE,
  USER_GROUPS_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVES_TABLE,
  XTDH_GRANT_TOKENS_TABLE,
  XTDH_GRANTS_TABLE
} from '@/constants';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { UserGroupVisibilityRequestEntity } from '@/entities/IUserGroupVisibilityRequest';
import { RateMatter } from '../entities/IRating';
import { randomUUID } from 'crypto';
import { identitiesDb } from '../identities/identities.db';
import { RequestContext } from '../request.context';
import { IdentityEntity } from '../entities/IIdentity';
import { collections } from '../collections';
import { Time } from '../time';
import { DbPoolName } from '../db-query.options';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import {
  chainIdOf,
  legacyUuidOfGroupId
} from '@/waves-chain-mirror/waves-chain-mirror.ids';

const mysql = require('mysql2');

/**
 * community_groups.chain_legacy_uuid of a group id: the UUID the 6529
 * chain's import names it by; null for a group made on the chain.
 */
export function chainLegacyUuidOf(groupId: string): string | null {
  return chainIdOf(groupId) ? null : legacyUuidOfGroupId(groupId);
}

export interface BeneficiaryGrantGroupCriteria {
  readonly groupId: string;
  readonly grantId: string;
  readonly matchMode: GroupBeneficiaryGrantMatchMode;
}

export interface IdentityGroupMembership {
  readonly groupId: string;
  readonly profileId: string;
}

export interface IdentityGroupMembershipPage {
  readonly memberships: IdentityGroupMembership[];
  readonly nextCursor: IdentityGroupMembership | null;
}

export interface GroupMembershipSql {
  readonly key: string;
  /** Internally generated SQL only; all group-controlled values stay bound. */
  readonly sql: string;
  readonly params: Readonly<Record<string, unknown>>;
}

const IDENTITY_GROUP_MEMBERSHIP_PAGE_SIZE = 500;
const IDENTITY_GROUP_MEMBERSHIP_LOOKUP_BATCH_SIZE = 500;

type SqlQuote = "'" | '"' | '`';

function isSqlQuote(character: string): character is SqlQuote {
  return character === "'" || character === '"' || character === '`';
}

function readQuotedSql(
  sql: string,
  start: number,
  membershipKey: string
): { text: string; nextIndex: number } {
  const quote = sql[start] as SqlQuote;
  let index = start + 1;
  while (index < sql.length) {
    const character = sql[index];
    if (quote !== '`' && character === '\\' && index + 1 < sql.length) {
      index += 2;
    } else if (character !== quote) {
      index++;
    } else if (sql[index + 1] === quote) {
      index += 2;
    } else {
      return { text: sql.slice(start, index + 1), nextIndex: index + 1 };
    }
  }
  throw new Error(`Membership SQL for ${membershipKey} has an open quote`);
}

function isParameterTokenStart(sql: string, index: number): boolean {
  const parameterStart = sql[index + 1];
  return (
    sql[index] === ':' &&
    sql[index - 1] !== ':' &&
    parameterStart !== undefined &&
    (parameterStart === '_' || /[A-Za-z]/.test(parameterStart))
  );
}

function readParameterKey(
  sql: string,
  start: number
): { key: string; nextIndex: number } {
  let nextIndex = start + 2;
  while (nextIndex < sql.length && /\w/.test(sql[nextIndex])) {
    nextIndex++;
  }
  return { key: sql.slice(start + 1, nextIndex), nextIndex };
}

export function namespaceMembershipParams(
  membership: GroupMembershipSql,
  namespace: string
): { sql: string; params: Record<string, unknown> } {
  if (!/^[A-Za-z_]\w*$/.test(namespace)) {
    throw new Error('Membership SQL namespace is invalid');
  }
  const usedParams = new Set<string>();
  let sql = '';
  let index = 0;
  while (index < membership.sql.length) {
    const character = membership.sql[index];
    if (isSqlQuote(character)) {
      const quoted = readQuotedSql(membership.sql, index, membership.key);
      sql += quoted.text;
      index = quoted.nextIndex;
      continue;
    }
    if (!isParameterTokenStart(membership.sql, index)) {
      sql += character;
      index++;
      continue;
    }
    const parameter = readParameterKey(membership.sql, index);
    if (
      Object.getOwnPropertyDescriptor(membership.params, parameter.key) ===
      undefined
    ) {
      throw new Error(
        `Membership SQL for ${membership.key} contains an unbound parameter`
      );
    }
    usedParams.add(parameter.key);
    sql += `:${namespace}_${parameter.key}`;
    index = parameter.nextIndex;
  }
  return {
    sql,
    params: Object.fromEntries(
      Array.from(usedParams).map((key) => [
        `${namespace}_${key}`,
        membership.params[key]
      ])
    )
  };
}

export class UserGroupsDb extends LazyDbAccessCompatibleService {
  async findMembershipKeysOutsideContainingGroup(
    containingGroup: GroupMembershipSql,
    containedGroups: readonly GroupMembershipSql[],
    ctx: RequestContext
  ): Promise<string[]> {
    if (!containedGroups.length) {
      return [];
    }

    const timerName = `${this.constructor.name}->findMembershipKeysOutsideContainingGroup`;
    ctx.timer?.start(timerName);
    try {
      // Each generated WITH block is scoped inside its own derived table, so
      // repeated CTE names cannot collide. Bind names do share the outer
      // statement scope and therefore must be namespaced.
      const containing = namespaceMembershipParams(
        containingGroup,
        'containing'
      );
      const params: Record<string, unknown> = { ...containing.params };
      const containedQueries = containedGroups.map((membership, index) => {
        const namespace = `contained_${index}`;
        const namespaced = namespaceMembershipParams(membership, namespace);
        const keyParam = `${namespace}_key`;
        params[keyParam] = membership.key;
        Object.assign(params, namespaced.params);
        return `select :${keyParam} as membership_key, members.profile_id
                  from (${namespaced.sql}
                        select profile_id from user_groups_view) members`;
      });

      const rows = await this.db.execute<{ membership_key: string }>(
        `select distinct contained.membership_key
           from (${containedQueries.join(' union all ')}) contained
           left join (${containing.sql}
                      select profile_id from user_groups_view) containing
             on containing.profile_id = contained.profile_id
          where containing.profile_id is null`,
        params,
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
      return rows.map((row) => row.membership_key);
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async save(
    entity: Omit<UserGroupEntity, 'is_pure_profile_group'>,
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `
          insert into ${USER_GROUPS_TABLE} (id,
                                            name,
                                            cic_min,
                                            cic_max,
                                            cic_user,
                                            cic_direction,
                                            rep_min,
                                            rep_max,
                                            rep_user,
                                            rep_direction,
                                            rep_category,
                                            tdh_min,
                                            tdh_max,
                                            tdh_inclusion_strategy,
                                            level_min,
                                            level_max,
                                            created_at,
                                            created_by,
                                            owns_meme,
                                            owns_meme_tokens,
                                            owns_meme_tokens_match_mode,
                                            owns_gradient,
                                            owns_gradient_tokens,
                                            owns_gradient_tokens_match_mode,
                                            owns_nextgen,
                                            owns_nextgen_tokens,
                                            owns_nextgen_tokens_match_mode,
                                            owns_lab,
                                            owns_lab_tokens,
                                            owns_lab_tokens_match_mode,
                                            visible,
                                            profile_group_id,
                                            excluded_profile_group_id,
                                            is_private,
                                            is_direct_message,
                                            is_beneficiary_of_grant_id,
                                            is_beneficiary_of_grant_match_mode,
                                            chain_legacy_uuid)
          values (:id,
                  :name,
                  :cic_min,
                  :cic_max,
                  :cic_user,
                  :cic_direction,
                  :rep_min,
                  :rep_max,
                  :rep_user,
                  :rep_direction,
                  :rep_category,
                  :tdh_min,
                  :tdh_max,
                  :tdh_inclusion_strategy,
                  :level_min,
                  :level_max,
                  :created_at,
                  :created_by,
                  :owns_meme,
                  :owns_meme_tokens,
                  :owns_meme_tokens_match_mode,
                  :owns_gradient,
                  :owns_gradient_tokens,
                  :owns_gradient_tokens_match_mode,
                  :owns_nextgen,
                  :owns_nextgen_tokens,
                  :owns_nextgen_tokens_match_mode,
                  :owns_lab,
                  :owns_lab_tokens,
                  :owns_lab_tokens_match_mode,
                  :visible,
                  :profile_group_id,
                  :excluded_profile_group_id,
                  :is_private,
                  :is_direct_message,
                  :is_beneficiary_of_grant_id,
                  :is_beneficiary_of_grant_match_mode,
                  :chain_legacy_uuid)
    `,
      { ...entity, chain_legacy_uuid: chainLegacyUuidOf(entity.id) },
      { wrappedConnection: connection }
    );
  }

  async insertGroupEntriesAndGetGroupIds(
    addresses: string[],
    connection: ConnectionWrapper<any>
  ): Promise<{ profile_group_id: string }> {
    const profile_group_id = randomUUID();
    // In address order, so two writers listing the same addresses give them
    // identities, and lock them, in the same order.
    const distinctAddresses = collections
      .distinct(addresses.map((w) => w.toLowerCase()))
      .sort((a, b) => (a < b ? -1 : Number(a > b)));
    if (addresses.length) {
      const chunkSize = 100;
      for (let i = 0; i < distinctAddresses.length; i += chunkSize) {
        const chunkOfAddresses = distinctAddresses.slice(i, i + chunkSize);
        const identities =
          await identitiesDb.getEverythingRelatedToIdentitiesByAddresses(
            chunkOfAddresses,
            connection
          );
        // An address with no identity, or whose row has no profile id, gets
        // one; a group never lists a null profile id.
        const missingIdentities = chunkOfAddresses.filter(
          (a) => !identities[a]?.identity.profile_id
        );
        const given = await identitiesDb.insertIdentitiesOnAddressesOnly(
          missingIdentities,
          connection,
          Time.currentMillis()
        );
        const current =
          await identitiesDb.getEverythingRelatedToIdentitiesByAddresses(
            chunkOfAddresses,
            connection
          );
        const profileIdOf = (a: string) =>
          given.get(a) ?? current[a]?.identity.profile_id ?? null;
        // An address held by an identity of several wallets that has no
        // profile id can't be listed: refused, never left out.
        const withoutProfile = chunkOfAddresses.filter((a) => !profileIdOf(a));
        if (withoutProfile.length) {
          throw new BadRequestException(
            `These addresses have no profile to list in a group: ${withoutProfile.join(', ')}`
          );
        }
        const profileIds = collections.distinct(
          chunkOfAddresses.map((a) => profileIdOf(a)!)
        );
        const alreadyInsertedProfileIds = await this.db
          .execute<{
            profile_id: string;
          }>(
            `select profile_id from ${PROFILE_GROUPS_TABLE} where profile_id in (:profileIds) and profile_group_id = :profile_group_id`,
            { profileIds, profile_group_id },
            { wrappedConnection: connection }
          )
          .then((it) => it.map((it) => it.profile_id));
        const missingProfileIds = profileIds.filter(
          (it) => !alreadyInsertedProfileIds.includes(it)
        );
        if (missingProfileIds.length) {
          // On the group's connection: a later chunk refused rolls these
          // back with the memberships.
          await this.insertGroupChanges(missingProfileIds, connection);
          let sql = `insert into ${PROFILE_GROUPS_TABLE} (profile_group_id, profile_id)
                 values `;
          for (const profileId of missingProfileIds) {
            sql += `(${mysql.escape(profile_group_id)}, ${mysql.escape(
              profileId
            )}),`;
          }
          await this.db.execute(sql.slice(0, sql.length - 1), undefined, {
            wrappedConnection: connection
          });
        }
      }
    }
    return { profile_group_id };
  }

  async getById(
    id: string,
    authenticatedUserId: string | null,
    eligibleGroupIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<UserGroupEntity | null> {
    const opts = connection ? { wrappedConnection: connection } : undefined;
    return this.db
      .execute<UserGroupEntity>(
        `select * from ${USER_GROUPS_TABLE} where id = :id and (is_private is false or (created_by = :authenticatedUserId ${
          eligibleGroupIds.length ? ` or id in (:eligibleGroupIds)` : ``
        }))`,
        { id, authenticatedUserId, eligibleGroupIds },
        opts
      )
      .then((res) => res[0] ?? null);
  }

  async getByIdWithoutVisibilityCheck(
    id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<UserGroupEntity | null> {
    const opts = connection ? { wrappedConnection: connection } : undefined;
    return this.db
      .execute<UserGroupEntity>(
        `select * from ${USER_GROUPS_TABLE} where id = :id`,
        { id },
        opts
      )
      .then((res) => res[0] ?? null);
  }

  async lockForVisibilityChange(
    id: string,
    connection: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `select id from ${USER_GROUPS_TABLE} where id=:id for update`,
      { id },
      { wrappedConnection: connection }
    );
  }

  async reserveVisibilityRequest(
    id: string,
    payloadHash: string,
    connection: ConnectionWrapper<any>
  ): Promise<boolean> {
    const options = { wrappedConnection: connection };
    await this.db.execute(
      `insert into ${USER_GROUP_VISIBILITY_REQUESTS_TABLE} (id, payload_hash) values (:id, :payloadHash) on duplicate key update id=id`,
      { id, payloadHash },
      options
    );
    const receipt = await this.db.oneOrNull<UserGroupVisibilityRequestEntity>(
      `select payload_hash, completed from ${USER_GROUP_VISIBILITY_REQUESTS_TABLE} where id=:id for update`,
      { id },
      options
    );
    if (!receipt)
      throw new Error('Group visibility request receipt is missing');
    if (receipt.payload_hash !== payloadHash) {
      throw new CustomApiCompliantException(
        409,
        'Idempotency key was used for a different group save'
      );
    }
    return Boolean(receipt.completed);
  }

  async completeVisibilityRequest(
    id: string,
    connection: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `update ${USER_GROUP_VISIBILITY_REQUESTS_TABLE} set completed=true where id=:id`,
      { id },
      { wrappedConnection: connection }
    );
  }

  /**
   * Reads a request's receipt from the primary, without reserving or
   * locking it, so a receipt committed a moment ago is seen.
   */
  async findVisibilityRequest(
    id: string,
    ctx: RequestContext
  ): Promise<Pick<
    UserGroupVisibilityRequestEntity,
    'payload_hash' | 'completed'
  > | null> {
    return this.db.oneOrNull(
      `select payload_hash, completed from ${USER_GROUP_VISIBILITY_REQUESTS_TABLE} where id=:id`,
      { id },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
  }

  async changeVisibilityAndSetId(
    {
      currentId,
      newId,
      visibility
    }: { currentId: string; newId: string | null; visibility: boolean },
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `update ${USER_GROUPS_TABLE} set visible = :visible where id = :currentId`,
      { currentId, visible: visibility },
      { wrappedConnection: connection }
    );
    if (newId) {
      await this.db.execute(
        `update ${USER_GROUPS_TABLE} set id = :newId where id = :currentId`,
        { currentId, newId, visible: visibility },
        { wrappedConnection: connection }
      );
    }
  }

  async searchByNameOrAuthor(
    name: string | null,
    authorId: string | null,
    created_at_less_than: number | null,
    includeProfileGroups: boolean,
    authenticatedUserId: string | null,
    eligibleGroupIds: string[],
    ctx: RequestContext
  ): Promise<UserGroupEntity[]> {
    ctx.timer?.start('userGroupsDb->searchByNameOrAuthor');
    let sql = `select * from ${USER_GROUPS_TABLE} where !is_direct_message and visible is true and (is_private is false or (created_by = :authenticatedUserId ${
      eligibleGroupIds.length ? ` or id in (:eligibleGroupIds)` : ``
    })) `;
    const params: Record<string, any> = {
      authenticatedUserId,
      eligibleGroupIds
    };
    if (!includeProfileGroups) {
      sql += ` and is_pure_profile_group is false `;
    }
    if (name) {
      sql += ` and name like :name `;
      params.name = `%${name}%`;
    }
    if (authorId) {
      sql += ` and created_by = :created_by `;
      params.created_by = authorId;
    }
    if (created_at_less_than) {
      sql += ` and created_at < :created_at_less_than `;
      params.created_at_less_than = new Date(created_at_less_than);
    }
    sql += ` order by created_at desc limit 20`;
    const result = await this.db.execute<UserGroupEntity>(sql, params);
    ctx.timer?.stop('userGroupsDb->searchByNameOrAuthor');
    return result;
  }

  async deleteById(id: string, connection: ConnectionWrapper<any>) {
    await this.db.execute(
      `delete from ${USER_GROUPS_TABLE} where id = :id`,
      { id },
      { wrappedConnection: connection }
    );
  }

  async getByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<UserGroupEntity[]> {
    if (!ids.length) {
      return [];
    }

    // Deduplicate IDs to reduce query size
    const uniqueIds = collections.distinct(ids);

    ctx.timer?.start('userGroupsDb->getByIds');

    // For very large lists, batch the queries to avoid parameter limits
    if (uniqueIds.length > 100) {
      const batches = [];
      for (let i = 0; i < uniqueIds.length; i += 100) {
        batches.push(uniqueIds.slice(i, i + 100));
      }

      const readBatch = (batchIds: string[]) =>
        this.db.execute<UserGroupEntity>(
          `
            select *
            from ${USER_GROUPS_TABLE} 
            where id in (:ids) and visible = true
            `,
          { ids: batchIds },
          { wrappedConnection: ctx?.connection }
        );
      const results: UserGroupEntity[][] = [];
      if (ctx.connection) {
        // One bound primary connection cannot execute concurrent statements.
        for (const batch of batches) results.push(await readBatch(batch));
      } else {
        results.push(...(await Promise.all(batches.map(readBatch))));
      }

      ctx.timer?.stop('userGroupsDb->getByIds');
      return results.flat();
    }

    const result = await this.db.execute<UserGroupEntity>(
      `
      select *
      from ${USER_GROUPS_TABLE} 
      where id in (:ids) and visible = true
      `,
      { ids: uniqueIds },
      { wrappedConnection: ctx?.connection }
    );
    ctx.timer?.stop('userGroupsDb->getByIds');
    return result;
  }

  async getIdentityByProfileId(
    profileId: string,
    ctx?: RequestContext
  ): Promise<IdentityEntity | null> {
    const res = await this.db.oneOrNull<IdentityEntity>(
      `
      select * from ${IDENTITIES_TABLE} where profile_id = :profileId
    `,
      { profileId },
      { wrappedConnection: ctx?.connection }
    );
    if (!res) {
      return null;
    }
    return {
      ...res,
      cic: +res.cic,
      rep: +res.rep,
      tdh: +res.tdh,
      xtdh: +res.xtdh,
      level_raw: +res.level_raw
    };
  }

  async getGivenCicAndRep(
    profileId: string,
    ctx?: RequestContext
  ): Promise<{ cic: number; rep: number }> {
    return this.db
      .execute<{
        matter: string;
        rating: number;
      }>(
        `select matter, sum(rating) as rating from ratings where rater_profile_id = :profileId${withoutHelpBotCreditsSql()} group by 1`,
        { profileId },
        { wrappedConnection: ctx?.connection }
      )
      .then((res) =>
        res.reduce(
          (acc, { matter, rating }) => {
            if (matter === RateMatter.CIC) {
              acc.cic += rating;
            }
            if (matter === RateMatter.REP) {
              acc.rep += rating;
            }
            return acc;
          },
          { cic: 0, rep: 0 }
        )
      );
  }

  async getGroupsUserIsEligibleByIdentity({
    profileId,
    ctx
  }: {
    profileId: string;
    ctx?: RequestContext;
  }): Promise<string[]> {
    const sql = `
    select distinct ug.id as group_id 
    from (
      select profile_group_id 
      from ${PROFILE_GROUPS_TABLE} 
      where profile_id = :profileId
    ) pg
    inner join ${USER_GROUPS_TABLE} ug 
      on ug.profile_group_id = pg.profile_group_id
      and ug.visible = 1;
  `.trim();

    return this.db
      .execute<{
        group_id: string;
      }>(sql, { profileId }, { wrappedConnection: ctx?.connection })
      .then((res) => res.map((it) => it.group_id));
  }

  async getGroupsUserIsExcludedFromByIdentity({
    profileId,
    ctx
  }: {
    profileId: string;
    ctx?: RequestContext;
  }): Promise<string[]> {
    const sql = `
    select distinct ug.id as group_id
    from (
      select profile_group_id 
      from ${PROFILE_GROUPS_TABLE} 
      where profile_id = :profileId
    ) pg
    inner join ${USER_GROUPS_TABLE} ug 
      on ug.excluded_profile_group_id = pg.profile_group_id
  `.trim();

    return this.db
      .execute<{
        group_id: string;
      }>(sql, { profileId }, { wrappedConnection: ctx?.connection })
      .then((res) => res.map((it) => it.group_id));
  }

  async getRatings(
    profileId: string,
    users: string[],
    categories: string[],
    ctx?: RequestContext
  ): Promise<
    {
      rater_profile_id: string;
      matter_target_id: string;
      matter: RateMatter;
      matter_category: string;
      rating: number;
    }[]
  > {
    if (!users.length && !categories.length) {
      return [];
    }
    const parts: string[] = [];
    if (users.length) {
      parts.push(`
      SELECT rater_profile_id,
             matter_target_id,
             matter,
             matter_category,
             rating
      FROM  ${RATINGS_TABLE}
      WHERE rater_profile_id  = :profileId
        AND matter_target_id IN (:users)
    `);

      parts.push(`
      SELECT rater_profile_id,
             matter_target_id,
             matter,
             matter_category,
             rating
      FROM  ${RATINGS_TABLE}
      WHERE matter_target_id  = :profileId
        AND rater_profile_id IN (:users)
    `);
    }
    if (categories.length) {
      parts.push(`
      SELECT rater_profile_id,
             matter_target_id,
             matter,
             matter_category,
             rating
      FROM  ${RATINGS_TABLE}
      WHERE matter          = 'REP'
        AND matter_category IN (:categories)
        AND matter_target_id = :profileId
    `);

      parts.push(`
      SELECT rater_profile_id,
             matter_target_id,
             matter,
             matter_category,
             rating
      FROM  ${RATINGS_TABLE}
      WHERE matter          = 'REP'
        AND matter_category IN (:categories)
        AND rater_profile_id = :profileId
    `);
    }
    const sql = `select distinct all_res.* from (${parts.join(' UNION ALL ')}) all_res`;
    return this.db.execute<{
      rater_profile_id: string;
      matter_target_id: string;
      matter: RateMatter;
      matter_category: string;
      rating: number;
    }>(
      sql,
      { profileId, users, categories },
      { wrappedConnection: ctx?.connection }
    );
  }

  async migrateProfileIdsInGroups(
    old_profile_id: string,
    new_profile_id: string,
    connectionHolder: ConnectionWrapper<any>
  ) {
    await inSequence([
      () =>
        this.db.execute(
          `update ${USER_GROUPS_TABLE} set created_by = :new_profile_id where created_by = :old_profile_id`,
          { old_profile_id, new_profile_id },
          { wrappedConnection: connectionHolder }
        ),
      () =>
        this.db.execute(
          `update ${USER_GROUPS_TABLE} set cic_user = :new_profile_id where cic_user = :old_profile_id`,
          { old_profile_id, new_profile_id },
          { wrappedConnection: connectionHolder }
        ),
      () =>
        this.db.execute(
          `update ${USER_GROUPS_TABLE} set rep_user = :new_profile_id where rep_user = :old_profile_id`,
          { old_profile_id, new_profile_id },
          { wrappedConnection: connectionHolder }
        )
    ]);
  }

  async findIdentityGroupsIdsAndIdentityCountsByGroupIds(
    groupIds: string[],
    ctx: RequestContext
  ): Promise<
    Record<
      string,
      {
        identity_group_id: string | null;
        identity_count: number;
        excluded_identity_group_id: string | null;
        excluded_identity_count: number;
      }
    >
  > {
    if (!groupIds.length) {
      return {};
    }
    return Promise.all([
      this.db.execute<{
        group_id: string;
        identity_group_id: string;
        identity_count: number;
      }>(
        `select g.id as group_id, pg.profile_group_id as identity_group_id, count(pg.profile_id) as identity_count from ${USER_GROUPS_TABLE} g 
        join ${PROFILE_GROUPS_TABLE} pg on g.profile_group_id = pg.profile_group_id where g.id in (:groupIds) group by 1, 2`,
        { groupIds },
        { wrappedConnection: ctx.connection }
      ),
      this.db.execute<{
        group_id: string;
        excluded_identity_group_id: string;
        excluded_identity_count: number;
      }>(
        `select g.id as group_id, pg.profile_group_id as excluded_identity_group_id, count(pg.profile_id) as excluded_identity_count from ${USER_GROUPS_TABLE} g 
        join ${PROFILE_GROUPS_TABLE} pg on g.excluded_profile_group_id = pg.profile_group_id where g.id in (:groupIds) group by 1, 2`,
        { groupIds },
        { wrappedConnection: ctx.connection }
      )
    ]).then((results) => {
      const [res1, res2] = results;
      const includedIdentities = res1.reduce(
        (acc, { group_id, identity_group_id, identity_count }) => {
          acc[group_id] = { identity_group_id, identity_count };
          return acc;
        },
        {} as Record<
          string,
          { identity_group_id: string; identity_count: number }
        >
      );
      const excludedIdentities = res2.reduce(
        (
          acc,
          { group_id, excluded_identity_group_id, excluded_identity_count }
        ) => {
          acc[group_id] = {
            excluded_identity_group_id,
            excluded_identity_count
          };
          return acc;
        },
        {} as Record<
          string,
          {
            excluded_identity_group_id: string;
            excluded_identity_count: number;
          }
        >
      );
      const keys = collections.distinct([
        ...Object.keys(includedIdentities),
        ...Object.keys(excludedIdentities)
      ]);
      return keys.reduce(
        (acc, key) => {
          acc[key] = {
            identity_group_id:
              includedIdentities[key]?.identity_group_id ?? null,
            identity_count: includedIdentities[key]?.identity_count ?? 0,
            excluded_identity_group_id:
              excludedIdentities[key]?.excluded_identity_group_id ?? null,
            excluded_identity_count:
              excludedIdentities[key]?.excluded_identity_count ?? 0
          };
          return acc;
        },
        {} as Record<
          string,
          {
            identity_group_id: string | null;
            identity_count: number;
            excluded_identity_group_id: string | null;
            excluded_identity_count: number;
          }
        >
      );
    });
  }

  async findUserGroupsIdentityGroupPrimaryAddresses(
    identityGroupId: string
  ): Promise<string[]> {
    return this.db
      .execute<{ address: string }>(
        `select i.primary_address as address from ${PROFILE_GROUPS_TABLE} pg 
        join ${IDENTITIES_TABLE} i on i.profile_id = pg.profile_id where pg.profile_group_id = :identityGroupId`,
        { identityGroupId }
      )
      .then((res) => res.map((it) => it.address));
  }

  async findUserGroupsIdentityGroupProfileIds(
    identityGroupIds: string[]
  ): Promise<Record<string, string[]>> {
    if (!identityGroupIds.length) {
      return {};
    }
    return this.db
      .execute<{ profile_group_id: string; profile_id: string }>(
        `select distinct profile_group_id, profile_id
         from ${PROFILE_GROUPS_TABLE}
         where profile_group_id in (:identityGroupIds)`,
        { identityGroupIds: collections.distinct(identityGroupIds) }
      )
      .then((res) =>
        res.reduce(
          (acc, it) => {
            const profileIds = acc[it.profile_group_id] ?? [];
            profileIds.push(it.profile_id);
            acc[it.profile_group_id] = profileIds;
            return acc;
          },
          {} as Record<string, string[]>
        )
      );
  }

  async findProfileGroupsWhereProfileIdIn(
    profileId: string,
    connectionHolder: ConnectionWrapper<any>
  ): Promise<string[]> {
    return await this.db
      .execute<{ profile_group_id: string }>(
        `
      select profile_group_id from ${PROFILE_GROUPS_TABLE} where profile_id = :profileId
    `,
        { profileId },
        { wrappedConnection: connectionHolder }
      )
      .then((result) => result.map((it) => it.profile_group_id));
  }

  async deleteProfileIdsInProfileGroups(
    profileIds: string[],
    connectionHolder: ConnectionWrapper<any>
  ) {
    if (!profileIds.length) {
      return;
    }
    await this.insertGroupChanges(profileIds);
    await this.db.execute(
      `delete from ${PROFILE_GROUPS_TABLE} where profile_id in (:profileIds)`,
      { profileIds },
      { wrappedConnection: connectionHolder }
    );
  }

  async insertProfileIdsInProfileGroups(
    targetIdentity: string,
    profileGroupIds: string[],
    connection: ConnectionWrapper<any>
  ) {
    if (!profileGroupIds.length) {
      return;
    }
    const sql = `insert into ${PROFILE_GROUPS_TABLE} (profile_group_id, profile_id) values ${profileGroupIds
      .map(
        (profileGroupId) =>
          `(${mysql.escape(profileGroupId)}, ${mysql.escape(targetIdentity)}) `
      )
      .join(',')}`;
    await this.insertGroupChanges([targetIdentity]);
    await this.db.execute(sql, undefined, {
      wrappedConnection: connection
    });
  }

  async getAllProfileOwnedTokensByProfileIdGroupedByContract(
    profileId: string,
    ctx: RequestContext
  ): Promise<Record<string, string[]>> {
    ctx.timer?.start(
      'userGroupsDb->getAllProfileOwnedTokensByProfileIdGroupedByContract'
    );
    // Plain row select grouped in JS instead of GROUP_CONCAT, which silently
    // truncates at group_concat_max_len for identities with many tokens.
    const result = await this.db
      .execute<{
        contract: string;
        token_id: string | number;
      }>(
        `
        select o.contract as contract, o.token_id as token_id
        from ${IDENTITIES_TABLE} i
                 join ${ADDRESS_CONSOLIDATION_KEY} ack on ack.consolidation_key = i.consolidation_key
                 join ${NFT_OWNERS_TABLE} o on o.wallet = ack.address
        where i.profile_id = :profileId
        `,
        { profileId },
        { wrappedConnection: ctx.connection }
      )
      .then((res) =>
        res.reduce(
          (acc, it) => {
            const contract = it.contract.toLowerCase();
            const tokenIds = acc[contract] ?? [];
            tokenIds.push(`${it.token_id}`.toLowerCase());
            acc[contract] = tokenIds;
            return acc;
          },
          {} as Record<string, string[]>
        )
      );
    ctx.timer?.stop(
      'userGroupsDb->getAllProfileOwnedTokensByProfileIdGroupedByContract'
    );
    return result;
  }

  async getAllWaveRelatedGroups(ctx: RequestContext): Promise<string[]> {
    ctx.timer?.start('userGroupsDb->getAllWaveRelatedGroups');
    const result = await this.db.execute<{
      id: string;
    }>(
      `
        select distinct id from (
          select w.visibility_group_id as id from ${legacyGetView(WAVES_TABLE)} w
          union all
          select w.admin_group_id as id from ${legacyGetView(WAVES_TABLE)} w
          union all
          select w.chat_group_id as id from ${legacyGetView(WAVES_TABLE)} w
          union all
          select w.participation_group_id as id from ${legacyGetView(WAVES_TABLE)} w
          union all
          select w.voting_group_id as id from ${legacyGetView(WAVES_TABLE)} w
          union all
          select json_unquote(json_extract(c.participation_config,'$.group_id')) as id
          from ${COMPETITIONS_TABLE} c where json_type(json_extract(c.participation_config,'$.group_id'))='STRING'
          union all
          select json_unquote(json_extract(c.voting_config,'$.group_id')) as id
          from ${COMPETITIONS_TABLE} c where json_type(json_extract(c.voting_config,'$.group_id'))='STRING'
          union all
          select wcg.community_group_id as id from ${WAVE_CURATIONS_TABLE} wcg
        ) x where id is not null
        `,
      undefined,
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('userGroupsDb->getAllWaveRelatedGroups');
    return result.map((it) => it.id);
  }

  async findFollowersOfUserInGroups(
    userId: string,
    groupIds: string[],
    ctx: RequestContext
  ): Promise<string[]> {
    if (!groupIds.length) {
      return [];
    }

    return await this.db
      .execute<{ subscriber_id: string }>(
        `select distinct isub.subscriber_id from ${IDENTITY_SUBSCRIPTIONS_TABLE} isub
          join ${PROFILE_GROUPS_TABLE} pg on isub.subscriber_id = pg.profile_id
          join ${USER_GROUPS_TABLE} ug on pg.profile_group_id = ug.profile_group_id
          where isub.target_id = :userId
          and ug.id in (:groupIds)
        `,
        { userId, groupIds },
        { wrappedConnection: ctx.connection }
      )
      .then((res) => res.map((it) => it.subscriber_id));
  }

  async findIdentitiesInGroups(
    groupIds: string[],
    ctx: RequestContext
  ): Promise<string[]> {
    return await this.db
      .execute<{ profile_id: string }>(
        `
          SELECT DISTINCT pg.profile_id
          FROM ${PROFILE_GROUPS_TABLE} pg
          JOIN ${USER_GROUPS_TABLE} ug ON pg.profile_group_id = ug.profile_group_id
          WHERE ug.id IN (:groupIds);
      `,
        { groupIds },
        { wrappedConnection: ctx.connection }
      )
      .then((res) => res.map((it) => it.profile_id));
  }

  async findIdentityGroupMemberships(
    { groupIds, profileIds }: { groupIds: string[]; profileIds: string[] },
    ctx: RequestContext
  ): Promise<IdentityGroupMembership[]> {
    if (!groupIds.length || !profileIds.length) {
      return [];
    }

    const timerName = `${this.constructor.name}->findIdentityGroupMemberships`;
    try {
      ctx.timer?.start(timerName);
      const distinctProfileIds = Array.from(new Set(profileIds));
      const memberships: IdentityGroupMembership[] = [];
      for (
        let index = 0;
        index < distinctProfileIds.length;
        index += IDENTITY_GROUP_MEMBERSHIP_LOOKUP_BATCH_SIZE
      ) {
        const profileIdBatch = distinctProfileIds.slice(
          index,
          index + IDENTITY_GROUP_MEMBERSHIP_LOOKUP_BATCH_SIZE
        );
        const batchMemberships = await this.db
          .execute<{ group_id: string; profile_id: string }>(
            `
          SELECT DISTINCT ug.id AS group_id, pg.profile_id
          FROM ${PROFILE_GROUPS_TABLE} pg
          JOIN ${USER_GROUPS_TABLE} ug ON pg.profile_group_id = ug.profile_group_id
          WHERE ug.id IN (:groupIds)
            AND pg.profile_id IN (:profileIds)
      `,
            { groupIds, profileIds: profileIdBatch },
            { wrappedConnection: ctx.connection }
          )
          .then((res) =>
            res.map((it) => ({
              groupId: it.group_id,
              profileId: it.profile_id
            }))
          );
        memberships.push(...batchMemberships);
      }
      return memberships;
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async findIdentityGroupMembershipPage(
    {
      groupIds,
      after
    }: {
      groupIds: string[];
      after: IdentityGroupMembership | null;
    },
    ctx: RequestContext
  ): Promise<IdentityGroupMembershipPage> {
    if (!groupIds.length) {
      return { memberships: [], nextCursor: null };
    }

    const timerName = `${this.constructor.name}->findIdentityGroupMembershipPage`;
    try {
      ctx.timer?.start(timerName);
      const rows = await this.db.execute<{
        group_id: string;
        profile_id: string;
      }>(
        `
          SELECT DISTINCT ug.id AS group_id, pg.profile_id
          FROM ${PROFILE_GROUPS_TABLE} pg
          JOIN ${USER_GROUPS_TABLE} ug ON pg.profile_group_id = ug.profile_group_id
          WHERE ug.id IN (:groupIds)
          ${
            after
              ? `AND (
                   ug.id > :afterGroupId
                   OR (ug.id = :afterGroupId AND pg.profile_id > :afterProfileId)
                 )`
              : ''
          }
          ORDER BY ug.id ASC, pg.profile_id ASC
          LIMIT :limit
      `,
        {
          groupIds,
          ...(after
            ? {
                afterGroupId: after.groupId,
                afterProfileId: after.profileId
              }
            : {}),
          limit: IDENTITY_GROUP_MEMBERSHIP_PAGE_SIZE + 1
        },
        { wrappedConnection: ctx.connection }
      );
      const hasNextPage = rows.length > IDENTITY_GROUP_MEMBERSHIP_PAGE_SIZE;
      const memberships = rows
        .slice(0, IDENTITY_GROUP_MEMBERSHIP_PAGE_SIZE)
        .map((row) => ({
          groupId: row.group_id,
          profileId: row.profile_id
        }));
      return {
        memberships,
        nextCursor: hasNextPage ? (memberships.at(-1) ?? null) : null
      };
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  public async findDirectMessageGroup(
    addresses: string[],
    ctx: RequestContext
  ): Promise<UserGroupEntity | null> {
    if (!addresses.length) return null;

    const addressPlaceholders = addresses
      .map((_, idx) => `:a${idx}`)
      .join(', ');

    const count = addresses.length;

    const sql = `
      WITH filtered_groups AS (
        SELECT
          pg.profile_group_id,
          COUNT(DISTINCT CASE WHEN i.primary_address IN (${addressPlaceholders}) THEN i.primary_address END) AS matched_count,
          COUNT(DISTINCT i.primary_address) AS total_count
        FROM ${PROFILE_GROUPS_TABLE} pg
        JOIN ${IDENTITIES_TABLE} i ON i.profile_id = pg.profile_id
        GROUP BY pg.profile_group_id
        HAVING matched_count = :count AND total_count = :count
      )
      SELECT cg.*
      FROM ${USER_GROUPS_TABLE} cg
      JOIN filtered_groups fg ON fg.profile_group_id = cg.profile_group_id
      WHERE cg.is_private = TRUE AND cg.is_direct_message = TRUE
      LIMIT 1;
    `;

    const params: Record<string, any> = {
      count
    };

    addresses.forEach((id, idx) => {
      params[`a${idx}`] = id;
    });

    const results = await this.db.execute<UserGroupEntity>(sql, params, {
      wrappedConnection: ctx.connection
    });

    return results[0] ?? null;
  }

  async profileHasRecentGroupChanges(profileId: string, interval: Time) {
    const latestChangeMillis =
      await this.getLatestProfileGroupChangeMillis(profileId);
    return (
      latestChangeMillis !== null &&
      latestChangeMillis > Time.now().minus(interval).toMillis()
    );
  }

  async getLatestProfileGroupChangeMillis(
    profileId: string
  ): Promise<number | null> {
    return await this.db
      .oneOrNull<{
        chg_time: number | string | null;
      }>(
        `select max(chg_time) as chg_time from ${PROFILE_GROUP_CHANGES} where profile_id = :profileId`,
        { profileId },
        { forcePool: DbPoolName.WRITE }
      )
      .then((it) => {
        if (it?.chg_time === null || it?.chg_time === undefined) {
          return null;
        }
        const parsed = Number(it.chg_time);
        return Number.isFinite(parsed) ? parsed : null;
      });
  }

  async insertGroupChanges(
    profileIds: string[],
    connection?: ConnectionWrapper<any>
  ) {
    if (!profileIds.length) return null;
    const currentMillis = Time.currentMillis();
    const chunkSize = 1000;
    const opts = connection ? { wrappedConnection: connection } : undefined;
    for (let i = 0; i < profileIds.length; i += chunkSize) {
      const chunk = profileIds.slice(i, i + chunkSize);
      const sql = `INSERT INTO ${PROFILE_GROUP_CHANGES} (profile_id, chg_time) values ${chunk.map((profileId) => `(${mysql.escape(profileId)}, ${currentMillis})`).join(', ')}`;
      await this.db.execute(sql, undefined, opts);
    }
  }

  async findBeneficiaryGrantGroupIdsForProfile(
    param: {
      beneficiaryGrantGroups: BeneficiaryGrantGroupCriteria[];
      profileId: string;
    },
    ctx: RequestContext
  ): Promise<string[]> {
    if (!param.beneficiaryGrantGroups.length) {
      return [];
    }
    ctx.timer?.start(
      `${this.constructor.name}->findBeneficiaryGrantGroupIdsForProfile`
    );
    try {
      const requestedGroupsSql = param.beneficiaryGrantGroups
        .map(
          (group) => `
            SELECT
              ${mysql.escape(group.groupId)} AS group_id,
              ${mysql.escape(group.grantId)} AS grant_id,
              ${mysql.escape(group.matchMode)} AS match_mode
          `
        )
        .join(' UNION ALL ');
      const dbResults = await this.db.execute<{ group_id: string }>(
        `
              WITH requested_groups AS (
                ${requestedGroupsSql}
              )
              SELECT DISTINCT group_id
              FROM (
                SELECT DISTINCT rg.group_id AS group_id
                FROM requested_groups rg
                  JOIN ${XTDH_GRANTS_TABLE} xg ON xg.id = rg.grant_id
                  JOIN ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto ON eto.\`partition\` = xg.target_partition
                  JOIN ${ADDRESS_CONSOLIDATION_KEY} ack ON ack.address = eto.owner
                  JOIN ${IDENTITIES_TABLE} i ON i.consolidation_key = ack.consolidation_key
                WHERE i.profile_id = :profileId
                  AND xg.status = 'GRANTED'
                  AND xg.token_mode = 'ALL'
                  AND rg.match_mode = 'ANY_TOKEN'
                UNION ALL
                SELECT DISTINCT rg.group_id AS group_id
                FROM requested_groups rg
                  JOIN ${XTDH_GRANTS_TABLE} xg ON xg.id = rg.grant_id
                  JOIN ${XTDH_GRANT_TOKENS_TABLE} xtk ON xg.token_mode = 'INCLUDE' AND xtk.tokenset_id = xg.tokenset_id AND xtk.target_partition = xg.target_partition
                  JOIN ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto ON eto.\`partition\` = xg.target_partition AND eto.token_id = xtk.token_id
                  JOIN ${ADDRESS_CONSOLIDATION_KEY} ack ON ack.address = eto.owner
                  JOIN ${IDENTITIES_TABLE} i ON i.consolidation_key = ack.consolidation_key
                WHERE i.profile_id = :profileId
                  AND xg.status = 'GRANTED'
                  AND xg.token_mode = 'INCLUDE'
                  AND rg.match_mode = 'ANY_TOKEN'
                UNION ALL
                SELECT rg.group_id AS group_id
                FROM requested_groups rg
                  JOIN ${XTDH_GRANTS_TABLE} xg ON xg.id = rg.grant_id
                  JOIN ${XTDH_GRANT_TOKENS_TABLE} xtk ON xg.token_mode = 'INCLUDE' AND xtk.tokenset_id = xg.tokenset_id AND xtk.target_partition = xg.target_partition
                  JOIN ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto ON eto.\`partition\` = xg.target_partition AND eto.token_id = xtk.token_id
                  JOIN ${ADDRESS_CONSOLIDATION_KEY} ack ON ack.address = eto.owner
                  JOIN ${IDENTITIES_TABLE} i ON i.consolidation_key = ack.consolidation_key
                WHERE i.profile_id = :profileId
                  AND xg.status = 'GRANTED'
                  AND xg.token_mode = 'INCLUDE'
                  AND rg.match_mode = 'ALL_TOKENS'
                GROUP BY rg.group_id, xg.tokenset_id, xg.target_partition
                HAVING COUNT(DISTINCT eto.token_id) = (
                  SELECT COUNT(DISTINCT all_tokens.token_id)
                  FROM ${XTDH_GRANT_TOKENS_TABLE} all_tokens
                  WHERE all_tokens.tokenset_id = xg.tokenset_id
                    AND all_tokens.target_partition = xg.target_partition
                )
              ) eligible_groups
          `,
        { profileId: param.profileId },
        { wrappedConnection: ctx.connection }
      );
      return dbResults.map((it) => it.group_id);
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->findBeneficiaryGrantGroupIdsForProfile`
      );
    }
  }

  async inWhichOfGrantsIsProfileBeneficiary(
    param: {
      beneficiaryGrantIds: string[];
      profileId: string;
    },
    ctx: RequestContext
  ): Promise<string[]> {
    ctx.timer?.start(
      `${this.constructor.name}->inWhichOfGrantsIsProfileBeneficiary`
    );
    try {
      const dbResults = await this.db.execute<{ grant_id: string }>(
        `
              select
                  distinct xg.id as grant_id
              from ${ADDRESS_CONSOLIDATION_KEY} a
                       join ${IDENTITIES_TABLE} i on a.consolidation_key = i.consolidation_key
                       join ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto on eto.owner = a.address
                       join ${XTDH_GRANTS_TABLE} xg on xg.target_partition = eto.\`partition\`
              where i.profile_id = :profileId and xg.status = 'GRANTED' and xg.token_mode = 'ALL'
              and xg.id in (:beneficiaryGrantIds)
              union all
              select
                  distinct xg.id as grant_id
              from ${XTDH_GRANTS_TABLE} xg
                      join ${XTDH_GRANT_TOKENS_TABLE} xtk on xg.token_mode = 'INCLUDE' and xtk.tokenset_id = xg.tokenset_id and xtk.target_partition = xg.target_partition
                      join ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto on eto.\`partition\` = xg.target_partition and eto.token_id = xtk.token_id
                      join ${ADDRESS_CONSOLIDATION_KEY} ack on ack.address = eto.owner
                      join ${IDENTITIES_TABLE} i on i.consolidation_key = ack.consolidation_key
              where i.profile_id = :profileId and xg.status = 'GRANTED' and xg.token_mode = 'INCLUDE'
                and xg.id in (:beneficiaryGrantIds)
          `,
        param,
        { wrappedConnection: ctx.connection }
      );
      return dbResults.map((it) => it.grant_id);
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->inWhichOfGrantsIsProfileBeneficiary`
      );
    }
  }
}

export const userGroupsDb = new UserGroupsDb(dbSupplier);
