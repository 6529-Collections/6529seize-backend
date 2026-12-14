import 'reflect-metadata';
import {
  DROPS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  WAVE_METRICS_TABLE
} from '@/constants';
import {
  withLegacyCompetitionGetFacade,
  withoutLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import { DropType } from '@/entities/IDrop';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { WavesApiDb } from './waves.api.db';

const repo = new WavesApiDb(() => sqlExecutor);
const ctx: RequestContext = { timer: undefined };

const CUTOFF = 1_000_000;
const viewer = 'hot-waves-viewer';
const author = (n: number) => `hot-waves-author-${n}`;

function itInReadScopes(name: string, action: () => Promise<void>) {
  it.each([false, true])(`${name} (GET facade: %s)`, async (useFacade) => {
    await (
      useFacade
        ? withLegacyCompetitionGetFacade
        : withoutLegacyCompetitionGetFacade
    )(action);
  });
}

let nextSerialNo = 1;
function drops(
  waveId: string,
  authors: number[],
  createdAt: number
): Record<string, unknown>[] {
  return authors.map((authorNo) => {
    const serialNo = nextSerialNo++;
    return {
      serial_no: serialNo,
      id: `hot-waves-drop-${serialNo}`,
      wave_id: waveId,
      author_id: author(authorNo),
      created_at: createdAt + serialNo,
      updated_at: null,
      title: null,
      parts_count: 1,
      reply_to_drop_id: null,
      reply_to_part_id: null,
      drop_type: DropType.CHAT,
      signature: null,
      hide_link_preview: false
    };
  });
}

const wave = (id: string, props: Parameters<typeof aWave>[0] = {}) =>
  aWave(props, { id, name: `Hot waves ${id}` });

// Hot: public root waves with drops from three or more authors since the
// cutoff, most drops first, then by id.
const mostDrops = wave('hot-waves-most-drops');
const tiedB = wave('hot-waves-tied-b');
const tiedA = wave('hot-waves-tied-a');
const followed = wave('hot-waves-followed');
// Not hot.
const twoAuthors = wave('hot-waves-two-authors');
const oldDropsOnly = wave('hot-waves-old-drops-only');
const membersOnly = wave('hot-waves-members-only', {
  visibility_group_id: 'hot-waves-group'
});
const chatGroup = wave('hot-waves-chat-group', {
  chat_group_id: 'hot-waves-group'
});
const subwave = wave('hot-waves-subwave', { parent_wave_id: mostDrops.id });

const recent = CUTOFF;
const old = CUTOFF - 500_000;
const dropRows = [
  // Old drops do not count: five recent drops here, from three authors.
  ...drops(mostDrops.id, [1, 2, 3, 1, 1], recent),
  ...drops(mostDrops.id, [4, 5, 6, 7, 8, 9, 10], old),
  ...drops(tiedB.id, [1, 2, 3, 3], recent),
  ...drops(tiedA.id, [4, 5, 6, 6], recent),
  ...drops(followed.id, [1, 2, 3], recent),
  ...drops(twoAuthors.id, [1, 2, 1, 2, 1, 2, 1], recent),
  ...drops(oldDropsOnly.id, [1, 2, 3, 4, 5, 6, 7, 8], old),
  ...drops(membersOnly.id, [1, 2, 3, 4, 5, 6], recent),
  ...drops(chatGroup.id, [1, 2, 3, 4, 5, 6], recent),
  ...drops(subwave.id, [1, 2, 3, 4, 5, 6], recent)
];
const allWaves = [
  mostDrops,
  tiedB,
  tiedA,
  followed,
  twoAuthors,
  oldDropsOnly,
  membersOnly,
  chatGroup,
  subwave
];
// As drop inserts leave them: each wave's newest drop time.
const metricRows = allWaves.map((it) => ({
  wave_id: it.id,
  drops_count: 0,
  subscribers_count: 0,
  participatory_drops_count: 0,
  latest_drop_timestamp: Math.max(
    ...dropRows
      .filter((row) => row.wave_id === it.id)
      .map((row) => Number(row.created_at))
  )
}));

/** The single statement findHotWaves ran before, for comparison. */
async function hotWaveIdsOfTheJoin(
  excludeFollowed: boolean,
  limit: number,
  offset: number
): Promise<string[]> {
  const rows = await sqlExecutor.execute<{ id: string }>(
    `with hot_waves as (
       select w.id, count(*) as drop_count
       from waves w
       join ${DROPS_TABLE} d on d.wave_id = w.id
       ${
         excludeFollowed
           ? `left join ${IDENTITY_SUBSCRIPTIONS_TABLE} f
               on f.subscriber_id = :viewer
              and f.target_id = w.id
              and f.target_type = :targetType
              and f.target_action = :action`
           : ``
       }
       where d.created_at >= :cutoff
         and w.visibility_group_id is null
         and w.chat_group_id is null
         and w.parent_wave_id is null
         ${excludeFollowed ? `and f.id is null` : ``}
       group by w.id
       having count(distinct d.author_id) >= 3
       order by drop_count desc, w.id
       limit :limit offset :offset
     )
     select w.id from waves w join hot_waves hw on hw.id = w.id
     order by hw.drop_count desc, w.id`,
    {
      cutoff: CUTOFF,
      viewer,
      targetType: ActivityEventTargetType.WAVE,
      action: ActivityEventAction.DROP_CREATED,
      limit,
      offset
    }
  );
  return rows.map((row) => row.id);
}

describeWithSeed(
  'WavesApiDb.findHotWaves',
  [
    withWaves(allWaves),
    { table: DROPS_TABLE, rows: dropRows },
    { table: WAVE_METRICS_TABLE, rows: metricRows },
    {
      table: IDENTITY_SUBSCRIPTIONS_TABLE,
      rows: [
        {
          subscriber_id: viewer,
          target_id: followed.id,
          target_type: ActivityEventTargetType.WAVE,
          target_action: ActivityEventAction.DROP_CREATED,
          wave_id: followed.id,
          subscribed_to_all_drops: false
        },
        // Following another way, or another viewer's follow, excludes nothing.
        {
          subscriber_id: viewer,
          target_id: tiedA.id,
          target_type: ActivityEventTargetType.WAVE,
          target_action: ActivityEventAction.DROP_REPLIED,
          wave_id: tiedA.id,
          subscribed_to_all_drops: false
        },
        {
          subscriber_id: 'hot-waves-other-viewer',
          target_id: tiedB.id,
          target_type: ActivityEventTargetType.WAVE,
          target_action: ActivityEventAction.DROP_CREATED,
          wave_id: tiedB.id,
          subscribed_to_all_drops: false
        }
      ]
    }
  ],
  () => {
    const hot = (
      excludeFollowed: boolean,
      limit = 20,
      offset = 0
    ): Promise<string[]> =>
      repo
        .findHotWaves(
          {
            cutoffTimestamp: CUTOFF,
            limit,
            offset,
            authenticated_user_id: viewer,
            exclude_followed: excludeFollowed
          },
          ctx
        )
        .then((waves) => waves.map((it) => it.id));

    itInReadScopes(
      'lists public root waves with three or more recent authors, most recent drops first',
      async () => {
        await expect(hot(false)).resolves.toEqual([
          mostDrops.id,
          tiedA.id,
          tiedB.id,
          followed.id
        ]);
      }
    );

    itInReadScopes('leaves out the waves the viewer follows', async () => {
      await expect(hot(true)).resolves.toEqual([
        mostDrops.id,
        tiedA.id,
        tiedB.id
      ]);
    });

    itInReadScopes('pages through the same order', async () => {
      await expect(hot(false, 2, 1)).resolves.toEqual([tiedA.id, tiedB.id]);
      await expect(hot(false, 2, 4)).resolves.toEqual([]);
    });

    itInReadScopes('returns the full wave rows', async () => {
      const [first] = await repo.findHotWaves(
        {
          cutoffTimestamp: CUTOFF,
          limit: 1,
          authenticated_user_id: null,
          exclude_followed: false
        },
        ctx
      );
      expect(first).toMatchObject({
        id: mostDrops.id,
        name: mostDrops.name,
        parent_wave_id: null,
        visibility_group_id: null
      });
    });

    it('gives what the single joined statement gave, page by page', async () => {
      for (const excludeFollowed of [false, true]) {
        for (const [limit, offset] of [
          [20, 0],
          [1, 0],
          [2, 1],
          [3, 3]
        ]) {
          await expect(hot(excludeFollowed, limit, offset)).resolves.toEqual(
            await hotWaveIdsOfTheJoin(excludeFollowed, limit, offset)
          );
        }
      }
    });
  }
);

// Candidates come from wave_metrics, not from the drops themselves. Every drop
// insert moves latest_drop_timestamp (an API post after its commit, with a
// recount by waveDropMetricsRefreshLoop within a minute if that write fails;
// rebuilds recount after they finish), so a wave is missing here only until
// its metrics catch up.
const recorded = wave('hot-waves-recorded');
const unrecorded = wave('hot-waves-unrecorded');
const behind = wave('hot-waves-metrics-behind');
const metricsCaseDrops = [
  ...drops(recorded.id, [1, 2, 3], recent),
  ...drops(unrecorded.id, [1, 2, 3, 4], recent),
  ...drops(behind.id, [1, 2, 3, 4], recent)
];
const metricsRow = (waveId: string, latestDropTimestamp: number) => ({
  wave_id: waveId,
  drops_count: 0,
  subscribers_count: 0,
  participatory_drops_count: 0,
  latest_drop_timestamp: latestDropTimestamp
});

describeWithSeed(
  'WavesApiDb.findHotWaves candidates',
  [
    withWaves([recorded, unrecorded, behind]),
    { table: DROPS_TABLE, rows: metricsCaseDrops },
    {
      table: WAVE_METRICS_TABLE,
      rows: [
        metricsRow(recorded.id, recent + 10_000),
        metricsRow(behind.id, old)
      ]
    }
  ],
  () => {
    itInReadScopes(
      'lists only the waves whose metrics show a drop since the cutoff',
      async () => {
        const waves = await repo.findHotWaves(
          {
            cutoffTimestamp: CUTOFF,
            limit: 20,
            authenticated_user_id: null,
            exclude_followed: false
          },
          ctx
        );
        expect(waves.map((it) => it.id)).toEqual([recorded.id]);
      }
    );
  }
);
