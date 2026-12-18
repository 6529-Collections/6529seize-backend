import {
  ACTIVITY_EVENTS_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  DROP_VOTER_STATE_TABLE,
  DROPS_TABLE,
  IDENTITIES_TABLE,
  TDH_NFT_TABLE,
  WAVE_DROPPER_METRICS_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_VOTING_CREDIT_NFTS_TABLE,
  WAVES_TABLE
} from '@/constants';
import { PageSortDirection } from '@/api/page-request';
import { DbPoolName } from '@/db-query.options';
import { DropType } from '@/entities/IDrop';
import {
  isLegacyCompetitionGetFacadeScope,
  withLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import { DropsDb, LeaderboardSort, WAVE_LOG_QUERY_BUDGET_MS } from './drops.db';
import { resetWaveLogIndexUsable } from './wave-log-index';

describe('DropsDb', () => {
  it('requires public child and parent for a committed receipt', async () => {
    const oneOrNull = jest.fn().mockResolvedValue(null);
    const db = new DropsDb(() => ({ oneOrNull }) as never);
    const connection = {} as never;
    await expect(
      db.findPublicDropReceipt('id', connection)
    ).resolves.toBeNull();
    const [sql, params, options] = oneOrNull.mock.calls[0];
    expect(sql).toContain('w.visibility_group_id is null');
    expect(sql).toContain('access_parent.visibility_group_id is null');
    expect(sql).toContain('access_parent.id = w.parent_wave_id');
    expect(sql).toContain('p.id = w.parent_wave_id');
    expect(sql).toContain('w.is_direct_message = 0');
    expect(sql).toContain('p.is_direct_message = 0');
    expect(params).toEqual({ id: 'id' });
    expect(options).toEqual({ wrappedConnection: connection });
  });

  it('uses the recent search for a full public page and projects its rows in the GET facade', async () => {
    const recent = [{ id: 'later' }, { id: 'earlier' }];
    const execute = jest.fn().mockImplementation(async () => {
      expect(isLegacyCompetitionGetFacadeScope()).toBe(false);
      return recent;
    });
    const repo = new DropsDb(() => ({ execute }) as any);
    const connection = { connection: {} } as any;

    await expect(
      withLegacyCompetitionGetFacade(() =>
        repo.searchDropsInWave(
          { term: '  6529  ', limit: 2, offset: 0 },
          { connection }
        )
      )
    ).resolves.toEqual(recent);

    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params, options] = execute.mock.calls[0];
    expect(sql).toContain('MAX_EXECUTION_TIME(2200)');
    expect(sql).toContain('NO_MERGE(recent_drops)');
    expect(sql).toContain('SKIP_SCAN(candidate idx_drop_wave_created_at)');
    expect(sql).toContain('candidate.created_at >= :recentSince');
    expect(sql).toContain(
      'FORCE INDEX (PRIMARY, idx_drop_part_content_fulltext)'
    );
    expect(sql).toContain('JOIN legacy_get_drops projected');
    expect(params).toEqual({
      term: '+6529*',
      likeTerm: '6529',
      limit: 2,
      recentSince: expect.any(Number)
    });
    expect(options).toEqual({ wrappedConnection: connection });
  });

  it.each([
    { outcome: 'short page', code: null },
    { outcome: 'timeout', code: 'ER_QUERY_TIMEOUT' },
    { outcome: 'missing hinted index', code: 'ER_KEY_DOES_NOT_EXITS' }
  ])(
    'falls back to the full search after a recent search $outcome',
    async ({ code }) => {
      const full = [{ id: 'recent' }, { id: 'older' }];
      const execute = jest.fn();
      if (code) {
        execute.mockRejectedValueOnce({ code });
      } else {
        execute.mockResolvedValueOnce([{ id: 'recent' }]);
      }
      execute.mockResolvedValueOnce(full);
      const repo = new DropsDb(() => ({ execute }) as any);

      await expect(
        repo.searchDropsInWave({ term: '6529', limit: 2, offset: 0 }, {})
      ).resolves.toEqual(full);

      expect(execute).toHaveBeenCalledTimes(2);
      const [sql, params] = execute.mock.calls[1];
      expect(sql).toContain('MAX_EXECUTION_TIME(3000)');
      expect(sql).not.toContain('recentSince');
      expect(params).toEqual({
        term: '+6529*',
        likeTerm: '6529',
        limit: 2,
        offset: 0
      });
    }
  );

  it('propagates other recent search failures', async () => {
    const error = new Error('test connection failure');
    const execute = jest.fn().mockRejectedValue(error);
    const repo = new DropsDb(() => ({ execute }) as any);

    await expect(
      repo.searchDropsInWave({ term: '6529', limit: 2, offset: 0 }, {})
    ).rejects.toBe(error);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    { group_ids_user_is_eligible_for: ['group-1'] },
    { author_id: 'author-1' },
    { cursor: { created_at: 123, id: 'drop-1' } },
    { after: 0 },
    { before: 123 },
    { offset: 10 }
  ])('uses the full search for a constrained request (%j)', async (filters) => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(() => ({ execute }) as any);

    await repo.searchDropsInWave(
      { term: '6529', limit: 2, offset: 0, ...filters },
      {}
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toContain('MAX_EXECUTION_TIME(3000)');
  });

  it('applies live wave and parent visibility before cross-wave pagination', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(() => ({ execute }) as any);
    await repo.searchDropsInWave(
      {
        term: 'hello',
        group_ids_user_is_eligible_for: ['readable'],
        limit: 21,
        offset: 20
      },
      {}
    );
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('search_wave.visibility_group_id in (:searchGroups)');
    expect(sql).toContain(
      'access_parent.visibility_group_id in (:searchGroups)'
    );
    expect(sql).toContain('access_parent.parent_wave_id is null');
    expect(sql).toContain('ORDER BY d.created_at DESC, d.id DESC');
    expect(sql).toContain('MAX_EXECUTION_TIME(3000)');
    expect(params.searchGroups).toEqual(['readable']);
    expect(params).not.toHaveProperty('wave_id');
  });
  it('defaults a cross-wave search without eligible groups to public waves only', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(() => ({ execute }) as any);
    await repo.searchDropsInWave(
      { author_id: 'alice', limit: 20, offset: 0 },
      {}
    );
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('search_wave.visibility_group_id is null');
    expect(sql).toContain('access_parent.visibility_group_id is null');
    expect(sql).not.toContain('in (:searchGroups)');
    expect(params).not.toHaveProperty('searchGroups');
  });
  it('uses prefix-aware content matching and all structured filters', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(() => ({ execute }) as any);
    const ctx = { connection: { connection: {} } as any };

    await repo.searchDropsInWave(
      {
        wave_id: 'wave-1',
        term: 'loo good',
        author_id: 'author-1',
        after: 100,
        before: 200,
        limit: 21,
        offset: 20
      },
      ctx
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('EXISTS');
    expect(sql).toContain('d.author_id = :author_id');
    expect(sql).toContain('d.created_at >= :after');
    expect(sql).toContain('d.created_at < :before');
    expect(params).toEqual({
      wave_id: 'wave-1',
      term: '+loo* +good*',
      likeTerm: 'loo good',
      author_id: 'author-1',
      anonymityViewerId: '',
      after: 100,
      before: 200,
      limit: 21,
      offset: 20
    });
  });

  it('supports filter-only searches without joining drop content', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(() => ({ execute }) as any);

    await repo.searchDropsInWave(
      { wave_id: 'wave-1', author_id: 'author-1', limit: 20, offset: 0 },
      { connection: { connection: {} } as any }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).not.toContain('MATCH(');
    expect(sql).toContain('d.author_id = :author_id');
    expect(params).toEqual({
      wave_id: 'wave-1',
      author_id: 'author-1',
      anonymityViewerId: '',
      limit: 20,
      offset: 0
    });
  });

  it('matches mixed-case handles literally using profile external ids in the wave join', async () => {
    const authors = [{ id: 'profile-external-1', handle: 'Alice', pfp: null }];
    const execute = jest.fn().mockResolvedValue(authors);
    const repo = new DropsDb(() => ({ execute }) as any);

    await expect(
      repo.searchWaveAuthors(
        { wave_id: 'wave-1', handle: 'A_Li', limit: 10 },
        { connection: { connection: {} } as any }
      )
    ).resolves.toBe(authors);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('INNER JOIN drops d ON d.author_id = p.external_id');
    expect(sql).toContain("p.normalised_handle LIKE CONCAT(:handle, '%')");
    expect(sql).toContain("ESCAPE '\\\\'");
    expect(sql).toContain('d.wave_id = :wave_id');
    expect(params).toEqual({
      wave_id: 'wave-1',
      handle: 'a\\_li',
      limit: 10,
      anonymityViewerId: null
    });
  });

  it('groups active and winning submissions by author and wave', async () => {
    const connection = {};
    const execute = jest.fn().mockResolvedValue([
      {
        wave_id: 'wave-2',
        author_id: 'author-1',
        is_participant: 1,
        is_winner: 0
      },
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        is_participant: 0,
        is_winner: 1
      },
      {
        wave_id: 'wave-2',
        author_id: 'author-outside-requested-pair',
        is_participant: 1,
        is_winner: 1
      },
      {
        wave_id: 'wave-3',
        author_id: 'author-1',
        is_participant: 1,
        is_winner: 1
      }
    ]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await repo.findAuthorWaveParticipationByDropContexts(
      [
        { wave_id: 'wave-1', author_id: 'author-1' },
        { wave_id: 'wave-1', author_id: 'author-1' },
        { wave_id: 'wave-2', author_id: 'author-1' },
        { wave_id: 'wave-2', author_id: 'author-2' },
        { wave_id: 'wave-3', author_id: 'author-1' }
      ],
      {
        connection: { connection } as any,
        timer: undefined
      }
    );

    expect(result).toEqual({
      'wave-1': {
        'author-1': {
          is_participant: false,
          is_winner: true
        }
      },
      'wave-2': {
        'author-1': {
          is_participant: true,
          is_winner: false
        },
        'author-2': {
          is_participant: false,
          is_winner: false
        }
      },
      'wave-3': {
        'author-1': {
          is_participant: true,
          is_winner: true
        }
      }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params, options] = execute.mock.calls[0];
    expect(sql).toContain(
      'max(case when drop_type = :participant_type then 1 else 0 end)'
    );
    expect(sql).toContain('max(case when drop_type = :winner_type');
    expect(sql).toContain('wave_id in (:wave_ids)');
    expect(sql).toContain('author_id in (:author_ids)');
    expect(sql).toContain('group by wave_id, author_id');
    expect(sql).not.toContain('exists(');
    expect(sql).not.toContain('union all');
    expect(params).toEqual({
      wave_ids: ['wave-1', 'wave-2', 'wave-3'],
      author_ids: ['author-1', 'author-2'],
      participant_type: DropType.PARTICIPATORY,
      winner_type: DropType.WINNER
    });
    expect(options).toEqual({ wrappedConnection: { connection } });
  });

  it('does not treat a promoted winner row as an active participant', async () => {
    const execute = jest.fn().mockResolvedValue([
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        is_participant: 0,
        is_winner: 1
      }
    ]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await repo.findAuthorWaveParticipationByDropContexts(
      [{ wave_id: 'wave-1', author_id: 'author-1' }],
      {
        connection: { connection: {} } as any,
        timer: undefined
      }
    );

    expect(result['wave-1']?.['author-1']).toEqual({
      is_participant: false,
      is_winner: true
    });
    expect(execute.mock.calls[0]?.[0]).toContain(
      'max(case when drop_type = :participant_type then 1 else 0 end)'
    );
  });

  it('reads participation from base tables, outside the facade, when called inside it', async () => {
    const connection = {};
    const facadeDuringQuery: boolean[] = [];
    const execute = jest.fn().mockImplementation(async () => {
      facadeDuringQuery.push(isLegacyCompetitionGetFacadeScope());
      return [
        {
          wave_id: 'wave-1',
          author_id: 'author-1',
          is_participant: 1,
          is_winner: 0
        }
      ];
    });
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await withLegacyCompetitionGetFacade(() =>
      repo.findAuthorWaveParticipationByDropContexts(
        [
          { wave_id: 'wave-1', author_id: 'author-1' },
          { wave_id: 'wave-2', author_id: 'author-2' }
        ],
        { connection: { connection } as any, timer: undefined }
      )
    );

    expect(result).toEqual({
      'wave-1': { 'author-1': { is_participant: true, is_winner: false } },
      'wave-2': { 'author-2': { is_participant: false, is_winner: false } }
    });
    expect(facadeDuringQuery).toEqual([false]);
    const [sql, params, options] = execute.mock.calls[0];
    // Base tables with the view's typing, not legacy_get_drops.
    expect(sql).not.toContain('legacy_get_');
    expect(sql).toContain('union all');
    expect(sql).toContain('d.wave_id in (:wave_ids)');
    expect(sql).toContain('c.legacy_wave_id in (:wave_ids)');
    expect(params).toEqual({
      wave_ids: ['wave-1', 'wave-2'],
      author_ids: ['author-1', 'author-2']
    });
    expect(options).toEqual({ wrappedConnection: { connection } });
  });

  it('does not query participation for an empty drop context list', async () => {
    const execute = jest.fn();
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await repo.findAuthorWaveParticipationByDropContexts([], {
      connection: { connection: {} } as any,
      timer: undefined
    });

    expect(result).toEqual({});
    expect(execute).not.toHaveBeenCalled();
  });

  it('hard deletes drops so removed entries cannot affect participation flags', async () => {
    const connection = {};
    const execute = jest.fn().mockResolvedValue(undefined);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.deleteDropEntity('drop-1', {
      connection: { connection } as any,
      timer: undefined
    });

    expect(execute).toHaveBeenCalledWith(
      `delete from ${DROPS_TABLE} where id = :dropId`,
      { dropId: 'drop-1' },
      { wrappedConnection: { connection } }
    );
  });

  it('pages full competition drops for one author in one wave', async () => {
    const connection = {};
    const drops = [{ id: 'entry-1' }, { id: 'entry-2' }];
    const execute = jest.fn().mockResolvedValue(drops);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await repo.findWaveCompetitionDropsByAuthor(
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        drop_type: DropType.PARTICIPATORY,
        limit: 51,
        offset: 50
      },
      {
        connection: { connection } as any,
        timer: undefined
      }
    );

    expect(result).toBe(drops);
    const [sql, params, options] = execute.mock.calls[0];
    expect(sql).toContain('wave_id = :wave_id');
    expect(sql).toContain('author_id = :author_id');
    expect(sql).toContain('drop_type = :drop_type');
    expect(sql).toContain('limit :limit offset :offset');
    expect(params).toEqual({
      wave_id: 'wave-1',
      author_id: 'author-1',
      drop_type: DropType.PARTICIPATORY,
      anonymityViewerId: null,
      limit: 51,
      offset: 50
    });
    expect(options).toEqual({ wrappedConnection: { connection } });
  });

  it("locks only one author's chat drops while preparing a history deletion", async () => {
    const connection = {};
    const chatDrops = [{ id: 'chat-1' }, { id: 'chat-2' }];
    const execute = jest.fn().mockResolvedValue(chatDrops);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await expect(
      repo.findWaveChatDropsByAuthorForUpdate(
        { waveId: 'wave-1', authorId: 'author-1' },
        {
          connection: { connection } as any,
          timer: undefined
        }
      )
    ).resolves.toBe(chatDrops);

    const [sql, params, options] = execute.mock.calls[0];
    expect(sql).toContain('wave_id = :waveId');
    expect(sql).toContain('author_id = :authorId');
    expect(sql).toContain('drop_type = :dropType');
    expect(sql).toContain('order by serial_no asc, id asc');
    expect(sql).toContain('for update');
    expect(params).toEqual({
      waveId: 'wave-1',
      authorId: 'author-1',
      dropType: DropType.CHAT
    });
    expect(options).toEqual({ wrappedConnection: { connection } });
  });

  it('requires a transaction when locking chat drops for deletion', async () => {
    const repo = new DropsDb(() => ({ execute: jest.fn() }) as any);

    await expect(
      repo.findWaveChatDropsByAuthorForUpdate(
        { waveId: 'wave-1', authorId: 'author-1' },
        { timer: undefined }
      )
    ).rejects.toThrow(
      'findWaveChatDropsByAuthorForUpdate requires a connection'
    );
  });

  it('applies a bounded metrics delta when a drop is deleted', async () => {
    const connection = {};
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.applyDeletedDropMetricsDelta(
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        drop_type: DropType.PARTICIPATORY
      },
      {
        connection: { connection } as any,
        timer: undefined
      }
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[0]).toContain(
      `update ${WAVE_METRICS_TABLE} wm`
    );
    expect(execute.mock.calls[0]?.[0]).toContain(
      'wm.participatory_drops_count - :participatoryDropsDelta'
    );
    expect(execute.mock.calls[0]?.[0]).toContain(`from ${DROPS_TABLE} d`);
    expect(execute.mock.calls[0]?.[1]).toEqual({
      waveId: 'wave-1',
      chatDropsDelta: 0,
      participatoryDropsDelta: 1
    });
    expect(execute.mock.calls[0]?.[2]).toEqual({
      wrappedConnection: { connection }
    });
    expect(execute.mock.calls[1]?.[0]).toContain(
      `update ${WAVE_DROPPER_METRICS_TABLE} wdm`
    );
    expect(execute.mock.calls[1]?.[1]).toEqual({
      waveId: 'wave-1',
      dropperId: 'author-1',
      chatDropsDelta: 0,
      participatoryDropsDelta: 1
    });
    expect(execute.mock.calls[1]?.[2]).toEqual({
      wrappedConnection: { connection }
    });
  });

  it('defers inserted drop metrics only when requested', async () => {
    const connection = {};
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );
    const newDropEntity = {
      id: 'drop-1',
      author_id: 'author-1',
      title: null,
      parts_count: 1,
      wave_id: 'wave-1',
      reply_to_drop_id: null,
      reply_to_part_id: null,
      created_at: 123,
      updated_at: null,
      serial_no: null,
      drop_type: DropType.CHAT,
      signature: null,
      is_additional_action_promised: null
    };

    await repo.insertDrop(newDropEntity, { connection } as any, {
      deferMetrics: true
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toContain(`insert into ${DROPS_TABLE}`);
    expect(execute.mock.calls[0]?.[0]).not.toContain(WAVE_METRICS_TABLE);

    await repo.applyInsertedDropMetricsDelta(
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        drop_type: DropType.CHAT
      },
      {
        connection: { connection } as any,
        timer: undefined
      }
    );

    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[1]?.[0]).toContain(
      `insert into ${WAVE_METRICS_TABLE}`
    );
    expect(execute.mock.calls[1]?.[1]).toMatchObject({
      waveId: 'wave-1',
      chatDropsDelta: 1,
      participatoryDropsDelta: 0
    });
    expect(execute.mock.calls[1]?.[2]).toEqual({
      wrappedConnection: { connection }
    });
    expect(execute.mock.calls[2]?.[0]).toContain(
      `insert into ${WAVE_DROPPER_METRICS_TABLE}`
    );
    expect(execute.mock.calls[2]?.[1]).toMatchObject({
      waveId: 'wave-1',
      dropperId: 'author-1',
      chatDropsDelta: 1,
      participatoryDropsDelta: 0
    });
    expect(execute.mock.calls[2]?.[2]).toEqual({
      wrappedConnection: { connection }
    });

    const directExecute = jest.fn().mockResolvedValue([]);
    const directRepo = new DropsDb(
      () =>
        ({
          execute: directExecute
        }) as any
    );
    await directRepo.insertDrop(newDropEntity, { connection } as any);

    expect(directExecute).toHaveBeenCalledTimes(3);
    expect(directExecute.mock.calls[1]?.[0]).toContain(
      `insert into ${WAVE_METRICS_TABLE}`
    );
    expect(directExecute.mock.calls[2]?.[0]).toContain(
      `insert into ${WAVE_DROPPER_METRICS_TABLE}`
    );
  });

  it('can force full drop metrics resyncs onto the write pool', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.resyncDropCountsForWaves(
      ['wave-1'],
      { timer: undefined },
      { forcePool: DbPoolName.WRITE }
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[2]).toEqual({
      wrappedConnection: undefined,
      forcePool: DbPoolName.WRITE
    });
    expect(execute.mock.calls[1]?.[2]).toEqual({
      wrappedConnection: undefined,
      forcePool: DbPoolName.WRITE
    });
  });

  it('deletes activity feed items by indexed drop columns', async () => {
    const connection = {};
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.deleteDropFeedItems('drop-1', {
      connection: { connection } as any,
      timer: undefined
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params, options] = execute.mock.calls[0];
    expect(sql).toBe(
      `delete from ${ACTIVITY_EVENTS_TABLE} where drop_id = :dropId or (target_type = 'DROP' and target_id = :dropId)`
    );
    expect(sql.toLowerCase()).not.toContain('like');
    expect(params).toEqual({ dropId: 'drop-1' });
    expect(options).toEqual({ wrappedConnection: { connection } });
  });

  it('filters realtime leaderboard drops by additional action promise flag', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.findRealtimeLeaderboardDrops(
      {
        wave_id: 'wave-1',
        limit: 10,
        offset: 0,
        sort_order: PageSortDirection.ASC,
        sort_by_realtime_vote: false,
        unvoted_by_me: false,
        voter_id: null,
        curation_id: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        is_additional_action_promised: false
      },
      { timer: undefined }
    );

    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(
      'd.is_additional_action_promised = :is_additional_action_promised'
    );
    expect(params).toMatchObject({
      is_additional_action_promised: false
    });
  });

  it('orders realtime leaderboard vote sorting by vote direction', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.findRealtimeLeaderboardDrops(
      {
        wave_id: 'wave-1',
        limit: 10,
        offset: 0,
        sort_order: PageSortDirection.DESC,
        sort_by_realtime_vote: true,
        unvoted_by_me: false,
        voter_id: null,
        curation_id: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        is_additional_action_promised: null
      },
      { timer: undefined }
    );

    const [sql] = execute.mock.calls[0];
    expect(sql).toMatch(
      /order by\s+r\.vote DESC,\s+r\.timestamp ASC,\s+r\.drop_id ASC\s+limit/
    );
  });

  it('keeps rank sorting ordered by rank direction', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.findRealtimeLeaderboardDrops(
      {
        wave_id: 'wave-1',
        limit: 10,
        offset: 0,
        sort_order: PageSortDirection.DESC,
        sort_by_realtime_vote: false,
        unvoted_by_me: false,
        voter_id: null,
        curation_id: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        is_additional_action_promised: null
      },
      { timer: undefined }
    );

    const [sql] = execute.mock.calls[0];
    expect(sql).toMatch(/order by\s+r\.rnk DESC,\s+r\.drop_id ASC\s+limit/);
  });

  it('orders my realtime vote sorting by voter vote direction', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.findRealtimeLeaderboardDropsOrderedByUsersVotesOrCreationTime(
      {
        wave_id: 'wave-1',
        voter_id: 'voter-1',
        limit: 10,
        offset: 0,
        sort_order: PageSortDirection.DESC,
        unvoted_by_me: false,
        curation_id: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        is_additional_action_promised: null
      },
      { timer: undefined }
    );

    const [sql] = execute.mock.calls[0];
    expect(sql).toMatch(
      /order by\s+r\.vote DESC,\s+r\.timestamp ASC,\s+r\.drop_id ASC\s+limit/
    );
  });

  it('orders weighted realtime leaderboard sorting by weighted vote direction', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.findWeightedLeaderboardDrops(
      {
        wave_id: 'wave-1',
        page_size: 10,
        page: 1,
        sort_direction: PageSortDirection.DESC,
        sort: LeaderboardSort.REALTIME_VOTE,
        curation_id: null,
        unvoted_by_me: false,
        is_additional_action_promised: null,
        price_currency: null,
        min_price: null,
        max_price: null
      },
      { timer: undefined }
    );

    const [sql] = execute.mock.calls[0];
    expect(sql).toMatch(
      /order by\s+r\.vote DESC,\s+r\.timestamp ASC,\s+r\.drop_id ASC\s+limit/
    );
  });

  it('scopes and escapes the historical release-note source fallback', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );
    const repository = '6529-Collections/frontend_repo';
    const sha = 'a'.repeat(40);
    const commitUrl = `https://github.com/${repository}/commit/${sha}`;

    await repo.findReleaseNoteDropBySourceSha(
      {
        waveId: 'releases-wave',
        authorId: 'ci-bot',
        repository,
        sha,
        commitUrl
      },
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain("dp.content like '### Frontend Deploy %'");
    expect(sql).toContain("like :commitUrlPattern escape '\\\\'");
    expect(params.commitUrlPattern).toBe(
      `%https://github.com/6529-Collections/frontend\\_repo/commit/${sha}%`
    );
  });

  it('rejects a release-note commit URL that does not match its source', async () => {
    const execute = jest.fn();
    const repo = new DropsDb(
      () =>
        ({
          execute
        }) as any
    );

    await expect(
      repo.findReleaseNoteDropBySourceSha(
        {
          waveId: 'releases-wave',
          authorId: 'ci-bot',
          repository: '6529-Collections/6529seize-frontend',
          sha: 'a'.repeat(40),
          commitUrl:
            'https://github.com/6529-Collections/other/commit/' + 'a'.repeat(40)
        },
        { timer: undefined }
      )
    ).rejects.toThrow('commit URL does not match its identity');
    expect(execute).not.toHaveBeenCalled();
  });

  describe('drop and wave activity logs', () => {
    const logParams = {
      wave_id: 'wave-1',
      offset: 0,
      limit: 20,
      log_types: ['DROP_CREATED'],
      sort_direction: PageSortDirection.DESC
    };
    const missingIndex = Object.assign(new Error('no such key'), {
      code: 'ER_KEY_DOES_NOT_EXITS'
    });

    // Without the wave index unless a test says otherwise.
    beforeEach(() => resetWaveLogIndexUsable(false));
    afterAll(() => resetWaveLogIndexUsable());

    it("reads a drop's logs through the target index, without a budget", async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await repo.findDropLogEntities({ ...logParams, drop_id: 'drop-1' }, {});
      const [sql, params] = execute.mock.calls[0];
      expect(sql).toContain('force index (idx_pal_target_type_created_at)');
      expect(sql).toContain('target_id = :drop_id');
      expect(sql).toContain('additional_data_2 = :wave_id');
      expect(sql).not.toContain('MAX_EXECUTION_TIME');
      expect(params).toMatchObject({ drop_id: 'drop-1', wave_id: 'wave-1' });
    });

    it("caps a whole wave's logs at the wave log budget", async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await repo.findDropLogEntities({ ...logParams, drop_id: null }, {});
      const [sql] = execute.mock.calls[0];
      expect(sql).toContain(
        `/*+ MAX_EXECUTION_TIME(${WAVE_LOG_QUERY_BUDGET_MS}) */`
      );
      expect(sql).not.toContain('target_id');
      expect(sql).not.toContain('force index');
    });

    it("reads a whole wave's logs per type once the wave index is usable", async () => {
      resetWaveLogIndexUsable(true);
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await repo.findDropLogEntities(
        {
          ...logParams,
          drop_id: null,
          offset: 40,
          log_types: ['DROP_CREATED', 'DROP_VOTE_EDIT']
        },
        {}
      );
      expect(execute).toHaveBeenCalledTimes(1);
      const [sql, params] = execute.mock.calls[0];
      expect(sql).toContain(
        `/*+ MAX_EXECUTION_TIME(${WAVE_LOG_QUERY_BUDGET_MS}) */`
      );
      expect(sql).toContain('force index (idx_pal_wave_type_created_at)');
      expect(sql).toContain(`from ${COMPETITION_VOTE_HISTORY_TABLE} h`);
      expect(params).toMatchObject({
        wave_id: 'wave-1',
        branch_limit: 60,
        log_type_0: 'DROP_CREATED'
      });
    });

    it('keeps drop reads and vote-only reads off the wave index', async () => {
      resetWaveLogIndexUsable(true);
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await repo.findDropLogEntities({ ...logParams, drop_id: 'drop-1' }, {});
      await repo.findDropLogEntities(
        { ...logParams, drop_id: null, log_types: ['DROP_VOTE_EDIT'] },
        {}
      );
      expect(execute).toHaveBeenCalledTimes(2);
      for (const [sql] of execute.mock.calls)
        expect(sql).not.toContain('idx_pal_wave_type_created_at');
    });

    it('answers with the scanned read when the wave index went away', async () => {
      resetWaveLogIndexUsable(true);
      const execute = jest
        .fn()
        .mockRejectedValueOnce(missingIndex)
        .mockResolvedValue([{ id: 'log-1' }]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await expect(
        repo.findDropLogEntities({ ...logParams, drop_id: null }, {})
      ).resolves.toEqual([{ id: 'log-1' }]);
      // The index is not tried again right away.
      await repo.findDropLogEntities({ ...logParams, drop_id: null }, {});
      expect(execute).toHaveBeenCalledTimes(3);
      expect(execute.mock.calls[0][0]).toContain('force index');
      expect(execute.mock.calls[1][0]).not.toContain('force index');
      expect(execute.mock.calls[2][0]).not.toContain('force index');
    });

    it('passes a timeout of the per-type read on to the caller', async () => {
      resetWaveLogIndexUsable(true);
      const timeout = Object.assign(new Error('budget'), {
        code: 'ER_QUERY_TIMEOUT'
      });
      const execute = jest.fn().mockRejectedValue(timeout);
      const repo = new DropsDb(() => ({ execute }) as any);
      await expect(
        repo.findDropLogEntities({ ...logParams, drop_id: null }, {})
      ).rejects.toBe(timeout);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("reads a legacy snapshot's drop vote edits through the target index", async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await repo.findDropVoteEditLogEntities(
        {
          ...logParams,
          drop_id: 'drop-1',
          voteActivitySource: 'legacy-snapshot'
        },
        {}
      );
      const [sql] = execute.mock.calls[0];
      expect(sql).toContain('force index (idx_pal_target_type_created_at)');
      expect(sql).toContain('target_id = :drop_id');
    });

    it('reads live drop vote edits from competition history', async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new DropsDb(() => ({ execute }) as any);
      await repo.findDropVoteEditLogEntities(
        { ...logParams, drop_id: 'drop-1' },
        {}
      );
      expect(execute).toHaveBeenCalledTimes(1);
      const [sql] = execute.mock.calls[0];
      expect(sql).toContain(COMPETITION_VOTE_HISTORY_TABLE);
      expect(sql).not.toContain('profile_activity_logs');
      expect(sql).toContain('target_id = :drop_id');
    });
  });
});

describe('DropsDb metadata reads', () => {
  it("leave out a poll's reserved pointer rows, by many drops or one", async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new DropsDb(() => ({ execute }) as any);

    await repo.findMetadataByDropIds(['drop-1', 'drop-2']);
    await repo.findMetadataByDropId('drop-1', {});

    for (const [sql, params] of execute.mock.calls) {
      // Exactly, not by the column's collation, which ignores case and accents.
      expect(sql).toContain('cast(data_key as binary) not in (:reservedKeys)');
      expect(params.reservedKeys).toEqual([
        'chain_poll',
        'chain_poll_document'
      ]);
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('finds a chain poll pointer by its reserved key exactly', async () => {
    const oneOrNull = jest.fn().mockResolvedValue(null);
    const repo = new DropsDb(() => ({ oneOrNull }) as any);

    expect(await repo.hasChainPollPointer('drop-1', {})).toBe(false);

    const [sql, params] = oneOrNull.mock.calls[0];
    expect(sql).toContain('cast(data_key as binary) = :key');
    expect(params).toEqual({ dropId: 'drop-1', key: 'chain_poll' });
  });
});
