import 'reflect-metadata';
import {
  CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
  DROPS_TABLE,
  IDENTITY_MUTES_TABLE,
  WAVE_READER_METRICS_TABLE
} from '@/constants';
import {
  withLegacyCompetitionGetFacade,
  withoutLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import { DropType } from '@/entities/IDrop';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { UNREAD_COUNT_WAVES_PER_STATEMENT, WavesApiDb } from './waves.api.db';

const repo = new WavesApiDb(() => sqlExecutor);
const ctx: RequestContext = { timer: undefined };

const reader = 'unread-summary-reader';
const otherReader = 'unread-summary-other-reader';
const author = 'unread-summary-author';
const mutedAuthor = 'unread-summary-muted-author';
const blockedAuthor = 'unread-summary-blocked-author';

const NONE = { unread_drops_count: 0, first_unread_drop_serial_no: null };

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
function aDrop({
  waveId,
  authorId = author,
  createdAt,
  replyToDropId = null,
  serialNo = nextSerialNo++
}: {
  waveId: string;
  authorId?: string;
  createdAt: number;
  replyToDropId?: string | null;
  serialNo?: number;
}) {
  return {
    serial_no: serialNo,
    id: `unread-summary-drop-${serialNo}`,
    wave_id: waveId,
    author_id: authorId,
    created_at: createdAt,
    updated_at: null,
    title: null,
    parts_count: 1,
    reply_to_drop_id: replyToDropId,
    reply_to_part_id: replyToDropId ? 1 : null,
    drop_type: DropType.CHAT,
    signature: null,
    hide_link_preview: false
  };
}

function aReaderMetric(
  waveId: string,
  latestReadTimestamp: number,
  { readerId = reader, muted = false } = {}
) {
  return {
    wave_id: waveId,
    reader_id: readerId,
    latest_read_timestamp: latestReadTimestamp,
    muted
  };
}

const wave = (id: string, chatRepliesCollapsed = false) =>
  aWave(
    { chat_replies_collapsed: chatRepliesCollapsed },
    { id, name: `Unread summary ${id}` }
  );

// Read at 1000. Unread: two drops from an ordinary author, one of them a
// reply (counted: replies are not collapsed here). Not unread: drops at or
// before the read position, the reader's own, a muted and a blocked author.
const mixedWave = wave('unread-summary-mixed');
// Read at 1000: the unread reply is in a thread, the unread root counts.
const collapsedWave = wave('unread-summary-collapsed', true);
const mutedWave = wave('unread-summary-muted');
const noReaderRowWave = wave('unread-summary-no-reader-row');
const caughtUpWave = wave('unread-summary-caught-up');
// More waves than one count statement holds, with unread drops on both
// sides of every statement boundary.
const longListWaves = Array.from(
  { length: UNREAD_COUNT_WAVES_PER_STATEMENT * 2 + 5 },
  (_, i) => wave(`unread-summary-long-${String(i).padStart(2, '0')}`)
);
const longListUnread = (i: number) => i % 4;

const mixedDrops = [
  aDrop({ waveId: mixedWave.id, createdAt: 900 }),
  aDrop({ waveId: mixedWave.id, createdAt: 1000 }),
  aDrop({ waveId: mixedWave.id, authorId: reader, createdAt: 1050 }),
  aDrop({ waveId: mixedWave.id, authorId: mutedAuthor, createdAt: 1100 }),
  aDrop({ waveId: mixedWave.id, authorId: blockedAuthor, createdAt: 1150 }),
  aDrop({ waveId: mixedWave.id, createdAt: 1200, serialNo: 501 }),
  aDrop({
    waveId: mixedWave.id,
    createdAt: 1300,
    serialNo: 502,
    replyToDropId: 'unread-summary-drop-1'
  })
];
const collapsedDrops = [
  aDrop({
    waveId: collapsedWave.id,
    createdAt: 1100,
    serialNo: 601,
    replyToDropId: 'unread-summary-drop-1'
  }),
  aDrop({ waveId: collapsedWave.id, createdAt: 1200, serialNo: 602 })
];
const otherDrops = [
  aDrop({ waveId: mutedWave.id, createdAt: 2000 }),
  aDrop({ waveId: noReaderRowWave.id, createdAt: 2000 }),
  aDrop({ waveId: caughtUpWave.id, createdAt: 1000 }),
  aDrop({ waveId: caughtUpWave.id, createdAt: 2000 })
];
const longListDrops = longListWaves.flatMap((longWave, i) =>
  Array.from({ length: longListUnread(i) + 1 }, (_, n) =>
    // The first drop of each wave is read; the rest are unread.
    aDrop({ waveId: longWave.id, createdAt: 1000 + n })
  )
);
const firstLongListUnreadSerial = (i: number) =>
  longListDrops.filter((drop) => drop.wave_id === longListWaves[i].id)[1]
    ?.serial_no ?? null;

const mainWaveIds = [
  mixedWave.id,
  collapsedWave.id,
  mutedWave.id,
  noReaderRowWave.id,
  caughtUpWave.id
];
const mainSummaries = {
  [mixedWave.id]: { unread_drops_count: 2, first_unread_drop_serial_no: 501 },
  [collapsedWave.id]: {
    unread_drops_count: 1,
    first_unread_drop_serial_no: 602
  },
  [mutedWave.id]: NONE,
  [noReaderRowWave.id]: NONE,
  [caughtUpWave.id]: NONE
};

describeWithSeed(
  'WavesApiDb unread summaries from read positions',
  [
    withWaves([
      mixedWave,
      collapsedWave,
      mutedWave,
      noReaderRowWave,
      caughtUpWave,
      ...longListWaves
    ]),
    {
      table: DROPS_TABLE,
      rows: [...mixedDrops, ...collapsedDrops, ...otherDrops, ...longListDrops]
    },
    {
      table: WAVE_READER_METRICS_TABLE,
      rows: [
        aReaderMetric(mixedWave.id, 1000),
        aReaderMetric(collapsedWave.id, 1000),
        aReaderMetric(mutedWave.id, 1000, { muted: true }),
        aReaderMetric(caughtUpWave.id, 2000),
        // Another reader's row and mute change nothing for this reader.
        aReaderMetric(noReaderRowWave.id, 0, { readerId: otherReader }),
        ...longListWaves.map((longWave) => aReaderMetric(longWave.id, 1000))
      ]
    },
    {
      table: IDENTITY_MUTES_TABLE,
      rows: [
        { muter_id: reader, muted_identity_id: mutedAuthor, created_at: 1 },
        { muter_id: otherReader, muted_identity_id: author, created_at: 1 }
      ]
    },
    {
      table: CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
      rows: [
        {
          blocker_profile_id: reader,
          blocked_profile_id: blockedAuthor,
          created_at: 1
        }
      ]
    }
  ],
  () => {
    itInReadScopes(
      'counts unread drops per wave from each read position',
      async () => {
        await expect(
          repo.findIdentityUnreadDropsSummaryByWaveId(
            { identityId: reader, waveIds: mainWaveIds },
            ctx
          )
        ).resolves.toEqual(mainSummaries);
      }
    );

    itInReadScopes('counts a single wave the same way', async () => {
      await expect(
        repo.findIdentityUnreadDropsSummaryByWaveId(
          { identityId: reader, waveIds: [mixedWave.id] },
          ctx
        )
      ).resolves.toEqual({ [mixedWave.id]: mainSummaries[mixedWave.id] });
    });

    itInReadScopes('returns nothing for an empty list', async () => {
      await expect(
        repo.findIdentityUnreadDropsSummaryByWaveId(
          { identityId: reader, waveIds: [] },
          ctx
        )
      ).resolves.toEqual({});
    });

    itInReadScopes(
      'counts a list longer than one count statement, across its boundaries',
      async () => {
        const waveIds = [
          ...longListWaves.map((longWave) => longWave.id),
          ...mainWaveIds
        ];
        await expect(
          repo.findIdentityUnreadDropsSummaryByWaveId(
            { identityId: reader, waveIds },
            ctx
          )
        ).resolves.toEqual({
          ...Object.fromEntries(
            longListWaves.map((longWave, i) => [
              longWave.id,
              {
                unread_drops_count: longListUnread(i),
                first_unread_drop_serial_no: firstLongListUnreadSerial(i)
              }
            ])
          ),
          ...mainSummaries
        });
      }
    );

    it('reads both steps on the transaction connection, uncommitted rows included', async () => {
      await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const txCtx: RequestContext = { ...ctx, connection };
          await sqlExecutor.execute(
            `UPDATE ${WAVE_READER_METRICS_TABLE}
             SET latest_read_timestamp = 1000
             WHERE wave_id = :waveId AND reader_id = :reader`,
            { waveId: caughtUpWave.id, reader },
            { wrappedConnection: connection }
          );
          await sqlExecutor.execute(
            `INSERT INTO ${DROPS_TABLE}
               (serial_no, id, wave_id, author_id, created_at, parts_count, drop_type)
             VALUES (701, 'unread-summary-uncommitted', :waveId, :author, 3000, 1, 'CHAT')`,
            { waveId: mixedWave.id, author },
            { wrappedConnection: connection }
          );
          await expect(
            repo.findIdentityUnreadDropsSummaryByWaveId(
              { identityId: reader, waveIds: mainWaveIds },
              txCtx
            )
          ).resolves.toEqual({
            ...mainSummaries,
            [mixedWave.id]: {
              unread_drops_count: 3,
              first_unread_drop_serial_no: 501
            },
            [caughtUpWave.id]: {
              unread_drops_count: 1,
              first_unread_drop_serial_no: otherDrops[3].serial_no
            }
          });
        }
      );
    });
  }
);
