import 'reflect-metadata';
import { DB_TEXT_COLLATION } from '@/db/db-collation';
import { RateMatter } from '@/entities/IRating';
import { SqlExecutor, sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  anIdentity,
  aRandomIdentityKey,
  withIdentities
} from '@/tests/fixtures/identity.fixture';
import { RatingsDb } from './ratings.db';

const first = aRandomIdentityKey();
const second = aRandomIdentityKey();
const displayRows = [first, second].map(({ profile_id }, i) => ({
  profile_id,
  contribution: i === 0 ? -12 : 8,
  modified: 1777777777123
}));

describeWithSeed(
  'completed ratings by rater',
  withIdentities([anIdentity({}, first), anIdentity({}, second)]),
  () => {
    it.each(['utf8mb4_general_ci', DB_TEXT_COLLATION])(
      'joins projected IDs for counts and pages under %s',
      async (collation) => {
        await sqlExecutor.executeNativeQueriesInTransaction(
          async (wrappedConnection) => {
            // Both parallel SELECTs must use the session whose collation we change.
            const session: SqlExecutor = Object.create(sqlExecutor);
            session.execute = (sql, params) =>
              sqlExecutor.execute(sql, params, { wrappedConnection });
            const db = new RatingsDb(() => session);
            const previous = await session.oneOrNull<{ name: string }>(
              'select @@collation_connection as name'
            );
            if (!previous) throw new Error('No session collation');
            try {
              await session.execute('set collation_connection=:collation', {
                collation
              });
              for (const given of [false, true]) {
                const request = {
                  given,
                  profileId: 'profile',
                  page: 1,
                  page_size: 1,
                  matter: RateMatter.REP,
                  order: 'desc',
                  order_by: 'rating',
                  category: null,
                  displayRows
                };
                const page = await db.getRatingsByRatersForMatter(request);
                expect(page).toMatchObject({
                  count: 2,
                  next: true,
                  data: [{ profile_id: second.profile_id, rating: 8 }]
                });
                const last = await db.getRatingsByRatersForMatter({
                  ...request,
                  page: 2
                });
                expect(last).toMatchObject({
                  count: 2,
                  next: false,
                  data: [{ profile_id: first.profile_id, rating: -12 }]
                });
                expect(
                  await db.getRatingsByRatersForMatter({
                    ...request,
                    displayRows: []
                  })
                ).toMatchObject({ count: 0, next: false, data: [] });
              }
            } finally {
              await session.execute('set collation_connection=:collation', {
                collation: previous.name
              });
            }
          }
        );
      }
    );
  }
);
