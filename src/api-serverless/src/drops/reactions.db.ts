import {
  recordWebSocketEvent,
  withWebSocketMutation
} from '@/websocket-outbox/outbox.db';
import {
  CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
  DROP_REACTIONS_TABLE
} from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { RequestContext } from '../../../request.context';
import {
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../../../sql-executor';
import { ApiDropReaction } from '../generated/models/ApiDropReaction';
import { identityFetcher } from '../identities/identity.fetcher';

export interface DropReactionsResult {
  reactions: ApiDropReaction[];
  context_profile_reaction: string | null;
}

export interface DropReactionCounter {
  reaction: string;
  count: number;
}

export interface DropReactionCountersResult {
  reactions: DropReactionCounter[];
  context_profile_reaction?: string;
}

export interface DropReactionProfileRow {
  reaction: string;
  profile_id: string;
}

function visibleReactionsSql(viewerProfileId: string | null): string {
  if (viewerProfileId === null) return '';
  return `AND NOT EXISTS (
    SELECT 1 FROM ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} b
    WHERE b.blocker_profile_id = :viewerProfileId
      AND b.blocked_profile_id = r.profile_id
  )`;
}

function getChangedRowsFromWriteResult(result: unknown): number {
  if (result != null && typeof result === 'object' && 'changedRows' in result) {
    return Number((result as { changedRows?: unknown }).changedRows ?? 0);
  }
  if (!Array.isArray(result)) {
    return 0;
  }
  const first = result[0] as unknown;
  if (first != null && typeof first === 'object' && 'changedRows' in first) {
    return Number((first as { changedRows?: unknown }).changedRows ?? 0);
  }
  const last = result.at(-1) as unknown;
  return typeof last === 'number' ? last : 0;
}

function getInsertIdFromWriteResult(result: unknown): number {
  if (result != null && typeof result === 'object' && 'insertId' in result) {
    return Number((result as { insertId?: unknown }).insertId ?? 0);
  }
  if (!Array.isArray(result)) {
    return 0;
  }
  const third = result[2] as unknown;
  return typeof third === 'number' ? third : 0;
}

export class ReactionsDb extends LazyDbAccessCompatibleService {
  public async addReaction(
    profileId: string,
    dropId: string,
    waveId: string,
    reaction: string,
    ctx: RequestContext
  ): Promise<boolean> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      ctx.timer?.start(`${this.constructor.name}->addReaction`);
      const result = await this.db.execute(
        `
          INSERT INTO ${DROP_REACTIONS_TABLE}
            (profile_id, drop_id, wave_id, reaction)
          VALUES
            (:profileId, :dropId, :waveId, :reaction)
          ON DUPLICATE KEY UPDATE
            created_at = IF(
              reaction <> VALUES(reaction),
              NOW(),
              created_at
            ),
            reaction = IF(
              reaction <> VALUES(reaction),
              VALUES(reaction),
              reaction
            )
        `,
        {
          profileId,
          dropId,
          waveId,
          reaction
        },
        { wrappedConnection: ctx.connection }
      );
      ctx.timer?.stop(`${this.constructor.name}->addReaction`);
      const affectedRows = this.db.getAffectedRows(result);
      const changedRows = getChangedRowsFromWriteResult(result);
      const insertId = getInsertIdFromWriteResult(result);
      const mutationResult =
        insertId > 0 || affectedRows > 1 || changedRows > 0;
      if (mutationResult)
        await recordWebSocketEvent(
          { type: 'drop', dropId, updateType: 'DROP_REACTION_UPDATE' },
          ctx,
          this.db
        );
      return mutationResult;
    });
  }

  public async removeReaction(
    profileId: string,
    dropId: string,
    waveId: string,
    ctx: RequestContext
  ): Promise<boolean> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      ctx.timer?.start(`${this.constructor.name}->removeReaction`);
      const result = await this.db.execute(
        `DELETE FROM ${DROP_REACTIONS_TABLE}
      WHERE profile_id = :profileId 
        AND drop_id = :dropId 
        AND wave_id = :waveId
      `,
        { profileId, dropId, waveId },
        { wrappedConnection: ctx.connection }
      );
      ctx.timer?.stop(`${this.constructor.name}->removeReaction`);
      const mutationResult = this.db.getAffectedRows(result) > 0;
      if (mutationResult)
        await recordWebSocketEvent(
          { type: 'drop', dropId, updateType: 'DROP_REACTION_UPDATE' },
          ctx,
          this.db
        );
      return mutationResult;
    });
  }

  public async getByDropIds(
    dropIds: string[],
    contextProfileId: string | null,
    ctx: RequestContext,
    forcePool?: DbPoolName
  ): Promise<Map<string, DropReactionsResult>> {
    if (!dropIds.length) {
      return new Map();
    }
    ctx.timer?.start(`${this.constructor.name}->getByDropIds`);

    const rows: Array<{
      drop_id: string;
      reaction: string;
      profile_id: string;
    }> = await this.db.execute(
      `
      SELECT
        drop_id,
        reaction,
        profile_id
      FROM ${DROP_REACTIONS_TABLE} r
      WHERE drop_id IN (:dropIds)
      ${visibleReactionsSql(contextProfileId)}
      ORDER BY drop_id ASC, created_at DESC
      `,
      { dropIds, viewerProfileId: contextProfileId },
      { wrappedConnection: ctx.connection, forcePool }
    );
    if (!rows.length) {
      ctx.timer?.stop(`${this.constructor.name}->getByDropIds`);
      return new Map();
    }
    const profiles = await identityFetcher.getOverviewsByIds(
      Array.from(new Set(rows.map((r) => r.profile_id))),
      ctx
    );

    const result = new Map<string, DropReactionsResult>();

    for (const { drop_id, reaction, profile_id } of rows) {
      const profile = profiles[profile_id];
      if (!profile) continue;
      const entry = result.get(drop_id) ?? {
        reactions: [],
        context_profile_reaction: null
      };
      let bucket = entry.reactions.find((r) => r.reaction === reaction);
      if (!bucket) {
        bucket = { reaction, profiles: [] };
        entry.reactions.push(bucket);
      }
      bucket.profiles.push(profile);
      result.set(drop_id, entry);
    }

    if (contextProfileId) {
      const userRows: Array<{ drop_id: string; reaction: string }> =
        await this.db.execute(
          `
          SELECT drop_id, reaction
          FROM ${DROP_REACTIONS_TABLE}
          WHERE profile_id = :profileId
            AND drop_id IN (:dropIds)
          `,
          { profileId: contextProfileId, dropIds },
          { wrappedConnection: ctx.connection }
        );

      for (const { drop_id, reaction } of userRows) {
        const entry = result.get(drop_id);
        if (entry) {
          entry.context_profile_reaction = reaction;
        }
      }
    }

    ctx.timer?.stop(`${this.constructor.name}->getByDropIds`);

    return result;
  }

  public async getCountersByDropIds(
    dropIds: string[],
    contextProfileId: string | null,
    ctx: RequestContext
  ): Promise<Map<string, DropReactionCountersResult>> {
    if (!dropIds.length) {
      return new Map();
    }
    ctx.timer?.start(`${this.constructor.name}->getCountersByDropIds`);
    try {
      const [counterRows, contextRows] = await Promise.all([
        this.db.execute<{ drop_id: string; reaction: string; cnt: number }>(
          `
          select drop_id, reaction, count(*) as cnt
          from ${DROP_REACTIONS_TABLE} r
          where drop_id in (:dropIds)
          ${visibleReactionsSql(contextProfileId)}
          group by drop_id, reaction
          order by drop_id asc, cnt desc, reaction asc
        `,
          { dropIds, viewerProfileId: contextProfileId },
          { wrappedConnection: ctx.connection }
        ),
        contextProfileId
          ? this.db.execute<{ drop_id: string; reaction: string }>(
              `
              select drop_id, reaction
              from ${DROP_REACTIONS_TABLE}
              where profile_id = :profileId
                and drop_id in (:dropIds)
            `,
              { profileId: contextProfileId, dropIds },
              { wrappedConnection: ctx.connection }
            )
          : Promise.resolve([] as { drop_id: string; reaction: string }[])
      ]);
      const result = new Map<string, DropReactionCountersResult>();
      for (const row of counterRows) {
        const entry = result.get(row.drop_id) ?? { reactions: [] };
        entry.reactions.push({
          reaction: row.reaction,
          count: Number(row.cnt)
        });
        result.set(row.drop_id, entry);
      }
      for (const row of contextRows) {
        const entry = result.get(row.drop_id) ?? { reactions: [] };
        entry.context_profile_reaction = row.reaction;
        result.set(row.drop_id, entry);
      }
      return result;
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getCountersByDropIds`);
    }
  }

  public async getReactionProfilesByDropId(
    dropId: string,
    viewerProfileId: string | null,
    ctx: RequestContext
  ): Promise<DropReactionProfileRow[]> {
    const timerKey = `${this.constructor.name}->getReactionProfilesByDropId`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropReactionProfileRow>(
        `
        select reaction, profile_id
        from ${DROP_REACTIONS_TABLE} r
        where drop_id = :dropId
        ${visibleReactionsSql(viewerProfileId)}
        order by created_at desc
      `,
        { dropId, viewerProfileId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async deleteReactionsByDrop(dropId: string, ctx: RequestContext) {
    await this.db.execute(
      `DELETE FROM ${DROP_REACTIONS_TABLE} WHERE drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
  }

  public async deleteReactionsByWave(waveId: string, ctx: RequestContext) {
    await this.db.execute(
      `DELETE FROM ${DROP_REACTIONS_TABLE} WHERE wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
  }

  public async mergeOnProfileIdChange(
    {
      previous_id,
      new_id
    }: {
      previous_id: string;
      new_id: string;
    },
    ctx: RequestContext
  ) {
    ctx.timer?.start(`${this.constructor.name}->mergeOnProfileIdChange`);
    await this.db.execute(
      `
        delete old_reactions
        from ${DROP_REACTIONS_TABLE} old_reactions
        inner join ${DROP_REACTIONS_TABLE} new_reactions
          on old_reactions.wave_id = new_reactions.wave_id
          and old_reactions.drop_id = new_reactions.drop_id
        where old_reactions.profile_id = :previous_id
          and new_reactions.profile_id = :new_id
      `,
      { previous_id, new_id },
      { wrappedConnection: ctx.connection }
    );
    await this.db.execute(
      `
        update ${DROP_REACTIONS_TABLE} 
        set profile_id = :new_id
        where profile_id = :previous_id
      `,
      { previous_id, new_id },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(`${this.constructor.name}->mergeOnProfileIdChange`);
  }
}

export const reactionsDb = new ReactionsDb(dbSupplier);
