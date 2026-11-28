import 'reflect-metadata';
import { DropType } from '@/entities/IDrop';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  assertLatestDropTimes,
  insertDrop,
  insertWave,
  SEEDED_AT
} from './mint-log-rebuild.seed-rows';

/**
 * The seed's drops carry the metrics 6529.io's drop creation writes. Each
 * listed wave has the drops given; its wave_metrics row holds the counts and
 * latest drop time those drops give, and so does each author's
 * wave_dropper_metrics row, with no row for anyone else. Plain SQL, not the
 * recount, so the recount isn't checked against itself.
 */
async function expectDropMetrics(
  waves: readonly {
    readonly waveId: string;
    readonly chat: number;
    readonly participatory: number;
  }[]
): Promise<void> {
  for (const wave of waves) {
    const [want] = await sqlExecutor.execute<{
      chat: number;
      participatory: number;
      latest: number;
    }>(
      `select sum(drop_type = 'CHAT') as chat,
              sum(drop_type = 'PARTICIPATORY') as participatory,
              max(created_at) as latest
         from drops where wave_id = :waveId`,
      { waveId: wave.waveId }
    );
    expect(Number(want.chat)).toBe(wave.chat);
    expect(Number(want.participatory)).toBe(wave.participatory);
    const [row] = await sqlExecutor.execute<{
      drops_count: number;
      participatory_drops_count: number;
      latest_drop_timestamp: number;
    }>(
      `select drops_count, participatory_drops_count, latest_drop_timestamp
         from wave_metrics where wave_id = :waveId`,
      { waveId: wave.waveId }
    );
    expect(row).toBeDefined();
    expect(Number(row.drops_count)).toBe(wave.chat);
    expect(Number(row.participatory_drops_count)).toBe(wave.participatory);
    expect(Number(row.latest_drop_timestamp)).toBe(Number(want.latest));
    const [droppers] = await sqlExecutor.execute<{
      dropper_rows: number;
      authors: number;
    }>(
      `select (select count(*) from wave_dropper_metrics
                where wave_id = :waveId) as dropper_rows,
              (select count(distinct author_id) from drops
                where wave_id = :waveId) as authors`,
      { waveId: wave.waveId }
    );
    expect(Number(droppers.dropper_rows)).toBe(Number(droppers.authors));
  }
  const authorsOff = await sqlExecutor.execute(
    `select d.wave_id, d.author_id
       from (select wave_id, author_id,
                    sum(drop_type = 'CHAT') as chat,
                    sum(drop_type = 'PARTICIPATORY') as participatory,
                    max(created_at) as latest
               from drops
              where wave_id in (:waveIds)
              group by wave_id, author_id) d
       left join wave_dropper_metrics m
         on m.wave_id = d.wave_id and m.dropper_id = d.author_id
      where m.wave_id is null
         or m.drops_count <> d.chat
         or m.participatory_drops_count <> d.participatory
         or m.latest_drop_timestamp <> d.latest`,
    { waveIds: waves.map((wave) => wave.waveId) }
  );
  expect(authorsOff).toEqual([]);
}

describeWithSeed("the mint seed's drops", [], () => {
  const WAVE = '00000000-0000-4000-8000-00000000f0c1';
  const CREATOR = 'mint-seed-test-creator';
  const ARTIST = 'mint-seed-test-artist';

  it('write the metrics 6529.io writes for each created drop, once', async () => {
    // The description, a chat drop by the creator at SEEDED_AT.
    await insertWave({
      id: WAVE,
      createdBy: CREATOR,
      descriptionDropId: '00000000-0000-4000-8000-00000000f0c2'
    });
    const artwork = {
      id: '00000000-0000-4000-8000-00000000f0c3',
      waveId: WAVE,
      authorId: ARTIST,
      createdAt: SEEDED_AT + 60_000,
      dropType: DropType.PARTICIPATORY,
      content: 'An artwork for the test.'
    };
    await insertDrop(artwork);
    // A drop already there adds nothing.
    await insertDrop(artwork);

    await expectDropMetrics([{ waveId: WAVE, chat: 1, participatory: 1 }]);
    const droppers = await sqlExecutor.execute<{
      dropper_id: string;
      drops_count: number;
      participatory_drops_count: number;
      latest_drop_timestamp: number;
    }>(
      `select dropper_id, drops_count, participatory_drops_count,
              latest_drop_timestamp
         from wave_dropper_metrics where wave_id = :wave order by dropper_id`,
      { wave: WAVE }
    );
    expect(
      droppers.map((row) => [
        row.dropper_id,
        Number(row.drops_count),
        Number(row.participatory_drops_count),
        Number(row.latest_drop_timestamp)
      ])
    ).toEqual([
      [ARTIST, 0, 1, SEEDED_AT + 60_000],
      [CREATOR, 1, 0, SEEDED_AT]
    ]);
  });

  it("leave a wave's latest drop time behind when written out of order, which the end check finds", async () => {
    await insertWave({
      id: WAVE,
      createdBy: CREATOR,
      descriptionDropId: '00000000-0000-4000-8000-00000000f0c2'
    });
    const drop = {
      waveId: WAVE,
      authorId: ARTIST,
      dropType: DropType.CHAT,
      content: 'A drop for the test.'
    };
    await insertDrop({
      ...drop,
      id: '00000000-0000-4000-8000-00000000f0c4',
      createdAt: SEEDED_AT + 60_000
    });
    await assertLatestDropTimes([WAVE]);
    await insertDrop({
      ...drop,
      id: '00000000-0000-4000-8000-00000000f0c5',
      createdAt: SEEDED_AT + 30_000
    });

    await expect(assertLatestDropTimes([WAVE])).rejects.toThrow(
      "isn't its newest drop's"
    );
    // A newer drop brings it back.
    await insertDrop({
      ...drop,
      id: '00000000-0000-4000-8000-00000000f0c6',
      createdAt: SEEDED_AT + 90_000
    });
    await assertLatestDropTimes([WAVE]);
  });
});
