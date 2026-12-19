import 'reflect-metadata';
import {
  COMPETITION_VOTE_HISTORY_TABLE as history,
  WAVES_CHAIN_MIRROR_EVENTS_TABLE as markers
} from '@/constants';
import type { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { CompetitionDropVotesDb } from './competition-drop-votes.db';
import type { CompetitionEntry } from './competition.types';

const db = new CompetitionDropVotesDb(() => sqlExecutor);
const entry = {
  competition_id: 'vote-test-competition',
  id: 'vote-test-entry'
} as CompetitionEntry;
const ctx = {} as RequestContext;
const network = '0x' + '46'.repeat(32);
const created_at = 1800000000000;
const voter_profile_id = 'vote-test-voter';
const params = {
  network,
  competition: entry.competition_id,
  target: entry.id,
  created_at,
  voter_profile_id
};

async function clearFixture() {
  await sqlExecutor.execute(
    `delete from ${history} where competition_id=:competition`,
    params
  );
  await sqlExecutor.execute(
    `delete from ${markers} where network=:network`,
    params
  );
}

async function durable(old: number, value: number, target = entry.id) {
  await sqlExecutor.execute(
    `insert into ${history}
       (competition_id,entry_id,voter_profile_id,previous_value,value,occurred_at)
     values (:competition,:target,:voter_profile_id,:old,:value,:created_at)`,
    { ...params, target, old, value }
  );
}

beforeEach(clearFixture);
afterEach(clearFixture);
it('orders same-time edits across pages and suppresses only rows already applied by the mirror', async () => {
  await durable(0, 2);
  await durable(0, 500, 'other-entry');
  await durable(2, 3);
  const changes = [
    {
      height: 100,
      seq: 3,
      voter_profile_id,
      created_at,
      old_vote: 3,
      new_vote: 9
    },
    {
      height: 100,
      seq: 4,
      voter_profile_id,
      created_at,
      old_vote: 9,
      new_vote: 5
    },
    {
      height: 101,
      seq: 1,
      voter_profile_id,
      created_at,
      old_vote: 5,
      new_vote: 0
    }
  ];
  const read = async (offset: number, direction = 'DESC') => {
    const rows = await db.logs(entry, offset, 2, direction, ctx, {
      changes,
      from: 101,
      network
    });
    return rows.map((row) => Number(row.new_vote));
  };
  expect(await read(0)).toEqual([0, 5]);
  expect(await read(2)).toEqual([9, 3]);
  expect(await read(4)).toEqual([2]);
  expect(await read(5)).toEqual([]);
  expect(await read(0, 'ASC')).toEqual([2, 3]);
  expect(await read(2, 'ASC')).toEqual([9, 5]);
  expect(await read(4, 'ASC')).toEqual([0]);
  expect(
    (await db.logs(entry, 0, 5, 'DESC', ctx)).map((r) => Number(r.new_vote))
  ).toEqual([3, 2]);
  await durable(3, 9);
  await sqlExecutor.execute(
    `insert into ${markers} (network,height,seq,applied_at)
     values (:network,100,3,:created_at),(:network,101,1,:created_at)`,
    params
  );
  expect(await read(0)).toEqual([0, 5]);
  expect(await read(2)).toEqual([9, 3]);
  expect(await read(4)).toEqual([2]);
});
