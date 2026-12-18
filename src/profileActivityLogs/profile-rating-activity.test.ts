import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import { RateMatter } from '@/entities/IRating';
import type { CompletedRatingEvent } from '@/identity-chain-mirror/completed-ratings';
import type { ProfileLogSearchParams } from './profile-activity-logs.db';
import {
  ratingActivityFor,
  withRatingActivity
} from './profile-rating-activity';

const request: ProfileLogSearchParams = {
  profile_id: 'alice',
  group_id: null,
  viewer_eligible_group_ids: [],
  includeProfileIdToIncoming: false,
  pageRequest: { page: 2, page_size: 5 },
  order: 'desc'
};
const edit: CompletedRatingEvent = {
  height: 9,
  block_time_ms: 11000,
  rater_profile_id: 'alice',
  target_profile_id: 'bob',
  rater_principal: 'principal-a',
  target_principal: 'principal-b',
  blockRoot: 'root',
  txId: 'tx',
  proxy_grant: null,
  matter: 'REP',
  matter_category: 'art',
  old_rating: 100,
  new_rating: 117,
  total_after: 500,
  origin: 'OPERATION',
  by_import: false,
  writer: 'tx:RATING_SET'
};
const load = jest.fn(async (_id: string) => ({
  status: 'completed' as const,
  events: [edit],
  network: 'network',
  from: 9
}));
const site = {
  sql: 'select * from site limit :limit offset :offset',
  params: { limit: 6, offset: 5 }
};
beforeEach(() => load.mockClear());

describe('profile rating activity', () => {
  it.each<Partial<ProfileLogSearchParams>>([
    { profile_id: undefined },
    { profile_id: '-' },
    { group_id: 'restricted' },
    { type: [ProfileActivityLogType.HANDLE_EDIT] },
    { rating_matter: RateMatter.WAVE_REP }
  ])(
    'keeps non-profile and non-rating queries unchanged %j',
    async (change) => {
      const scope = await ratingActivityFor(
        { ...request, ...change },
        false,
        load
      );
      expect(withRatingActivity(site, scope, 'DESC')).toBe(site);
      expect(load).not.toHaveBeenCalled();
    }
  );
  it('uses one public ledger branch with the same filters and a single offset', async () => {
    const network = jest.fn(async () => load('fixture'));
    const scope = await ratingActivityFor(
      {
        ...request,
        profile_id: undefined,
        category: 'art',
        rating_matter: RateMatter.REP
      },
      false,
      load,
      network
    );
    const merged = withRatingActivity(site, scope, 'DESC');
    expect(merged.sql.match(/order by ev.height/g)).toHaveLength(1);
    expect(merged.sql).not.toContain(':activityProfile');
    expect(merged.sql).toContain("ev.origin='OPERATION'");
    expect(merged.sql).toContain('ev.matter_category = :activityCategory');
    expect(merged.params).toMatchObject({
      activityCategory: 'art',
      activityMatter: 'REP',
      activityOffset: 5,
      activityCandidates: 11
    });
  });
  it('never treats NIC, restricted or non-identity requests as public', async () => {
    const network = jest.fn();
    const params = { ...request, profile_id: undefined };
    for (const change of [
      { group_id: 'group' },
      { group_id: '' },
      { type: [ProfileActivityLogType.DROP_VOTE_EDIT] },
      { rating_matter: RateMatter.WAVE_REP },
      { profile_id: '-' }
    ]) {
      expect(
        await ratingActivityFor({ ...params, ...change }, false, load, network)
      ).toBeUndefined();
    }
    expect(
      await ratingActivityFor(params, true, load, network)
    ).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });
  it('stays on the site log without an active mirror', async () => {
    expect(
      await ratingActivityFor(request, false, async () => null)
    ).toBeUndefined();
  });
  it('adds a single outgoing stream with target, category and matter filters before offset', async () => {
    const scope = await ratingActivityFor(
      {
        ...request,
        target_id: 'bob',
        category: 'art',
        rating_matter: RateMatter.REP
      },
      false,
      load
    );
    const out = withRatingActivity(site, scope, 'ASC');
    expect(load).toHaveBeenCalledWith('alice');
    expect(out.params).toMatchObject({
      limit: 11,
      offset: 0,
      activityProfile: 'alice',
      activityTarget: 'bob',
      activityCategory: 'art',
      activityMatter: 'REP',
      activityLimit: 6,
      activityOffset: 5
    });
    expect(out.sql).toContain('ev.rater_profile_id = :activityProfile');
    expect(out.sql).toContain('ev.target_profile_id = :activityTarget');
    expect(out.sql).toContain('order by created_at ASC, id ASC');
    expect(out.sql).toContain("ev.origin='OPERATION'");
    expect(out.sql).toContain('ev.old_rating <> ev.new_rating');
    expect(out.sql).toContain('ev.height < s.events_next_height');
    expect(out.sql).toContain('s.events_next_height = :activityFrom');
    expect(out.sql).toContain('s.chain_id=:activityNetwork');
    expect(out.sql).not.toContain('alice');
    expect(out.params.activityPending).not.toContain('principal-a');
  });
  it('does not retain removed head rows on a reorg or duplicate durable events', async () => {
    const scope = await ratingActivityFor(request, false, load);
    const a = withRatingActivity(site, scope, 'DESC');
    expect(a.params.activityPending).toContain('"new_rating":117');
    const next = await ratingActivityFor(request, false, async () => ({
      status: 'finalized' as const,
      network: 'network',
      from: 9,
      events: []
    }));
    const b = withRatingActivity(site, next, 'DESC');
    expect(b.sql).not.toContain('json_table');
    expect(b.params.activityPending).toBe('[]');
    const replacement = await ratingActivityFor(request, false, async () => ({
      status: 'completed' as const,
      network: 'network',
      from: 9,
      events: [{ ...edit, blockRoot: 'fork', new_rating: 321 }]
    }));
    expect(
      withRatingActivity(site, replacement, 'DESC').params.activityPending
    ).toContain('"new_rating":321');
  });
  it('reads NIC for the recipient and preserves the cursor and page sentinel', async () => {
    const scope = await ratingActivityFor(
      { ...request, profile_id: undefined, target_id: 'bob' },
      true,
      load
    );
    const after = { createdAt: '2026-12-16 00:00:00', id: 'a' };
    const out = withRatingActivity(
      {
        sql: 'select * from site limit :nicLimit',
        params: {
          nicLimit: 7,
          nicAfterTime: after.createdAt,
          nicAfterId: after.id
        }
      },
      scope,
      'DESC',
      { after }
    );
    expect(load).toHaveBeenCalledWith('bob');
    expect(out.params).toMatchObject({
      activityMatter: 'CIC',
      activityLimit: 7,
      activityOffset: 0,
      nicAfterId: 'a'
    });
    expect(out.sql).toContain('ev.target_profile_id = :activityProfile');
    expect(out.sql).toContain(
      'created_at = :nicAfterTime and id < :nicAfterId'
    );
    expect(out.sql).toContain('nic_cursor_created_at');
  });
  it.each(['ASC', 'DESC'] as const)(
    'bounds both profile indexes before merging the %s stream',
    async (order) => {
      const scope = await ratingActivityFor(
        { ...request, includeProfileIdToIncoming: true },
        false,
        load
      );
      const out = withRatingActivity(site, scope, order);
      expect(out.params.activityCandidates).toBe(11);
      expect(
        out.sql.split(`order by ev.height ${order} limit :activityCandidates`)
      ).toHaveLength(3);
      const durable = out.sql.split('json_table(')[0];
      expect(durable).toContain('ev.rater_profile_id = :activityProfile');
      expect(durable).toContain('ev.target_profile_id = :activityProfile');
      expect(durable).not.toContain(':activityProfile or ev.target_profile_id');
      expect(out.sql).toContain('select id from given');
      expect(out.sql).toContain('select id from received');
      expect(out.sql).toContain('ev.rater_profile_id <> ev.target_profile_id');
      expect(out.sql).toContain('ev.block_time_ms between');
      expect(out.sql).toContain('having count(*) = :activityCandidates');
      expect(out.sql).toContain('union distinct');
      expect(out.sql.indexOf('order by ev.height')).toBeLessThan(
        out.sql.indexOf('sha2(json_array(')
      );
    }
  );

  it('applies the strict NIC tie boundary before choosing durable candidates', async () => {
    const scope = await ratingActivityFor(request, true, load);
    const after = { createdAt: '2026-12-16 00:00:00', id: 'a' };
    const query = {
      sql: 'select * from site limit :nicLimit',
      params: {
        nicLimit: 7,
        nicAfterTime: after.createdAt,
        nicAfterId: after.id
      }
    };
    const out = withRatingActivity(query, scope, 'DESC', { after });
    const prefix = out.sql.split('order by ev.height')[0];
    expect(prefix).toContain('= :nicAfterTime');
    expect(prefix).toContain('< :nicAfterId');
    expect(out.params.activityCandidates).toBe(7);
    expect(
      withRatingActivity(query, scope, 'DESC', {
        after: { id: 'a', createdAt: null }
      })
    ).toBe(query);
  });
});
