import 'reflect-metadata';
import {
  DROP_CURATIONS_TABLE,
  DROP_MEDIA_TABLE,
  DROP_METADATA_TABLE,
  DROP_MEDIA_UPLOADS_TABLE,
  DROP_RELATIONS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  PROFILE_WAVES_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVES_TABLE
} from '@/constants';
import {
  legacyCompetitionGetSql,
  legacyGetView,
  withLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import { DropEntity, DropType } from '@/entities/IDrop';
import { RequestContext } from '@/request.context';
import { SqlExecutor, sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { waveReadAccessSql } from '@/waves/wave-read-access-sql';
import * as fc from 'fast-check';
import { DropsDb } from './drops.db';

const repo = new DropsDb(() => sqlExecutor);
const ctx: RequestContext = { timer: undefined };

const publicWaveA = aWave(
  { visibility_group_id: null },
  { id: 'wave-public-a', serial_no: 1, name: 'Public A' }
);
const publicWaveB = aWave(
  { visibility_group_id: null },
  { id: 'wave-public-b', serial_no: 2, name: 'Public B' }
);
const privateWave = aWave(
  { visibility_group_id: 'group-1', admin_group_id: 'admin-group' },
  { id: 'wave-private', serial_no: 3, name: 'Private Wave' }
);

const authorAlice = anIdentity(
  {},
  {
    consolidation_key: 'identity-alice',
    profile_id: 'profile-alice',
    primary_address: 'wallet-alice',
    handle: 'alice'
  }
);

const explicitProfileWave = aWave(
  { visibility_group_id: null, is_direct_message: false },
  { id: 'profile-wave-explicit', serial_no: 11, name: 'Profile Explicit' }
);
const fallbackProfileWave = aWave(
  { visibility_group_id: null, is_direct_message: false },
  { id: 'profile-wave-fallback', serial_no: 12, name: 'Profile Fallback' }
);
const privateProfileWave = aWave(
  { visibility_group_id: 'private-profile-group', is_direct_message: false },
  { id: 'profile-wave-private', serial_no: 13, name: 'Profile Private' }
);
const directMessageProfileWave = aWave(
  { visibility_group_id: null, is_direct_message: true },
  { id: 'profile-wave-dm', serial_no: 14, name: 'Profile DM' }
);
// Its selected curation belongs to another wave, so its own oldest applies.
const mismatchedProfileWave = aWave(
  { visibility_group_id: null, is_direct_message: false },
  { id: 'profile-wave-mismatched', serial_no: 15, name: 'Profile Mismatched' }
);
const uncuratedProfileWave = aWave(
  { visibility_group_id: null, is_direct_message: false },
  { id: 'profile-wave-uncurated', serial_no: 16, name: 'Profile Uncurated' }
);
// Two curations created at the same time: the lower id is the fallback.
const tiedProfileWave = aWave(
  { visibility_group_id: null, is_direct_message: false },
  { id: 'profile-wave-tied', serial_no: 17, name: 'Profile Tied' }
);

const publicFeedWaves = [
  publicWaveA,
  privateWave,
  aWave(
    { parent_wave_id: publicWaveA.id, chat_group_id: 'posting-group' },
    { id: 'public-feed-child', serial_no: 21, name: 'Public child' }
  ),
  aWave(
    { parent_wave_id: privateWave.id },
    { id: 'private-parent-child', serial_no: 22, name: 'Private parent child' }
  ),
  aWave(
    { parent_wave_id: publicWaveA.id, visibility_group_id: 'group-1' },
    { id: 'private-feed-child', serial_no: 23, name: 'Private child' }
  ),
  directMessageProfileWave
];

describeWithSeed(
  'DropsDb public-only latest drops',
  [
    withWaves(publicFeedWaves),
    withIdentities([authorAlice]),
    {
      table: DROPS_TABLE,
      rows: [
        {
          id: 'public-root-old',
          wave_id: publicWaveA.id,
          serial_no: 201
        },
        {
          id: 'public-root-reply',
          wave_id: publicWaveA.id,
          serial_no: 202,
          reply_to_drop_id: 'public-root-old'
        },
        {
          id: 'public-child',
          wave_id: 'public-feed-child',
          serial_no: 203
        },
        {
          id: 'private-root',
          wave_id: privateWave.id,
          serial_no: 204
        },
        {
          id: 'private-parent',
          wave_id: 'private-parent-child',
          serial_no: 205
        },
        {
          id: 'private-child',
          wave_id: 'private-feed-child',
          serial_no: 206
        },
        {
          id: 'direct-message',
          wave_id: directMessageProfileWave.id,
          serial_no: 207
        }
      ]
        .map((drop) =>
          aDropRow({
            ...drop,
            author_id: authorAlice.profile_id!,
            created_at: drop.serial_no
          })
        )
        .concat(
          aDropRow({
            id: 'public-no-identity',
            wave_id: publicWaveA.id,
            serial_no: 208,
            author_id: 'profile-without-identity',
            created_at: 208
          })
        )
    }
  ],
  () => {
    const query = {
      amount: 2,
      serial_no_less_than: null,
      group_ids_user_is_eligible_for: ['group-1'],
      group_id: null,
      wave_id: null,
      author_id: authorAlice.profile_id!,
      include_replies: true,
      drop_type: null,
      ids: null,
      serial_nos: null,
      contains_media: false
    };

    it('filters private waves, private parents and DMs before applying the page limit', async () => {
      const firstPage = await repo.findLatestDrops(
        { ...query, public_only: true },
        ctx
      );
      expect(firstPage.map((drop) => drop.id)).toEqual([
        'public-child',
        'public-root-reply'
      ]);

      const secondPage = await repo.findLatestDrops(
        {
          ...query,
          public_only: true,
          serial_no_less_than: firstPage[1].serial_no
        },
        ctx
      );
      expect(secondPage.map((drop) => drop.id)).toEqual(['public-root-old']);
    });

    it.each([undefined, false])(
      'preserves eligible private results when public_only is %s',
      async (public_only) => {
        const drops = await repo.findLatestDrops(
          { ...query, public_only },
          ctx
        );
        expect(drops.map((drop) => drop.id)).toEqual([
          'direct-message',
          'private-child'
        ]);
      }
    );

    it.each([
      privateWave.id,
      'private-parent-child',
      'private-feed-child',
      directMessageProfileWave.id
    ])(
      'does not allow an explicit wave filter to bypass public-only scope for %s',
      async (wave_id) => {
        await expect(
          repo.findLatestDrops({ ...query, wave_id, public_only: true }, ctx)
        ).resolves.toEqual([]);
      }
    );

    const seededDropIds = [
      'public-root-old',
      'public-root-reply',
      'public-child',
      'private-root',
      'private-parent',
      'private-child',
      'direct-message',
      'public-no-identity'
    ];
    const unfilteredCases = [false, true].flatMap((public_only) =>
      [false, true].flatMap((include_replies) =>
        [[], ['group-1']].flatMap((group_ids_user_is_eligible_for) =>
          [null, 206].flatMap((serial_no_less_than) =>
            [false, true].flatMap((inGetScope) => [
              {
                public_only,
                include_replies,
                group_ids_user_is_eligible_for,
                serial_no_less_than,
                inGetScope
              }
            ])
          )
        )
      )
    );

    it.each(unfilteredCases)(
      'returns the same rows without filters as the single query (%o)',
      async ({ inGetScope, ...variant }) => {
        const run = <T>(action: () => Promise<T>) =>
          inGetScope ? withLegacyCompetitionGetFacade(action) : action();
        const unfiltered = {
          ...query,
          ...variant,
          author_id: null,
          amount: 3
        };
        const twoStep = await run(() => repo.findLatestDrops(unfiltered, ctx));
        // An id filter that covers every seeded drop keeps the single query
        // without changing which rows match.
        const singleQuery = await run(() =>
          repo.findLatestDrops({ ...unfiltered, ids: seededDropIds }, ctx)
        );
        expect(twoStep).toEqual(singleQuery);
        expect(twoStep.map((drop) => drop.id)).not.toContain(
          'public-no-identity'
        );
      }
    );

    it('returns the newest visible root drops without filters', async () => {
      const drops = await repo.findLatestDrops(
        {
          ...query,
          author_id: null,
          amount: 10,
          include_replies: false,
          group_ids_user_is_eligible_for: ['group-1']
        },
        ctx
      );
      expect(drops.map((drop) => drop.id)).toEqual([
        'direct-message',
        'private-child',
        'private-parent',
        'private-root',
        'public-child',
        'public-root-old'
      ]);
    });
  }
);

// The query findCuratedProfileWaveDrops ran before its join order was fixed
// (December 2026). The new one must return exactly these rows.
const previousCuratedProfileWaveDropsSql = `
  select d.*
  from ${PROFILE_WAVES_TABLE} pw
  join ${legacyGetView(WAVES_TABLE)} w on w.id = pw.wave_id
  left join ${WAVE_CURATIONS_TABLE} selected_curation
    on selected_curation.id = pw.profile_curation_id
    and selected_curation.wave_id = pw.wave_id
  left join ${WAVE_CURATIONS_TABLE} fallback_curation
    on fallback_curation.id = (
      select wcg.id
      from ${WAVE_CURATIONS_TABLE} wcg
      where wcg.wave_id = pw.wave_id
      order by wcg.created_at asc, wcg.id asc
      limit 1
    )
  join ${DROP_CURATIONS_TABLE} dc
    on dc.wave_id = pw.wave_id
    and dc.curation_id = coalesce(selected_curation.id, fallback_curation.id)
  join ${DROPS_TABLE} d
    on d.id = dc.drop_id
    and d.wave_id = pw.wave_id
  where ${waveReadAccessSql('w', false)}
    and coalesce(w.is_direct_message, false) = false
  order by d.serial_no desc
  limit :limit offset :offset
`;

describeWithSeed(
  'DropsDb curated profile wave drops',
  [
    withWaves([
      explicitProfileWave,
      fallbackProfileWave,
      privateProfileWave,
      directMessageProfileWave,
      mismatchedProfileWave,
      uncuratedProfileWave,
      tiedProfileWave
    ]),
    {
      table: DROPS_TABLE,
      rows: [
        aDropRow({
          id: 'drop-explicit-old',
          serial_no: 301,
          wave_id: explicitProfileWave.id,
          author_id: 'profile-alice',
          created_at: 301
        }),
        aDropRow({
          id: 'drop-explicit-selected',
          serial_no: 302,
          wave_id: explicitProfileWave.id,
          author_id: 'profile-bob',
          created_at: 302,
          reply_to_drop_id: 'drop-parent'
        }),
        aDropRow({
          id: 'drop-explicit-uncurated',
          serial_no: 303,
          wave_id: explicitProfileWave.id,
          author_id: 'profile-carol',
          created_at: 303
        }),
        aDropRow({
          id: 'drop-fallback-old',
          serial_no: 304,
          wave_id: fallbackProfileWave.id,
          author_id: 'profile-carol',
          created_at: 304
        }),
        aDropRow({
          id: 'drop-fallback-newer',
          serial_no: 305,
          wave_id: fallbackProfileWave.id,
          author_id: 'profile-dave',
          created_at: 305
        }),
        aDropRow({
          id: 'drop-private-profile',
          serial_no: 306,
          wave_id: privateProfileWave.id,
          author_id: 'profile-alice',
          created_at: 306
        }),
        aDropRow({
          id: 'drop-dm-profile',
          serial_no: 307,
          wave_id: directMessageProfileWave.id,
          author_id: 'profile-bob',
          created_at: 307
        }),
        aDropRow({
          id: 'drop-mismatched-fallback',
          serial_no: 308,
          wave_id: mismatchedProfileWave.id,
          author_id: 'profile-dave',
          created_at: 308
        }),
        aDropRow({
          id: 'drop-mismatched-newer',
          serial_no: 309,
          wave_id: mismatchedProfileWave.id,
          author_id: 'profile-alice',
          created_at: 309
        }),
        aDropRow({
          id: 'drop-uncurated-wave',
          serial_no: 310,
          wave_id: uncuratedProfileWave.id,
          author_id: 'profile-bob',
          created_at: 310
        }),
        aDropRow({
          id: 'drop-tied-lower-id',
          serial_no: 311,
          wave_id: tiedProfileWave.id,
          author_id: 'profile-carol',
          created_at: 311
        }),
        aDropRow({
          id: 'drop-tied-higher-id',
          serial_no: 312,
          wave_id: tiedProfileWave.id,
          author_id: 'profile-dave',
          created_at: 312
        })
      ]
    },
    {
      table: WAVE_CURATIONS_TABLE,
      rows: [
        {
          id: 'curation-explicit-old',
          name: 'Old explicit',
          wave_id: explicitProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        },
        {
          id: 'curation-explicit-selected',
          name: 'Selected explicit',
          wave_id: explicitProfileWave.id,
          community_group_id: 'group-public',
          created_at: 2,
          updated_at: 2
        },
        {
          id: 'curation-fallback-old',
          name: 'Old fallback',
          wave_id: fallbackProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        },
        {
          id: 'curation-fallback-newer',
          name: 'New fallback',
          wave_id: fallbackProfileWave.id,
          community_group_id: 'group-public',
          created_at: 2,
          updated_at: 2
        },
        {
          id: 'curation-private-profile',
          name: 'Private profile',
          wave_id: privateProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        },
        {
          id: 'curation-dm-profile',
          name: 'DM profile',
          wave_id: directMessageProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        },
        {
          id: 'curation-mismatched-old',
          name: 'Old mismatched',
          wave_id: mismatchedProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        },
        {
          id: 'curation-mismatched-newer',
          name: 'New mismatched',
          wave_id: mismatchedProfileWave.id,
          community_group_id: 'group-public',
          created_at: 2,
          updated_at: 2
        },
        {
          id: 'curation-tied-b',
          name: 'Tied B',
          wave_id: tiedProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        },
        {
          id: 'curation-tied-a',
          name: 'Tied A',
          wave_id: tiedProfileWave.id,
          community_group_id: 'group-public',
          created_at: 1,
          updated_at: 1
        }
      ]
    },
    {
      table: DROP_CURATIONS_TABLE,
      rows: [
        {
          drop_id: 'drop-explicit-old',
          curation_id: 'curation-explicit-old',
          created_at: 1,
          updated_at: 1,
          wave_id: explicitProfileWave.id,
          curated_by: 'profile-explicit',
          priority_order: 1
        },
        {
          drop_id: 'drop-explicit-selected',
          curation_id: 'curation-explicit-selected',
          created_at: 2,
          updated_at: 2,
          wave_id: explicitProfileWave.id,
          curated_by: 'profile-explicit',
          priority_order: 1
        },
        {
          drop_id: 'drop-fallback-old',
          curation_id: 'curation-fallback-old',
          created_at: 3,
          updated_at: 3,
          wave_id: fallbackProfileWave.id,
          curated_by: 'profile-fallback',
          priority_order: 1
        },
        {
          drop_id: 'drop-fallback-newer',
          curation_id: 'curation-fallback-newer',
          created_at: 4,
          updated_at: 4,
          wave_id: fallbackProfileWave.id,
          curated_by: 'profile-fallback',
          priority_order: 1
        },
        {
          drop_id: 'drop-private-profile',
          curation_id: 'curation-private-profile',
          created_at: 5,
          updated_at: 5,
          wave_id: privateProfileWave.id,
          curated_by: 'profile-private',
          priority_order: 1
        },
        {
          drop_id: 'drop-dm-profile',
          curation_id: 'curation-dm-profile',
          created_at: 6,
          updated_at: 6,
          wave_id: directMessageProfileWave.id,
          curated_by: 'profile-dm',
          priority_order: 1
        },
        // Also in the selected curation: listed once.
        {
          drop_id: 'drop-explicit-selected',
          curation_id: 'curation-explicit-old',
          created_at: 7,
          updated_at: 7,
          wave_id: explicitProfileWave.id,
          curated_by: 'profile-explicit',
          priority_order: 2
        },
        {
          drop_id: 'drop-mismatched-fallback',
          curation_id: 'curation-mismatched-old',
          created_at: 8,
          updated_at: 8,
          wave_id: mismatchedProfileWave.id,
          curated_by: 'profile-mismatched',
          priority_order: 1
        },
        {
          drop_id: 'drop-mismatched-newer',
          curation_id: 'curation-mismatched-newer',
          created_at: 9,
          updated_at: 9,
          wave_id: mismatchedProfileWave.id,
          curated_by: 'profile-mismatched',
          priority_order: 1
        },
        {
          drop_id: 'drop-tied-lower-id',
          curation_id: 'curation-tied-a',
          created_at: 10,
          updated_at: 10,
          wave_id: tiedProfileWave.id,
          curated_by: 'profile-tied',
          priority_order: 1
        },
        {
          drop_id: 'drop-tied-higher-id',
          curation_id: 'curation-tied-b',
          created_at: 11,
          updated_at: 11,
          wave_id: tiedProfileWave.id,
          curated_by: 'profile-tied',
          priority_order: 1
        }
      ]
    },
    {
      table: PROFILE_WAVES_TABLE,
      rows: [
        {
          profile_id: 'profile-explicit',
          wave_id: explicitProfileWave.id,
          profile_curation_id: 'curation-explicit-selected'
        },
        {
          profile_id: 'profile-fallback',
          wave_id: fallbackProfileWave.id,
          profile_curation_id: null
        },
        {
          profile_id: 'profile-private',
          wave_id: privateProfileWave.id,
          profile_curation_id: 'curation-private-profile'
        },
        {
          profile_id: 'profile-dm',
          wave_id: directMessageProfileWave.id,
          profile_curation_id: 'curation-dm-profile'
        },
        {
          profile_id: 'profile-mismatched',
          wave_id: mismatchedProfileWave.id,
          profile_curation_id: 'curation-explicit-selected'
        },
        {
          profile_id: 'profile-uncurated',
          wave_id: uncuratedProfileWave.id,
          profile_curation_id: null
        },
        {
          profile_id: 'profile-tied',
          wave_id: tiedProfileWave.id,
          profile_curation_id: null
        }
      ]
    }
  ],
  () => {
    it('finds newest drops from effective public profile curations', async () => {
      const results = await repo.findCuratedProfileWaveDrops(
        {
          limit: 10,
          offset: 0
        },
        ctx
      );

      expect(results.map((it) => it.id)).toEqual([
        'drop-tied-lower-id',
        'drop-mismatched-fallback',
        'drop-fallback-old',
        'drop-explicit-selected'
      ]);
      expect(
        results.find((it) => it.id === 'drop-explicit-selected')
          ?.reply_to_drop_id
      ).toBe('drop-parent');
    });

    it('paginates curated profile wave drops by global recency', async () => {
      const results = await repo.findCuratedProfileWaveDrops(
        {
          limit: 1,
          offset: 3
        },
        ctx
      );

      expect(results.map((it) => it.id)).toEqual(['drop-explicit-selected']);
    });

    it.each([false, true])(
      'returns the same rows as the previous single join (GET facade: %s)',
      async (inGetScope) => {
        const run = <T>(action: () => Promise<T>) =>
          inGetScope ? withLegacyCompetitionGetFacade(action) : action();
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 1, max: 5 }),
            fc.integer({ min: 0, max: 5 }),
            async (limit, offset) => {
              const actual = await run(() =>
                repo.findCuratedProfileWaveDrops({ limit, offset }, ctx)
              );
              const previous = await run(() =>
                sqlExecutor.execute<DropEntity>(
                  previousCuratedProfileWaveDropsSql,
                  { limit, offset }
                )
              );
              expect(actual).toEqual(previous);
            }
          ),
          { numRuns: 12 }
        );
      }
    );

    it.each([
      [false, 'drops'],
      [true, 'legacy_get_drops']
    ])(
      'reads the drops the GET facade would (GET facade: %s)',
      async (inGetScope, expectedDrops) => {
        const execute = jest.fn().mockResolvedValue([]);
        const capturing = new DropsDb(
          () => ({ execute }) as unknown as SqlExecutor
        );
        const read = () =>
          capturing.findCuratedProfileWaveDrops({ limit: 1, offset: 0 }, ctx);
        await (inGetScope ? withLegacyCompetitionGetFacade(read) : read());
        const sql = execute.mock.calls[0][0] as string;
        const executed = (
          inGetScope ? legacyCompetitionGetSql(sql) : sql
        ).replace(/`/g, '');
        expect(executed).toMatch(
          new RegExp(String.raw`straight_join ${expectedDrops} d\s`)
        );
      }
    );
  }
);
const authorBob = anIdentity(
  {},
  {
    consolidation_key: 'identity-bob',
    profile_id: 'profile-bob',
    primary_address: 'wallet-bob',
    handle: 'bob'
  }
);
const authorCarol = anIdentity(
  {},
  {
    consolidation_key: 'identity-carol',
    profile_id: 'profile-carol',
    primary_address: 'wallet-carol',
    handle: 'carol'
  }
);
const authorDave = anIdentity(
  {},
  {
    consolidation_key: 'identity-dave',
    profile_id: 'profile-dave',
    primary_address: 'wallet-dave',
    handle: 'dave'
  }
);

function aDropRow({
  id,
  serial_no,
  wave_id,
  author_id,
  created_at,
  title = null,
  reply_to_drop_id = null
}: {
  id: string;
  serial_no: number;
  wave_id: string;
  author_id: string;
  created_at: number;
  title?: string | null;
  reply_to_drop_id?: string | null;
}) {
  return {
    id,
    serial_no,
    wave_id,
    author_id,
    created_at,
    title,
    parts_count: 2,
    drop_type: DropType.CHAT,
    reply_to_drop_id
  };
}

function aDropPartRow({
  drop_id,
  drop_part_id,
  content,
  quoted_drop_id = null
}: {
  drop_id: string;
  drop_part_id: number;
  content: string;
  quoted_drop_id?: string | null;
}) {
  return {
    drop_id,
    drop_part_id,
    content,
    quoted_drop_id
  };
}

function aDropMediaRow({
  drop_id,
  drop_part_id,
  url,
  mime_type
}: {
  drop_id: string;
  drop_part_id: number;
  url: string;
  mime_type: string;
}) {
  return {
    drop_id,
    drop_part_id,
    url,
    mime_type
  };
}

describeWithSeed(
  'DropsDb light drops',
  [
    withWaves([publicWaveA, publicWaveB, privateWave]),
    withIdentities([authorAlice, authorBob, authorCarol, authorDave]),
    {
      table: DROPS_TABLE,
      rows: [
        aDropRow({
          id: 'drop-public-a-old',
          serial_no: 101,
          wave_id: publicWaveA.id,
          author_id: authorAlice.profile_id!,
          created_at: 1001,
          title: 'Old public A'
        }),
        aDropRow({
          id: 'drop-private',
          serial_no: 102,
          wave_id: privateWave.id,
          author_id: authorDave.profile_id!,
          created_at: 1002
        }),
        aDropRow({
          id: 'drop-public-a-new',
          serial_no: 103,
          wave_id: publicWaveA.id,
          author_id: authorBob.profile_id!,
          created_at: 1003,
          reply_to_drop_id: 'drop-parent'
        }),
        aDropRow({
          id: 'drop-public-b',
          serial_no: 104,
          wave_id: publicWaveB.id,
          author_id: authorCarol.profile_id!,
          created_at: 1004
        })
      ]
    },
    {
      table: DROPS_PARTS_TABLE,
      rows: [
        aDropPartRow({
          drop_id: 'drop-public-a-old',
          drop_part_id: 1,
          content: 'Old public A part 1'
        }),
        aDropPartRow({
          drop_id: 'drop-private',
          drop_part_id: 1,
          content: 'Private part 1'
        }),
        aDropPartRow({
          drop_id: 'drop-public-a-new',
          drop_part_id: 1,
          content: 'Newest public A part 1',
          quoted_drop_id: 'quoted-drop-1'
        }),
        aDropPartRow({
          drop_id: 'drop-public-a-new',
          drop_part_id: 2,
          content: 'Newest public A part 2'
        }),
        aDropPartRow({
          drop_id: 'drop-public-b',
          drop_part_id: 1,
          content: 'Public B part 1'
        })
      ]
    },
    {
      table: WAVE_CURATIONS_TABLE,
      rows: [
        {
          id: 'curation-public-a-art',
          name: 'Art',
          wave_id: publicWaveA.id,
          community_group_id: 'group-public',
          created_at: 2001,
          updated_at: 2001
        },
        {
          id: 'curation-public-b-art',
          name: 'Art',
          wave_id: publicWaveB.id,
          community_group_id: 'group-public',
          created_at: 2002,
          updated_at: 2002
        },
        {
          id: 'curation-private-art',
          name: 'Art',
          wave_id: privateWave.id,
          community_group_id: 'group-public',
          created_at: 2003,
          updated_at: 2003
        },
        {
          id: 'curation-public-a-other',
          name: 'Other',
          wave_id: publicWaveA.id,
          community_group_id: 'group-public',
          created_at: 2004,
          updated_at: 2004
        }
      ]
    },
    {
      table: DROP_CURATIONS_TABLE,
      rows: [
        {
          drop_id: 'drop-public-a-old',
          curation_id: 'curation-public-a-art',
          created_at: 3001,
          updated_at: 3001,
          wave_id: publicWaveA.id,
          curated_by: authorAlice.profile_id!,
          priority_order: 1
        },
        {
          drop_id: 'drop-public-b',
          curation_id: 'curation-public-b-art',
          created_at: 3002,
          updated_at: 3002,
          wave_id: publicWaveB.id,
          curated_by: authorBob.profile_id!,
          priority_order: 1
        },
        {
          drop_id: 'drop-private',
          curation_id: 'curation-private-art',
          created_at: 3003,
          updated_at: 3003,
          wave_id: privateWave.id,
          curated_by: authorCarol.profile_id!,
          priority_order: 1
        },
        {
          drop_id: 'drop-public-a-new',
          curation_id: 'curation-public-a-other',
          created_at: 3004,
          updated_at: 3004,
          wave_id: publicWaveA.id,
          curated_by: authorDave.profile_id!,
          priority_order: 1
        },
        {
          drop_id: 'drop-public-a-old',
          curation_id: 'curation-public-a-other',
          created_at: 3005,
          updated_at: 3005,
          wave_id: publicWaveA.id,
          curated_by: authorAlice.profile_id!,
          priority_order: 2
        }
      ]
    },
    {
      table: DROP_MEDIA_TABLE,
      rows: [
        aDropMediaRow({
          drop_id: 'drop-public-a-new',
          drop_part_id: 1,
          url: 'https://example.com/new-public-a-1.png',
          mime_type: 'image/png'
        }),
        aDropMediaRow({
          drop_id: 'drop-public-a-new',
          drop_part_id: 2,
          url: 'https://example.com/new-public-a-2.mp4',
          mime_type: 'video/mp4'
        }),
        aDropMediaRow({
          drop_id: 'drop-private',
          drop_part_id: 1,
          url: 'https://example.com/private.png',
          mime_type: 'image/png'
        })
      ]
    },
    {
      table: DROP_RELATIONS_TABLE,
      rows: [
        {
          parent_id: 'drop-parent',
          child_id: 'drop-public-a-new',
          child_serial_no: 103,
          wave_id: publicWaveA.id
        },
        {
          parent_id: 'drop-parent',
          child_id: 'drop-private',
          child_serial_no: 102,
          wave_id: privateWave.id
        }
      ]
    }
  ],
  () => {
    it('finds the latest visible ids within a wave and respects max serial', async () => {
      await expect(
        repo.findLightDropIdsByWave(
          {
            limit: 10,
            max_serial_no: 103,
            min_serial_no: 0,
            older_first: false,
            group_ids_user_is_eligible_for: [],
            wave_id: publicWaveA.id
          },
          ctx
        )
      ).resolves.toEqual([
        { id: 'drop-public-a-new', serial_no: 103 },
        { id: 'drop-public-a-old', serial_no: 101 }
      ]);
    });

    it('returns no wave-scoped rows when the wave is not visible', async () => {
      await expect(
        repo.findLightDropIdsByWave(
          {
            limit: 10,
            max_serial_no: null,
            min_serial_no: null,
            older_first: false,
            group_ids_user_is_eligible_for: [],
            wave_id: privateWave.id
          },
          ctx
        )
      ).resolves.toEqual([]);
    });

    it('finds the latest visible ids globally and skips private waves without membership', async () => {
      await expect(
        repo.findVisibleLightDropIds(
          {
            limit: 10,
            min_serial_no: null,
            max_serial_no: null,
            older_first: false,
            group_ids_user_is_eligible_for: []
          },
          ctx
        )
      ).resolves.toEqual([
        { id: 'drop-public-b', serial_no: 104 },
        { id: 'drop-public-a-new', serial_no: 103 },
        { id: 'drop-public-a-old', serial_no: 101 }
      ]);
    });

    it('includes eligible private waves in the global selector', async () => {
      await expect(
        repo.findVisibleLightDropIds(
          {
            limit: 10,
            min_serial_no: null,
            max_serial_no: null,
            older_first: false,
            group_ids_user_is_eligible_for: ['group-1']
          },
          ctx
        )
      ).resolves.toEqual([
        { id: 'drop-public-b', serial_no: 104 },
        { id: 'drop-public-a-new', serial_no: 103 },
        { id: 'drop-private', serial_no: 102 },
        { id: 'drop-public-a-old', serial_no: 101 }
      ]);
    });

    it('finds visible drops by parent drop id and wave visibility', async () => {
      await expect(
        repo
          .findVisibleDrops(
            {
              limit: 10,
              offset: 0,
              parent_drop_id: 'drop-parent',
              serial_nos: null,
              ids: null,
              group_ids_user_is_eligible_for: []
            },
            ctx
          )
          .then((drops) => drops.map((drop) => drop.id))
      ).resolves.toEqual(['drop-public-a-new']);

      await expect(
        repo
          .findVisibleDrops(
            {
              limit: 10,
              offset: 0,
              parent_drop_id: 'drop-parent',
              serial_nos: null,
              ids: null,
              group_ids_user_is_eligible_for: ['group-1']
            },
            ctx
          )
          .then((drops) => drops.map((drop) => drop.id))
      ).resolves.toEqual(['drop-public-a-new', 'drop-private']);
    });

    it('finds visible drops by serial numbers across waves', async () => {
      await expect(
        repo
          .findVisibleDrops(
            {
              limit: 10,
              offset: 0,
              parent_drop_id: null,
              serial_nos: [104, 103, 102, 101],
              ids: null,
              group_ids_user_is_eligible_for: []
            },
            ctx
          )
          .then((drops) => drops.map((drop) => drop.id))
      ).resolves.toEqual([
        'drop-public-b',
        'drop-public-a-new',
        'drop-public-a-old'
      ]);

      await expect(
        repo
          .findVisibleDrops(
            {
              limit: 10,
              offset: 0,
              parent_drop_id: null,
              serial_nos: [104, 103, 102, 101],
              ids: null,
              group_ids_user_is_eligible_for: ['group-1']
            },
            ctx
          )
          .then((drops) => drops.map((drop) => drop.id))
      ).resolves.toEqual([
        'drop-public-b',
        'drop-public-a-new',
        'drop-private',
        'drop-public-a-old'
      ]);
    });

    it('finds visible drops by ids across waves', async () => {
      await expect(
        repo
          .findVisibleDrops(
            {
              limit: 10,
              offset: 0,
              parent_drop_id: null,
              serial_nos: null,
              ids: ['drop-public-b', 'drop-private', 'drop-public-a-new'],
              group_ids_user_is_eligible_for: []
            },
            ctx
          )
          .then((drops) => drops.map((drop) => drop.id))
      ).resolves.toEqual(['drop-public-b', 'drop-public-a-new']);

      await expect(
        repo
          .findVisibleDrops(
            {
              limit: 10,
              offset: 0,
              parent_drop_id: null,
              serial_nos: null,
              ids: ['drop-public-b', 'drop-private', 'drop-public-a-new'],
              group_ids_user_is_eligible_for: ['group-1']
            },
            ctx
          )
          .then((drops) => drops.map((drop) => drop.id))
      ).resolves.toEqual([
        'drop-public-b',
        'drop-public-a-new',
        'drop-private'
      ]);
    });

    it('does not include private waves for admin-group-only eligibility in the global selector', async () => {
      await expect(
        repo.findVisibleLightDropIds(
          {
            limit: 10,
            min_serial_no: null,
            max_serial_no: null,
            older_first: false,
            group_ids_user_is_eligible_for: ['admin-group']
          },
          ctx
        )
      ).resolves.toEqual([
        { id: 'drop-public-b', serial_no: 104 },
        { id: 'drop-public-a-new', serial_no: 103 },
        { id: 'drop-public-a-old', serial_no: 101 }
      ]);
    });

    it('does not include private wave-scoped rows for admin-group-only eligibility', async () => {
      await expect(
        repo.findLightDropIdsByWave(
          {
            limit: 10,
            max_serial_no: null,
            min_serial_no: null,
            older_first: false,
            group_ids_user_is_eligible_for: ['admin-group'],
            wave_id: privateWave.id
          },
          ctx
        )
      ).resolves.toEqual([]);
    });

    it('finds latest drops by curation name across visible waves', async () => {
      const results = await repo.findLatestDrops(
        {
          amount: 10,
          serial_no_less_than: null,
          group_ids_user_is_eligible_for: [],
          group_id: null,
          wave_id: null,
          curation_id: null,
          curation_name: 'Art',
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      );

      expect(results.map((it) => it.id)).toEqual([
        'drop-public-b',
        'drop-public-a-old'
      ]);
    });

    it('does not find latest drops by author through admin-group-only eligibility', async () => {
      const results = await repo.findLatestDrops(
        {
          amount: 10,
          serial_no_less_than: null,
          group_ids_user_is_eligible_for: ['admin-group'],
          group_id: null,
          wave_id: null,
          curation_id: null,
          curation_name: null,
          author_id: authorDave.profile_id,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      );

      expect(results).toEqual([]);
    });

    it('finds latest drops by serial numbers across eligible waves', async () => {
      const resultsWithoutPrivate = await repo.findLatestDrops(
        {
          amount: 10,
          serial_no_less_than: null,
          group_ids_user_is_eligible_for: [],
          group_id: null,
          wave_id: null,
          curation_id: null,
          curation_name: null,
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: [104, 103, 102, 101],
          contains_media: false
        },
        ctx
      );

      expect(resultsWithoutPrivate.map((it) => it.id)).toEqual([
        'drop-public-b',
        'drop-public-a-new',
        'drop-public-a-old'
      ]);

      const resultsWithPrivate = await repo.findLatestDrops(
        {
          amount: 10,
          serial_no_less_than: null,
          group_ids_user_is_eligible_for: ['group-1'],
          group_id: null,
          wave_id: null,
          curation_id: null,
          curation_name: null,
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: [104, 103, 102, 101],
          contains_media: false
        },
        ctx
      );

      expect(resultsWithPrivate.map((it) => it.id)).toEqual([
        'drop-public-b',
        'drop-public-a-new',
        'drop-private',
        'drop-public-a-old'
      ]);
    });

    it('does not find a private drop by id through admin-group-only eligibility', async () => {
      await expect(
        repo.findDropByIdWithEligibilityCheck(
          'drop-private',
          ['admin-group'],
          undefined
        )
      ).resolves.toBeNull();
      await expect(
        repo.findDropByIdWithEligibilityCheck(
          'drop-private',
          ['group-1'],
          undefined
        )
      ).resolves.toMatchObject({ id: 'drop-private' });
    });

    it('finds several drops by id with the same wave read rule as one by id', async () => {
      const ids = [
        'drop-public-b',
        'drop-private',
        'drop-public-a-old',
        'drop-missing'
      ];
      for (const groups of [[], ['admin-group'], ['group-1']]) {
        const one = await Promise.all(
          ids.map((id) =>
            repo.findDropByIdWithEligibilityCheck(id, groups, undefined)
          )
        );
        const several = await repo.findDropsByIdsWithEligibilityCheck(
          ids,
          groups,
          undefined
        );
        expect(new Set(several.map((it) => it.id))).toEqual(
          new Set(one.filter((it) => it !== null).map((it) => it!.id))
        );
        expect(several).toHaveLength(one.filter((it) => it !== null).length);
      }
      await expect(
        repo.findDropsByIdsWithEligibilityCheck([], ['group-1'], undefined)
      ).resolves.toEqual([]);
    });

    it('does not find private drop ids in a wave range through admin-group-only eligibility', async () => {
      await expect(
        repo.findDropIdsInWaveRange(
          {
            wave_id: privateWave.id,
            min_serial_no: 0,
            max_serial_no: 200,
            limit: 10,
            group_ids_user_is_eligible_for: ['admin-group']
          },
          ctx
        )
      ).resolves.toEqual([]);
      await expect(
        repo.findDropIdsInWaveRange(
          {
            wave_id: privateWave.id,
            min_serial_no: 0,
            max_serial_no: 200,
            limit: 10,
            group_ids_user_is_eligible_for: ['group-1']
          },
          ctx
        )
      ).resolves.toEqual([{ id: 'drop-private', serial_no: 102 }]);
    });

    it('finds drops in a curation by priority order', async () => {
      const results = await repo.findDropsByCurationPriorityOrder(
        {
          wave_id: publicWaveA.id,
          curation_id: 'curation-public-a-other',
          limit: 10,
          offset: 0
        },
        ctx
      );

      expect(
        results.map((it) => ({
          id: it.id,
          drop_priority_order: it.drop_priority_order
        }))
      ).toEqual([
        { id: 'drop-public-a-old', drop_priority_order: 2 },
        { id: 'drop-public-a-new', drop_priority_order: 1 }
      ]);
    });

    it('hydrates wave, author, first part and first-part media only', async () => {
      const results = await repo.findLightDropsByIds(
        ['drop-public-a-old', 'drop-public-a-new'],
        [],
        ctx
      );

      expect(results.map((it) => it.id)).toEqual([
        'drop-public-a-new',
        'drop-public-a-old'
      ]);
      expect(results[0]).toMatchObject({
        id: 'drop-public-a-new',
        wave_name: 'Public A',
        author: 'bob',
        created_at: 1003,
        part_drop_part_id: 1,
        part_content: 'Newest public A part 1',
        part_quoted_drop_id: 'quoted-drop-1'
      });
      expect(JSON.parse(results[0].medias_json ?? '[]')).toEqual([
        {
          url: 'https://example.com/new-public-a-1.png',
          mime_type: 'image/png',
          media_upload_id: null,
          media_status: 'ready',
          media_error: null
        }
      ]);
    });

    it('hydrates light drops only from waves the viewer can read', async () => {
      const ids = ['drop-public-a-new', 'drop-private'];

      await expect(
        repo
          .findLightDropsByIds(ids, [], ctx)
          .then((rows) => rows.map((it) => it.id))
      ).resolves.toEqual(['drop-public-a-new']);
      await expect(
        repo
          .findLightDropsByIds(ids, ['group-1'], ctx)
          .then((rows) =>
            rows.map((it) => it.id).sort((a, b) => a.localeCompare(b))
          )
      ).resolves.toEqual(['drop-private', 'drop-public-a-new']);
    });

    it('carries known media layout hints (waves R11-2) and omits unknown ones', async () => {
      await sqlExecutor.execute(
        `insert into ${DROP_MEDIA_UPLOADS_TABLE}
           (id, profile_id, source, public_key, public_url, ingest_bucket, ingest_key,
            s3_upload_id, declared_mime_type, status, created_at, updated_at,
            width, height, thumbhash)
         values ('upload-hinted', 'author', 'drop', 'k', 'https://example.com/hinted.png',
            'b', 'i', 's3', 'image/png', 'ready', 1, 1, 640, 480, 'HBkSHYSIeHiPiHh8eJd4eTN0EEQG')`
      );
      await sqlExecutor.execute(
        `insert into ${DROP_MEDIA_TABLE} (drop_id, drop_part_id, url, mime_type, media_upload_id, wave_id)
         values ('drop-public-a-old', 1, 'https://example.com/hinted.png', 'image/png', 'upload-hinted', :waveId)`,
        { waveId: publicWaveA.id }
      );

      const [light] = await repo.findLightDropsByIds(
        ['drop-public-a-old'],
        [],
        ctx
      );
      const media = await repo.getDropMedia([
        'drop-public-a-old',
        'drop-public-a-new'
      ]);

      expect(JSON.parse(light.medias_json ?? '[]')).toEqual([
        {
          url: 'https://example.com/hinted.png',
          mime_type: 'image/png',
          media_upload_id: 'upload-hinted',
          media_status: 'ready',
          media_error: null,
          width: 640,
          height: 480,
          thumbhash: 'HBkSHYSIeHiPiHh8eJd4eTN0EEQG'
        }
      ]);
      expect(media['drop-public-a-old']).toEqual([
        expect.objectContaining({
          media_width: 640,
          media_height: 480,
          media_thumbhash: 'HBkSHYSIeHiPiHh8eJd4eTN0EEQG'
        })
      ]);
      expect(media['drop-public-a-new'][0]).toMatchObject({
        media_width: null,
        media_height: null,
        media_thumbhash: null
      });
    });
  }
);

const collapsedRepliesWave = aWave(
  { visibility_group_id: null, chat_replies_collapsed: true },
  { id: 'wave-collapsed-replies', serial_no: 21, name: 'Collapsed Replies' }
);
const inlineRepliesWave = aWave(
  { visibility_group_id: null },
  { id: 'wave-inline-replies', serial_no: 22, name: 'Inline Replies' }
);

describeWithSeed(
  'DropsDb collapsed replies',
  [
    withWaves([collapsedRepliesWave, inlineRepliesWave]),
    {
      table: DROPS_TABLE,
      rows: [
        aDropRow({
          id: 'collapsed-root',
          serial_no: 501,
          wave_id: collapsedRepliesWave.id,
          author_id: 'profile-alice',
          created_at: 501
        }),
        aDropRow({
          id: 'collapsed-reply',
          serial_no: 502,
          wave_id: collapsedRepliesWave.id,
          author_id: 'profile-bob',
          created_at: 502,
          reply_to_drop_id: 'collapsed-root'
        }),
        aDropRow({
          id: 'collapsed-nested-reply',
          serial_no: 503,
          wave_id: collapsedRepliesWave.id,
          author_id: 'profile-carol',
          created_at: 503,
          reply_to_drop_id: 'collapsed-reply'
        }),
        aDropRow({
          id: 'inline-root',
          serial_no: 511,
          wave_id: inlineRepliesWave.id,
          author_id: 'profile-alice',
          created_at: 511
        }),
        aDropRow({
          id: 'inline-reply',
          serial_no: 512,
          wave_id: inlineRepliesWave.id,
          author_id: 'profile-bob',
          created_at: 512,
          reply_to_drop_id: 'inline-root'
        })
      ]
    },
    {
      table: DROP_RELATIONS_TABLE,
      rows: [
        {
          parent_id: 'collapsed-root',
          child_id: 'collapsed-reply',
          child_serial_no: 502,
          wave_id: collapsedRepliesWave.id
        },
        {
          parent_id: 'collapsed-root',
          child_id: 'collapsed-nested-reply',
          child_serial_no: 503,
          wave_id: collapsedRepliesWave.id
        },
        {
          parent_id: 'collapsed-reply',
          child_id: 'collapsed-nested-reply',
          child_serial_no: 503,
          wave_id: collapsedRepliesWave.id
        },
        {
          parent_id: 'collapsed-root',
          child_id: 'collapsed-deleted-reply',
          child_serial_no: 504,
          wave_id: collapsedRepliesWave.id
        },
        {
          parent_id: 'inline-root',
          child_id: 'inline-reply',
          child_serial_no: 512,
          wave_id: inlineRepliesWave.id
        }
      ]
    }
  ],
  () => {
    const feedIds = (wave_id: string, exclude_replies: boolean) =>
      repo
        .findLatestDropsSimple(
          {
            wave_id,
            amount: 10,
            serial_no_limit: null,
            search_strategy: 'FIND_OLDER',
            drop_type: null,
            exclude_replies
          },
          ctx
        )
        .then((drops) => drops.map((drop) => drop.id));

    it('leaves replies out of the wave feed only when asked', async () => {
      await expect(feedIds(collapsedRepliesWave.id, true)).resolves.toEqual([
        'collapsed-root'
      ]);
      await expect(feedIds(collapsedRepliesWave.id, false)).resolves.toEqual([
        'collapsed-nested-reply',
        'collapsed-reply',
        'collapsed-root'
      ]);
    });

    it('filters one thread in an inline wave before paginating', async () => {
      await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const tx = { ...ctx, connection };
          await sqlExecutor.execute(
            `insert into ${DROPS_TABLE}
            (id, serial_no, wave_id, author_id, created_at, parts_count, drop_type, reply_to_drop_id)
            values ('mixed-root', 513, :waveId, 'profile-alice', 513, 1, 'CHAT', null),
                   ('mixed-reply', 514, :waveId, 'profile-bob', 514, 1, 'CHAT', 'mixed-root'),
                   ('mixed-nested-reply', 515, :waveId, 'profile-carol', 515, 1, 'CHAT', 'mixed-reply')`,
            { waveId: inlineRepliesWave.id },
            { wrappedConnection: connection }
          );
          await sqlExecutor.execute(
            `insert into ${DROP_RELATIONS_TABLE} (parent_id, child_id, child_serial_no, wave_id)
            values ('mixed-root', 'mixed-reply', 514, :waveId),
                   ('mixed-root', 'mixed-nested-reply', 515, :waveId),
                   ('mixed-reply', 'mixed-nested-reply', 515, :waveId)`,
            { waveId: inlineRepliesWave.id },
            { wrappedConnection: connection }
          );
          const setCollapsed = (collapseReplies: boolean) =>
            repo.setDropReplyCollapse(
              {
                dropId: 'mixed-root',
                waveId: inlineRepliesWave.id,
                collapseReplies
              },
              tx
            );
          const readFeed = async (
            respect_drop_reply_collapse: boolean,
            serial_no_limit: number | null = null
          ) =>
            (
              await repo.findLatestDropsSimple(
                {
                  wave_id: inlineRepliesWave.id,
                  amount: 2,
                  serial_no_limit,
                  search_strategy: 'FIND_OLDER',
                  drop_type: null,
                  respect_drop_reply_collapse
                },
                tx
              )
            ).map((drop) => drop.id);

          await expect(repo.hasDropReplies('mixed-root', tx)).resolves.toBe(
            true
          );
          await expect(
            repo.hasDropReplies('mixed-nested-reply', tx)
          ).resolves.toBe(false);
          await setCollapsed(true);
          await expect(readFeed(false)).resolves.toEqual([
            'mixed-nested-reply',
            'mixed-reply'
          ]);
          await expect(readFeed(true)).resolves.toEqual([
            'mixed-root',
            'inline-reply'
          ]);
          await expect(readFeed(true, 512)).resolves.toEqual(['inline-root']);
          await expect(
            repo.findDropIdsInWaveRange(
              {
                wave_id: inlineRepliesWave.id,
                min_serial_no: 0,
                max_serial_no: 999,
                limit: 10,
                group_ids_user_is_eligible_for: [],
                respect_drop_reply_collapse: true
              },
              tx
            )
          ).resolves.toEqual([
            { id: 'inline-root', serial_no: 511 },
            { id: 'inline-reply', serial_no: 512 },
            { id: 'mixed-root', serial_no: 513 }
          ]);
          await expect(
            repo.findCollapsedReplyRoots(
              ['mixed-nested-reply', 'inline-reply'],
              tx
            )
          ).resolves.toEqual({
            'mixed-nested-reply': { id: 'mixed-root', serial_no: 513 }
          });
          await expect(
            repo.countCollapsedRepliesOfGivenDrops(
              ['mixed-root', 'inline-root'],
              tx
            )
          ).resolves.toEqual({ 'mixed-root': 2 });
          await setCollapsed(false);
          await expect(repo.hasDropReplies('mixed-root', tx)).resolves.toBe(
            true
          );
          await expect(readFeed(true)).resolves.toEqual([
            'mixed-nested-reply',
            'mixed-reply'
          ]);
          await sqlExecutor.execute(
            `delete from ${DROP_RELATIONS_TABLE} where parent_id in ('mixed-root', 'mixed-reply')`,
            {},
            { wrappedConnection: connection }
          );
          await sqlExecutor.execute(
            `delete from ${DROPS_TABLE} where id in ('mixed-root', 'mixed-reply', 'mixed-nested-reply')`,
            {},
            { wrappedConnection: connection }
          );
        }
      );
    });

    it('resolves the top-level ancestor for a wave-wide collapsed reply', async () => {
      const replyIds = [
        'collapsed-nested-reply',
        'collapsed-reply',
        'inline-reply'
      ];
      await expect(
        repo.findCollapsedReplyRoots(replyIds, ctx)
      ).resolves.toEqual({});
      await expect(
        repo.findCollapsedReplyRoots(replyIds, ctx, true)
      ).resolves.toEqual({
        'collapsed-nested-reply': { id: 'collapsed-root', serial_no: 501 },
        'collapsed-reply': { id: 'collapsed-root', serial_no: 501 }
      });
    });

    it('counts existing thread replies only in collapsed-reply waves', async () => {
      await expect(
        repo.countCollapsedRepliesOfGivenDrops(
          ['collapsed-root', 'collapsed-reply', 'inline-root'],
          ctx
        )
      ).resolves.toEqual({ 'collapsed-root': 2, 'collapsed-reply': 1 });
      await expect(
        repo.countCollapsedRepliesOfGivenDrops([], ctx)
      ).resolves.toEqual({});
    });

    it('leaves collapsed replies out of light drop id pages', async () => {
      const lightIds = (wave_id: string) =>
        repo.findLightDropIdsByWave(
          {
            limit: 10,
            max_serial_no: null,
            min_serial_no: null,
            older_first: false,
            group_ids_user_is_eligible_for: [],
            wave_id
          },
          ctx
        );

      await expect(lightIds(collapsedRepliesWave.id)).resolves.toEqual([
        { id: 'collapsed-root', serial_no: 501 }
      ]);
      await expect(lightIds(inlineRepliesWave.id)).resolves.toEqual([
        { id: 'inline-reply', serial_no: 512 },
        { id: 'inline-root', serial_no: 511 }
      ]);
    });

    it('leaves collapsed replies out of drop id ranges', async () => {
      await expect(
        repo.findDropIdsInWaveRange(
          {
            wave_id: collapsedRepliesWave.id,
            min_serial_no: 0,
            max_serial_no: 1000,
            limit: 10,
            group_ids_user_is_eligible_for: []
          },
          ctx
        )
      ).resolves.toEqual([{ id: 'collapsed-root', serial_no: 501 }]);
    });
  }
);

describeWithSeed(
  'DropsDb chain poll pointer rows',
  {
    table: DROP_METADATA_TABLE,
    rows: [
      {
        drop_id: 'pointer-drop',
        data_key: 'chain_poll',
        data_value: '0xpoll',
        wave_id: publicWaveA.id
      },
      {
        drop_id: 'pointer-drop',
        data_key: 'chain_poll_document',
        data_value: 'cid',
        wave_id: publicWaveA.id
      },
      {
        drop_id: 'pointer-drop',
        data_key: 'colour',
        data_value: 'red',
        wave_id: publicWaveA.id
      },
      // Spellings the column's collation matches (accent, case): ordinary
      // metadata, shown and naming no poll.
      {
        drop_id: 'lookalike-drop',
        data_key: 'chaín_poll',
        data_value: '0xpoll',
        wave_id: publicWaveA.id
      },
      {
        drop_id: 'lookalike-drop',
        data_key: 'CHAIN_POLL_DOCUMENT',
        data_value: 'cid',
        wave_id: publicWaveA.id
      }
    ]
  },
  () => {
    it('hides and counts the reserved keys only as spelled exactly', async () => {
      await expect(repo.hasChainPollPointer('pointer-drop', ctx)).resolves.toBe(
        true
      );
      await expect(
        repo.hasChainPollPointer('lookalike-drop', ctx)
      ).resolves.toBe(false);

      const keysOf = (rows: { drop_id: string; data_key: string }[]) =>
        rows.map((row) => `${row.drop_id}:${row.data_key}`).sort();
      expect(
        keysOf(
          await repo.findMetadataByDropIds(['pointer-drop', 'lookalike-drop'])
        )
      ).toEqual([
        'lookalike-drop:CHAIN_POLL_DOCUMENT',
        'lookalike-drop:chaín_poll',
        'pointer-drop:colour'
      ]);
      expect(
        keysOf(await repo.findMetadataByDropId('lookalike-drop', ctx))
      ).toEqual([
        'lookalike-drop:CHAIN_POLL_DOCUMENT',
        'lookalike-drop:chaín_poll'
      ]);
    });
  }
);
