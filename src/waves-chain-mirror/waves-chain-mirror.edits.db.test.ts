import 'reflect-metadata';
import { competitionRepository } from '@/competitions/competition.repository';
import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTES_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE,
  VOTING_CREDIT_RELEASES_TABLE
} from '@/constants';
import { VotingCreditReturnsDb } from '@/notifications/voting-credit-returns.db';
import { sqlExecutor } from '@/sql-executor';
import {
  clearMirrorTables,
  dumpTables,
  ensurePrincipalMap,
  mapPrincipals,
  seedChainDecision,
  seedImportedCompetition
} from '@/tests/fixtures/waves-chain-mirror.db.fixture';
import {
  chainId,
  entryManifestDoc
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  EMPTY_INDEX_STATE,
  WavesChainIndexDb
} from '@/waves-chain-index/waves-chain-index.db';
import { WavesChainMirrorDb } from './waves-chain-mirror.db';
import { StoredDocuments } from './waves-chain-mirror.docs';
import { nativeEntryRowId } from './waves-chain-mirror.ids';
import { WavesChainMirror } from './waves-chain-mirror.service';

const D = chainId('d1');
const E1 = chainId('e1');
/** The version E1's edit made. */
const E2 = chainId('e2');
const IMPORTED = chainId('e7');
const AUTHOR = chainId('a9');
const V1 = chainId('b1');
const V2 = chainId('b2');
const WAVE = '00000000-0000-4000-8000-0000000000a0';
const DROP1 = '00000000-0000-4000-8000-0000000000c1';
const NOW = 1_765_000_000_000;
const CREATED = 1_764_500_000_000;
/**
 * E1's last change: the edit's time here, the log having no event at the
 * edit's block (an index read afresh past it).
 */
const LAST_CHANGE = CREATED + 200_000;

describe('WavesChainMirror: a submission edit made on the chain, in the database', () => {
  beforeEach(async () => {
    await clearMirrorTables(sqlExecutor);
    await sqlExecutor.execute(
      `delete from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}`
    );
    await sqlExecutor.execute(`delete from ${VOTING_CREDIT_RELEASES_TABLE}`);
  });

  const db = new WavesChainMirrorDb(() => sqlExecutor);
  const index = new WavesChainIndexDb(() => sqlExecutor);
  const credits = new VotingCreditReturnsDb(() => sqlExecutor);
  const gateway = { getDocument: jest.fn().mockResolvedValue(null) };
  const gate = { check: jest.fn().mockResolvedValue({ kind: 'allowed' }) };
  const mirror = (now: number) =>
    new WavesChainMirror(
      db,
      index,
      () => ({
        write: true,
        frozen: true,
        keepMainStage: false,
        mainStageWaveId: null
      }),
      () => now,
      (keep) => new StoredDocuments(db, gateway, keep),
      gate,
      undefined,
      // The gateway's time of a block the log has no event at.
      async (height) => 1_760_000_000_000 + height
    );
  const manifest = (nonce: string, title: string, work: string) =>
    entryManifestDoc({
      nonce,
      decision: D,
      wave: chainId('a0'),
      author: AUTHOR,
      createdAt: CREATED - 5,
      fields: {
        wave_id: WAVE,
        drop_type: 'PARTICIPATORY',
        title,
        parts: [{ content: work, media: [] }],
        metadata: [],
        referenced_nfts: [],
        mentioned_users: [],
        mentioned_waves: []
      }
    });
  const state = (feedNext: number) =>
    index.saveState(
      {
        ...EMPTY_INDEX_STATE,
        generation: 1,
        lastFullAt: 1,
        feedNext,
        network: 'net-1'
      },
      1
    );

  it("shows the new version in the first version's drop, resets the old votes, and tells each voter once", async () => {
    await ensurePrincipalMap(sqlExecutor);
    await mapPrincipals(sqlExecutor, {
      [AUTHOR]: 'author-profile',
      [V1]: 'p1',
      [V2]: 'p2'
    });
    const { competitionId } = await seedImportedCompetition(sqlExecutor, {
      waveId: WAVE,
      authorId: 'profile-old',
      dropIds: [DROP1]
    });
    const first = manifest(`0x${'5a'.repeat(16)}`, 'A new card', 'The work');
    const next = manifest(
      `0x${'6b'.repeat(16)}`,
      'A new card, edited',
      'The work, edited'
    );
    const docs = new Map([
      [first.contentCid, first],
      [next.contentCid, next]
    ]);
    gateway.getDocument.mockImplementation(async (cid: string) => {
      const doc = docs.get(cid);
      return doc ? Buffer.from(doc.bytes) : null;
    });
    const native = (
      entryId: string,
      doc: typeof first,
      more: Record<string, unknown> = {}
    ) => ({
      entryId,
      legacyId: null,
      decisionId: D,
      author: AUTHOR,
      status: 'active',
      total: '0',
      origin: 'native',
      manifestHash: doc.manifestHash,
      contentCid: doc.contentCid,
      createdMs: CREATED,
      ...more
    });
    const decision = {
      decisionId: D,
      legacyId: competitionId,
      waveId: chainId('a0'),
      status: 'published',
      kind: 'rank',
      origin: 'legacy',
      counted: true,
      configVersion: 2
    };
    const imported = {
      entryId: IMPORTED,
      legacyId: DROP1,
      decisionId: D,
      author: V1,
      status: 'active',
      total: '0',
      origin: 'legacy'
    };
    // The votes on E1 stay on it, after the edit too, until released.
    const votes = [
      { voter: V1, value: '100' },
      { voter: V2, value: '-3' },
      { voter: AUTHOR, value: '7' }
    ].map((v) => ({ decisionId: D, entryId: E1, updatedHeight: 20, ...v }));
    const rowId = nativeEntryRowId(competitionId, E1);

    await seedChainDecision(
      index,
      {
        decision,
        entries: [imported, native(E1, first, { total: '104' })],
        votes,
        leaderboard: {
          decisionId: D,
          by: 'time_weighted_score',
          scoredAt: NOW,
          rows: [
            { rank: 1, entryId: E1, score: '104', total: '104' },
            {
              rank: 2,
              entryId: IMPORTED,
              legacyId: DROP1,
              score: '0',
              total: '0'
            }
          ]
        }
      },
      20
    );
    await state(21);
    const shown = await mirror(NOW).run({ budgetMs: 60_000 });
    expect(shown.decisions).toMatchObject({ mirrored: 1, failed: 0 });
    expect(
      await sqlExecutor.execute(
        `select voter_profile_id, value from ${COMPETITION_VOTES_TABLE}
          where entry_id = :rowId order by voter_profile_id`,
        { rowId }
      )
    ).toEqual([
      { voter_profile_id: 'author-profile', value: 7 },
      { voter_profile_id: 'p1', value: 100 },
      { voter_profile_id: 'p2', value: -3 }
    ]);

    // The edit: E1 is EDITED, linked to E2, which the board ranks.
    const edited = {
      decision,
      entries: [
        imported,
        native(E1, first, {
          status: 'edited',
          total: '104',
          entryEditedTo: E2,
          editedHeight: 30,
          tLast: String(LAST_CHANGE)
        }),
        native(E2, next)
      ],
      votes,
      leaderboard: {
        decisionId: D,
        by: 'time_weighted_score',
        scoredAt: NOW + 60_000,
        rows: [
          { rank: 1, entryId: E2, score: '0', total: '0' },
          {
            rank: 2,
            entryId: IMPORTED,
            legacyId: DROP1,
            score: '0',
            total: '0'
          }
        ]
      }
    };
    await seedChainDecision(index, edited, 30);
    await state(31);
    const run = await mirror(NOW + 60_000).run({ budgetMs: 60_000 });
    expect(run.decisions).toMatchObject({ failed: 0 });

    // One drop: the first version's, with the new version's content.
    expect(
      await sqlExecutor.execute(
        `select id, title, created_at, updated_at from ${DROPS_TABLE}
          where id in (:ids)`,
        { ids: [E1, E2] }
      )
    ).toEqual([
      {
        id: E1,
        title: 'A new card, edited',
        created_at: CREATED,
        updated_at: LAST_CHANGE
      }
    ]);
    expect(
      await sqlExecutor.execute(
        `select drop_part_id, content from ${DROPS_PARTS_TABLE} where drop_id = :id`,
        { id: E1 }
      )
    ).toEqual([{ drop_part_id: 1, content: 'The work, edited' }]);
    expect(
      await sqlExecutor.execute(
        `select id, status from ${COMPETITION_ENTRIES_TABLE} where drop_id in (:ids)`,
        { ids: [E1, E2] }
      )
    ).toEqual([{ id: rowId, status: 'ACTIVE' }]);
    // The votes from before the edit count for nothing.
    expect(
      await sqlExecutor.execute(
        `select 1 from ${COMPETITION_VOTES_TABLE} where entry_id = :rowId`,
        { rowId }
      )
    ).toEqual([]);
    const leaderboard = await competitionRepository.listNativeLeaderboard(
      competitionId,
      { offset: 0, limit: 10, direction: 'DESC', sort: 'rating' },
      {}
    );
    expect(leaderboard.data.map((r) => r.drop_id)).toContain(E1);
    expect(leaderboard.data.map((r) => r.drop_id)).not.toContain(E2);

    // Each voter's notice, the author's left out, with the edit's time.
    const deliver = jest.fn().mockResolvedValue(undefined);
    expect(await credits.processBatch(deliver, NOW + 60_000)).toBe(true);
    expect(deliver.mock.calls[0][0]).toEqual([
      {
        recipientId: 'p1',
        data: expect.objectContaining({
          reason: 'AUTHOR_EDITED',
          entry_id: rowId,
          drop_id: E1,
          submission_title: 'A new card, edited',
          amount: 100,
          released_at: LAST_CHANGE
        })
      },
      {
        recipientId: 'p2',
        data: expect.objectContaining({ reason: 'AUTHOR_EDITED', amount: 3 })
      }
    ]);
    expect(await credits.processBatch(deliver, NOW + 60_000)).toBe(false);

    // The same chain read again: nothing written, no second notice.
    const tables = [
      DROPS_TABLE,
      DROPS_PARTS_TABLE,
      COMPETITION_ENTRIES_TABLE,
      COMPETITION_VOTES_TABLE,
      VOTING_CREDIT_RELEASES_TABLE,
      VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE
    ];
    const after = await dumpTables(sqlExecutor, tables);
    await seedChainDecision(index, edited, 40);
    await state(41);
    const again = await mirror(NOW + 120_000).run({ budgetMs: 60_000 });
    expect(again.decisions).toMatchObject({ failed: 0 });
    expect(again.changes).not.toHaveProperty('voting_credit_releases');
    expect(await dumpTables(sqlExecutor, tables)).toEqual(after);
    expect(await credits.processBatch(deliver, NOW + 120_000)).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
