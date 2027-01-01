import { chainEntryTotalsSql } from '@/competitions/competition-chain-entry-totals';
import {
  LEGACY_NATIVE_PRIMARY_SQL,
  legacyCompetitionGetSql,
  withLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import { SqlExecutor } from '@/sql-executor';
import { DropVotingDb } from './drop-voting.db';

// The vote views read only the entries of each wave's own decision.
const chainEntryTotalsOfDrops = chainEntryTotalsSql(
  `e.drop_id in (:dropIds) and ${LEGACY_NATIVE_PRIMARY_SQL}`
);
// One time-lock rule for the rating of a drop with no board row.
const unboarded =
  'if(coalesce(w.time_lock_ms, 0) > 0, vc.tally, coalesce(ct.total, vc.tally))';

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

/** The `chain_totals` table of a statement, one row per drop. */
function expectChainTotalsOfDrops(sql: string) {
  const compact = sql.replace(/\s+/g, ' ');
  expect(compact).toContain(
    `chain_totals as (select drop_id, sum(total) as total from (${chainEntryTotalsOfDrops.replace(/\s+/g, ' ')}) entry_totals group by drop_id)`
  );
}

describe('DropVotingDb entry totals from the 6529 chain', () => {
  it('tallies take the chain totals of the requested drops and their rating with no board row', async () => {
    const { db, sent } = recordingDb([
      {
        drop_id: 'voted',
        tally: 70,
        total_number_of_voters: 2,
        unboarded_rating: 7
      },
      {
        drop_id: 'unvoted',
        tally: 33,
        total_number_of_voters: 0,
        unboarded_rating: 33
      }
    ]);
    expect(
      await new DropVotingDb(() => db).getTallyForDrops(
        { dropIds: ['voted', 'unvoted', 'missing'] },
        {}
      )
    ).toEqual({
      voted: { tally: 70, total_number_of_voters: 2, unboarded_rating: 7 },
      unvoted: { tally: 33, total_number_of_voters: 0, unboarded_rating: 33 },
      missing: { tally: 0, total_number_of_voters: 0, unboarded_rating: 0 }
    });
    expect(sent).toHaveLength(1);
    expectChainTotalsOfDrops(sent[0]);
    expect(sent[0]).toContain('coalesce(ct.total, vc.tally) as tally');
    expect(sent[0]).toContain(`${unboarded} as unboarded_rating`);
  });

  it('tallies are left as they are by the legacy read rewrite', async () => {
    const { db, sent } = recordingDb();
    await withLegacyCompetitionGetFacade(() =>
      new DropVotingDb(() => db).getTallyForDrops({ dropIds: ['drop-1'] }, {})
    );
    expect(
      withLegacyCompetitionGetFacade(() => legacyCompetitionGetSql(sent[0]))
    ).toBe(sent[0]);
  });

  it('submission summaries join the chain totals of the requested drops', async () => {
    const { db, sent } = recordingDb();
    await new DropVotingDb(() => db).getDropV2SubmissionVotingSummaries(
      ['drop-1'],
      {}
    );
    expect(sent).toHaveLength(1);
    expectChainTotalsOfDrops(sent[0]);
    expect(sent[0]).toContain('left join chain_totals ct on ct.drop_id = t.id');
    expect(sent[0]).toContain('else coalesce(ct.total, vc.tally, 0)');
  });

  it('submission ratings with no board row keep the vote-row sum when time-locked', async () => {
    const { db, sent } = recordingDb();
    await new DropVotingDb(() => db).getDropV2SubmissionVotingSummaries(
      ['drop-1'],
      {}
    );
    expect(sent[0]).toContain(`coalesce(lb.vote, ${unboarded}, 0)`);
    expect(sent[0]).toContain(
      `coalesce(lb.vote_on_decision_time, ${unboarded}, 0)`
    );
  });
});
