import {
  legacyCompetitionGetSql,
  withLegacyCompetitionGetFacade
} from './legacy-competition-get-facade';
import { SqlExecutor } from '@/sql-executor';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import { chainEntryTotalsSql } from './competition-chain-entry-totals';
import { CompetitionDropVotesDb } from './competition-drop-votes.db';
import { CompetitionEntrySummaryDb } from './competition-entry-summary.db';
import { CompetitionEntry } from './competition.types';

function recordingDb(rows: Record<string, unknown>[] = []) {
  const sent: string[] = [];
  const db = {
    execute: async (sql: string) => {
      sent.push(sql);
      return rows;
    }
  } as unknown as SqlExecutor;
  return { db, sent };
}

const entry: CompetitionEntry = {
  id: 'entry',
  competition_id: 'competition',
  wave_id: 'wave',
  drop_id: 'drop',
  submitter_id: 'author',
  status: CompetitionEntryStatus.ACTIVE,
  config_version: 1,
  submitted_at: 1,
  rank: null,
  won_at: null,
  decision_id: null
};

describe('chainEntryTotalsSql', () => {
  it('reads runtime totals of ACTIVE entries of decisions the chain counts', () => {
    const sql = chainEntryTotalsSql('e.id=:entryId');
    expect(sql).toContain(`e.status='ACTIVE'`);
    expect(sql).toContain(
      'rt.competition_id=e.competition_id and rt.entry_id=e.id'
    );
    // Made on the chain, or imported from 6529.io: the API's chain id.
    expect(sql.replace(/\s+/g, ' ')).toContain(
      '(c.chain_id is not null or exists (select 1 from chain_decisions cd where cd.legacy_id=c.id))'
    );
  });

  it('leaves out the Main Stage', () => {
    expect(chainEntryTotalsSql('e.id=:entryId').replace(/\s+/g, ' ')).toContain(
      "not exists (select 1 from competition_capabilities cap where cap.capability='MAIN_STAGE' and cap.competition_id=c.id)"
    );
  });

  it('lets a caller narrow the rows but never widen them', () => {
    expect(chainEntryTotalsSql('e.id=:a or e.id=:b')).toMatch(
      /and \(e\.id=:a or e\.id=:b\)$/
    );
  });

  it('is left as it is by the legacy read rewrite', () => {
    const sql = `select * from (${chainEntryTotalsSql('e.id=:entryId')}) t`;
    expect(
      withLegacyCompetitionGetFacade(() => legacyCompetitionGetSql(sql))
    ).toBe(sql);
  });
});

describe('competition entry total reads', () => {
  it('take the batch total from the chain and keep vote-row counts', async () => {
    const { db, sent } = recordingDb();
    await new CompetitionEntrySummaryDb(() => db).read(
      'competition',
      ['entry'],
      null,
      {}
    );
    const totals = sent.find((sql) => sql.includes('as snapshot_rows'));
    expect(totals).toContain(
      chainEntryTotalsSql(
        'e.competition_id=:competitionId and e.id in (:entryIds)'
      )
    );
    expect(totals).toContain('coalesce(ct.total,vt.total) as total');
    expect(totals).toContain('count(nullif(value,0)) as count');
  });

  it('take one entry total from the chain, else from the vote-row sum', async () => {
    const { db, sent } = recordingDb([
      { total: 500, count: 2, user_vote: 0, snapshot_rows: 2 }
    ]);
    expect(
      await new CompetitionDropVotesDb(() => db).totals(entry, null, {})
    ).toEqual({
      total: 500,
      count: 2,
      user_vote: 0,
      voters_count_available: true
    });
    expect(sent[0]).toContain(
      chainEntryTotalsSql('e.competition_id=:competitionId and e.id=:entryId')
    );
    expect(sent[0]).toContain(
      'coalesce((select total from chain_totals),sum(value),0) as total'
    );
  });
});
