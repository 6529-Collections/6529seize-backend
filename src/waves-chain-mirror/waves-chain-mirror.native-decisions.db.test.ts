// A decision made on the chain, from the chain index's rows to 6529.io's
// competition tables, read back through the v3 competition routes, by its
// chain id and as its wave's competition.
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  needsAuthenticatedUser: () => jest.fn(),
  maybeAuthenticatedUser: () => jest.fn()
}));

import 'reflect-metadata';
import { getAuthenticationContext } from '@/api/auth/auth';
import { chainIdInputs } from '@/api/chain-ids/chain-id-inputs.middleware';
import {
  handleGetDefaultWaveCompetitionV3,
  handleGetWaveCompetitionV3,
  handleGetWaveHubV3,
  handleListCompetitionEntriesV3,
  handleListCompetitionEntryVotesV3,
  handleListCompetitionLeaderboardV3,
  handleListWaveCompetitionsV3
} from '@/api/competitions/competitions-v3.handlers';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { AuthenticationContext } from '@/auth-context';
import { rawCidHexOf } from '@/chain-gateway/chain-gateway.client';
import { competitionRepository } from '@/competitions/competition.repository';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import {
  ADDRESS_CONSOLIDATION_KEY,
  COMPETITION_CONFIG_VERSIONS_TABLE,
  COMPETITION_LIFECYCLE_EVENTS_TABLE,
  COMPETITION_OUTBOX_TABLE,
  COMPETITION_OUTCOMES_TABLE,
  COMPETITIONS_TABLE,
  IDENTITIES_TABLE,
  PROFILES_TABLE,
  WAVES_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import {
  clearMirrorTables,
  ensurePrincipalMap,
  mapPrincipals,
  seedChainDecision
} from '@/tests/fixtures/waves-chain-mirror.db.fixture';
import { entryManifestDoc } from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  aChainGroupRow,
  aChainWaveRow,
  aDecisionConfig,
  aDecisionDoc,
  aWaveDoc,
  chainWord,
  FIRST_RESULT
} from '@/tests/fixtures/waves-chain-mirror.objects.fixture';
import { ChainObject } from '@/waves-chain-index/waves-chain-index.api';
import {
  EMPTY_INDEX_STATE,
  WavesChainIndexDb
} from '@/waves-chain-index/waves-chain-index.db';
import {
  ChainEvent,
  UNKNOWN_SCAN
} from '@/waves-chain-index/waves-chain-index.events';
import {
  decisionRow,
  groupRow,
  waveRow
} from '@/waves-chain-index/waves-chain-index.rows';
import { WavesChainMirrorDb } from './waves-chain-mirror.db';
import {
  DOC_CLASS,
  docCommitment,
  StoredDocuments
} from './waves-chain-mirror.docs';
import {
  nativeCompetitionId,
  nativeEntryRowId
} from './waves-chain-mirror.ids';
import { WavesChainObjectsMirror } from './waves-chain-mirror.objects';
import { WavesChainObjectsDb } from './waves-chain-mirror.objects.db';
import { defaultObjectEffects } from './waves-chain-mirror.objects.effects';
import { WavesChainMirror } from './waves-chain-mirror.service';

const NOW = 1_765_000_000_000;
const CREATED_AT = 1_764_500_000_000;
const P1 = chainWord('11');
const CREATOR = 'profile-1';
const V1 = chainWord('22');
const VOTER = 'profile-2';
const APPROVAL = chainWord('d3');
const ENTRY = chainWord('e1');
const G = chainWord('0a');
const W = chainWord('0b');
const D = chainWord('d1');
const ZERO = chainWord('00');
const IMPORTED = chainWord('d2');
const IMPORTED_ID = '6f1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5a6b';
const IMPORTED_WAVE = '0b1c2d3e-0000-4000-8000-0000000000aa';
const NONCE = `0x${'5a'.repeat(16)}`;

const bytesOf = (doc: unknown) => Buffer.from(`${JSON.stringify(doc)}\n`);

const event = (
  height: number,
  kind: 'WAVE_CREATED' | 'GROUP_CREATED',
  fields: Partial<ChainEvent>
): ChainEvent => ({
  height,
  seq: 0,
  blockTime: CREATED_AT + height,
  kind,
  origin: 'OPERATION',
  waveId: null,
  waveLegacyId: null,
  decisionId: null,
  decisionLegacyId: null,
  entryId: null,
  entryLegacyId: null,
  pollId: null,
  pollLegacyId: null,
  groupId: null,
  groupLegacyId: null,
  actor: P1,
  data: {},
  ...fields
});

describe('a decision made on the chain, in the database', () => {
  beforeEach(async () => {
    await clearMirrorTables(sqlExecutor);
    await sqlExecutor.execute(`delete from ${PROFILES_TABLE}`);
  });

  const db = new WavesChainMirrorDb(() => sqlExecutor);
  const index = new WavesChainIndexDb(() => sqlExecutor);
  const objects = new WavesChainObjectsMirror(
    new WavesChainObjectsDb(() => sqlExecutor),
    (ids) => db.profilesOfPrincipals(ids),
    // No chain gateway here: a decision's creation time is its block's.
    { ...defaultObjectEffects, decisionCreatedAt: async () => null },
    { check: jest.fn().mockResolvedValue({ kind: 'allowed' }) },
    () => NOW
  );
  const stamp = { height: 20, generation: 1 };
  const objectsMirror = {
    run: (input: Parameters<WavesChainObjectsMirror['run']>[0]) =>
      objects.run(input)
  };

  /** A profile with its identity and wallet, as 6529.io keeps one. */
  async function aProfile(id: string, handle: string, wallet: string) {
    await sqlExecutor.execute(
      `insert into ${IDENTITIES_TABLE}
         (profile_id, consolidation_key, primary_address, handle,
          normalised_handle, tdh, rep, cic, level_raw)
       values (:id, :w, :w, :handle, :handle, 0, 0, 0, 0)`,
      { id, w: wallet, handle }
    );
    await sqlExecutor.execute(
      `insert into ${ADDRESS_CONSOLIDATION_KEY} (address, consolidation_key)
       values (:w, :w)`,
      { w: wallet }
    );
    await sqlExecutor.execute(
      `insert into ${PROFILES_TABLE}
         (external_id, handle, normalised_handle, primary_wallet, created_at,
          created_by_wallet, classification)
       values (:id, :handle, :handle, :w, now(), :w, 'PSEUDONYM')`,
      { id, w: wallet, handle }
    );
  }

  /** A group of P1 and a public wave P1 made on the chain, in the index. */
  async function aChainMadeWave() {
    const group = aChainGroupRow(
      G,
      { includes: [{ kind: 'principal', value: P1 }] },
      { controller: P1 }
    );
    await index.upsert(
      'groups',
      [groupRow({ ...(group.data as ChainObject), legacyId: null })],
      stamp
    );
    const waveDoc = bytesOf(aWaveDoc());
    await db.saveDocument(rawCidHexOf(waveDoc), DOC_CLASS.WAVE, waveDoc);
    const wave = aChainWaveRow(W, { metadataCid: rawCidHexOf(waveDoc) });
    await index.upsert(
      'waves',
      [
        waveRow({
          ...(wave.data as ChainObject),
          legacyId: null,
          origin: 'native',
          status: 'open',
          readGroup: { groupId: ZERO },
          postGroup: { groupId: ZERO },
          adminGroup: { groupId: ZERO }
        })
      ],
      stamp
    );
    await index.writeEvents(
      [
        event(18, 'GROUP_CREATED', { groupId: G }),
        event(19, 'WAVE_CREATED', { waveId: W })
      ],
      21,
      UNKNOWN_SCAN
    );
  }

  /** The index's state once it has read the chain to height 30. */
  async function indexReady() {
    await index.saveState(
      {
        ...EMPTY_INDEX_STATE,
        generation: 1,
        lastFullAt: 1,
        feedNext: 31,
        network: 'net-1'
      },
      1
    );
  }

  it('gets a competitions row as 6529.io creates one, published as on the chain, read by its chain id', async () => {
    await ensurePrincipalMap(sqlExecutor);
    await mapPrincipals(sqlExecutor, { [P1]: CREATOR });
    await aProfile(CREATOR, 'creatorone', `0x${'1f'.repeat(20)}`);

    // A group and a public wave made on the chain.
    await aChainMadeWave();

    // The decision: its document and the outcome template it commits to.
    const template = bytesOf({
      v: 1,
      kind: 'outcomes',
      decision: null,
      outcomes: [
        {
          type: 'MANUAL',
          description: 'A prize',
          distribution: [{ amount: null, description: 'First place' }]
        }
      ],
      nonce: NONCE
    });
    const templateCid = rawCidHexOf(template);
    await db.saveDocument(templateCid, DOC_CLASS.OUTCOME_TEMPLATE, template);
    const doc = bytesOf(aDecisionDoc({ outcome_template_cid: templateCid }));
    await db.saveDocument(rawCidHexOf(doc), DOC_CLASS.DECISION, doc);
    const decision = (status: string, legacyId: string | null, id = D) =>
      decisionRow({
        decisionId: id,
        legacyId,
        waveId: W,
        configVersion: 1,
        status,
        kind: 'rank',
        origin: legacyId ? 'legacy' : 'native',
        counted: true,
        nextResultTime: FIRST_RESULT,
        metadataCid: rawCidHexOf(doc),
        submitGroup: { groupId: G, version: 1 },
        voteGroup: { groupId: ZERO, version: 0 },
        config: aDecisionConfig({
          outcomeTemplateHash: docCommitment(
            DOC_CLASS.OUTCOME_TEMPLATE,
            `${NONCE}${'00'.repeat(16)}`,
            template
          )
        })
      });
    await index.upsert(
      'decisions',
      [
        decision('published', null),
        decision('published', IMPORTED_ID, IMPORTED)
      ],
      { height: 30, generation: 1 }
    );

    await indexReady();
    const report = await new WavesChainMirror(
      db,
      index,
      () => ({
        write: true,
        frozen: true,
        keepMainStage: false,
        mainStageWaveId: null
      }),
      () => NOW,
      undefined,
      undefined,
      undefined,
      undefined,
      objectsMirror
    ).run({ budgetMs: 60_000 });
    expect(report.objects?.decisions).toMatchObject({ mirrored: 1, failed: 0 });

    const id = nativeCompetitionId(D);
    // Created as a draft, then published by the decisions pass.
    expect(
      await sqlExecutor.execute(
        `select id, wave_id, legacy_wave_id, chain_id, execution_mode,
                lifecycle, type, title, config_version,
                json_unquote(json_extract(decision_config, '$.next_decision_time'))
                  as next,
                json_unquote(json_extract(participation_config, '$.group_id'))
                  as submit_group,
                published_at
           from ${COMPETITIONS_TABLE}`
      )
    ).toEqual([
      {
        id,
        wave_id: W,
        legacy_wave_id: null,
        chain_id: D,
        execution_mode: 'DISABLED',
        lifecycle: 'PUBLISHED',
        type: 'RANK',
        title: 'Made on the chain',
        config_version: 1,
        next: String(FIRST_RESULT),
        submit_group: G,
        published_at: NOW
      }
    ]);
    expect(
      await sqlExecutor.execute(
        `select version from ${COMPETITION_CONFIG_VERSIONS_TABLE}
          where competition_id = :id`,
        { id }
      )
    ).toEqual([{ version: 1 }]);
    expect(
      await sqlExecutor.execute(
        `select position, type, description from ${COMPETITION_OUTCOMES_TABLE}
          where competition_id = :id`,
        { id }
      )
    ).toEqual([{ position: 1, type: 'MANUAL', description: 'A prize' }]);
    expect(
      (
        await sqlExecutor.execute<{ lifecycle: string }>(
          `select lifecycle from ${COMPETITION_LIFECYCLE_EVENTS_TABLE}
            where competition_id = :id order by created_at, lifecycle`,
          { id }
        )
      ).map((row) => row.lifecycle)
    ).toEqual(expect.arrayContaining(['DRAFT', 'PUBLISHED']));
    expect(
      (
        await sqlExecutor.execute<{ event: unknown }>(
          `select event from ${COMPETITION_OUTBOX_TABLE}
            where competition_id = :id`,
          { id }
        )
      ).map(
        (row) =>
          (typeof row.event === 'string' ? JSON.parse(row.event) : row.event)
            .event_type
      )
    ).toContain('COMPETITION_CREATED');

    // Its chain id resolves to its row; an imported decision's to its own.
    expect(await competitionRepository.findCompetitionIdOfChainId(D, {})).toBe(
      id
    );
    expect(
      await competitionRepository.findCompetitionIdOfChainId(IMPORTED, {})
    ).toBe(IMPORTED_ID);
    expect(
      await competitionRepository.findImportedChainDecisionId(IMPORTED_ID, {})
    ).toBe(IMPORTED);

    // Read through the v3 route by its chain id, signed out.
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.notAuthenticated());
    const req = {
      url: `/v3/waves/${W}/competitions/${D}`
    } as { url: string };
    await chainIdInputs()(req as any, {} as any, jest.fn());
    expect(req.url).toBe(`/v3/waves/${W}/competitions/${id}`);
    const competition = await handleGetWaveCompetitionV3({
      params: { wave_id: W, competition_id: id },
      query: {}
    } as any);
    expect(competition).toMatchObject({
      id,
      chain_id: D,
      wave_id: W,
      lifecycle: 'PUBLISHED',
      title: 'Made on the chain',
      permissions: { view: true, submit: false, vote: false }
    });
    // Signed in as a member of its submit group (open periods, no vote
    // group): offered both, as an imported decision would offer them.
    // (At the mirror's time, before its first result.)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId(CREATOR));
    expect(
      (
        await handleGetWaveCompetitionV3({
          params: { wave_id: W, competition_id: id },
          query: {}
        } as any)
      ).permissions
    ).toMatchObject({ view: true, submit: true, vote: true });
    clock.mockRestore();
    // The runtime still never runs it.
    expect(
      await sqlExecutor.execute(
        `select execution_mode from ${COMPETITIONS_TABLE} where id = :id`,
        { id }
      )
    ).toEqual([{ execution_mode: 'DISABLED' }]);

    // An imported wave's chain id, from the index's row.
    const importedWave = aChainWaveRow(chainWord('0c'), {
      legacyId: IMPORTED_WAVE,
      origin: 'legacy'
    });
    await index.upsert(
      'waves',
      [
        waveRow({
          ...(importedWave.data as ChainObject),
          legacyId: IMPORTED_WAVE,
          origin: 'legacy',
          status: 'open',
          readGroup: { groupId: ZERO },
          postGroup: { groupId: ZERO },
          adminGroup: { groupId: ZERO }
        })
      ],
      stamp
    );
    expect(
      await wavesApiDb.findChainIdsOfImportedWaves([IMPORTED_WAVE, W], {})
    ).toEqual({ [IMPORTED_WAVE]: chainWord('0c') });
  });

  it('an approve decision in a wave made on the chain: 6529.io shows the chat wave with it as its competition, and reads its entry, vote and board', async () => {
    await ensurePrincipalMap(sqlExecutor);
    await mapPrincipals(sqlExecutor, { [P1]: CREATOR, [V1]: VOTER });
    await aProfile(CREATOR, 'creatorone', `0x${'1f'.repeat(20)}`);
    await aProfile(VOTER, 'votertwo', `0x${'2f'.repeat(20)}`);
    await aChainMadeWave();

    // An approve decision with no outcomes, open to everyone, and an
    // entry P1 made in it with one vote, under its threshold.
    const doc = bytesOf(
      aDecisionDoc(
        { type: 'APPROVE' },
        {
          type: 'APPROVE',
          winning_threshold: 100,
          winning_threshold_min_duration_ms: 0,
          max_winners: 3,
          time_lock_ms: null,
          decisions_strategy: null
        }
      )
    );
    await db.saveDocument(rawCidHexOf(doc), DOC_CLASS.DECISION, doc);
    const manifest = entryManifestDoc({
      nonce: `0x${'6c'.repeat(16)}`,
      decision: APPROVAL,
      wave: W,
      author: P1,
      createdAt: CREATED_AT + 50,
      fields: {
        wave_id: W,
        drop_type: 'PARTICIPATORY',
        title: 'An entry',
        parts: [
          {
            content: 'The work',
            media: [
              { url: 'https://media.example/w.png', mime_type: 'image/png' }
            ]
          }
        ],
        metadata: [],
        referenced_nfts: [],
        mentioned_users: [],
        mentioned_waves: []
      }
    });
    await db.saveDocument(
      manifest.contentCid,
      DOC_CLASS.ENTRY_MANIFEST,
      manifest.bytes
    );
    await seedChainDecision(
      index,
      {
        decision: {
          decisionId: APPROVAL,
          legacyId: null,
          waveId: W,
          configVersion: 1,
          status: 'published',
          kind: 'approve',
          origin: 'native',
          counted: true,
          nextResultTime: null,
          metadataCid: rawCidHexOf(doc),
          submitGroup: { groupId: ZERO, version: 0 },
          voteGroup: { groupId: ZERO, version: 0 },
          config: aDecisionConfig({
            kind: 2,
            threshold: '100',
            holdMs: '0',
            maxWinners: 3,
            timeLock: '0',
            firstResult: '0',
            gaps: []
          })
        },
        entries: [
          {
            entryId: ENTRY,
            legacyId: null,
            decisionId: APPROVAL,
            author: P1,
            status: 'active',
            total: '12',
            origin: 'native',
            manifestHash: manifest.manifestHash,
            contentCid: manifest.contentCid,
            createdMs: CREATED_AT + 50
          }
        ],
        votes: [
          {
            decisionId: APPROVAL,
            entryId: ENTRY,
            voter: V1,
            value: '12',
            updatedHeight: 20
          }
        ],
        leaderboard: {
          decisionId: APPROVAL,
          by: 'total',
          rows: [{ rank: 1, entryId: ENTRY, score: '12', total: '12' }]
        }
      },
      30
    );
    await indexReady();
    const gate = { check: jest.fn().mockResolvedValue({ kind: 'allowed' }) };
    const report = await new WavesChainMirror(
      db,
      index,
      () => ({
        write: true,
        frozen: true,
        keepMainStage: false,
        mainStageWaveId: null
      }),
      () => NOW,
      (keep) =>
        new StoredDocuments(
          db,
          { getDocument: jest.fn().mockResolvedValue(null) },
          keep
        ),
      gate,
      undefined,
      async (height) => CREATED_AT + height,
      objectsMirror
    ).run({ budgetMs: 60_000 });
    expect(report.objects?.waves).toMatchObject({ mirrored: 1, failed: 0 });
    expect(report.objects?.decisions).toMatchObject({ mirrored: 1, failed: 0 });
    expect(report.decisions).toMatchObject({ mirrored: 1, failed: 0 });

    // The wave's competition: the decision, of its kind, published.
    const id = nativeCompetitionId(APPROVAL);
    expect(
      await sqlExecutor.execute(
        `select id, wave_id, legacy_wave_id, chain_id, type, lifecycle
           from ${COMPETITIONS_TABLE}`
      )
    ).toEqual([
      {
        id,
        wave_id: W,
        legacy_wave_id: null,
        chain_id: APPROVAL,
        type: 'APPROVE',
        lifecycle: 'PUBLISHED'
      }
    ]);
    // The legacy read of the wave says CHAT, as for any wave with no
    // legacy-primary competition; it does not show the mirror's choice of
    // type (the objects unit test pins that). The query behind the
    // overview's has_competition finds the competition by the wave's id.
    expect(
      await sqlExecutor.execute(
        `select type from ${legacyGetView(WAVES_TABLE)} where id = :id`,
        { id: W }
      )
    ).toEqual([{ type: 'CHAT' }]);
    expect(await wavesApiDb.findWaveIdsWithCompetitions([W], {})).toEqual(
      new Set([W])
    );

    // Signed out: the default competition and the list are the decision.
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.notAuthenticated());
    expect(
      await handleGetDefaultWaveCompetitionV3({
        params: { wave_id: W },
        query: {}
      } as any)
    ).toMatchObject({ competition_id: id });
    expect(
      (
        await handleListWaveCompetitionsV3({
          params: { wave_id: W },
          query: {}
        } as any)
      ).data.map((c) => [c.id, c.chain_id, c.type, c.lifecycle])
    ).toEqual([[id, APPROVAL, 'APPROVE', 'PUBLISHED']]);

    // Its entry, its vote and the board, through the v3 routes.
    const entryRowId = nativeEntryRowId(id, ENTRY);
    expect(
      (
        await handleListCompetitionEntriesV3({
          params: { wave_id: W, competition_id: id },
          query: {}
        } as any)
      ).data
    ).toEqual([
      expect.objectContaining({
        id: entryRowId,
        wave_id: W,
        competition_id: id,
        drop_id: ENTRY,
        status: 'ACTIVE',
        submitter: expect.objectContaining({ id: CREATOR })
      })
    ]);
    expect(
      (
        await handleListCompetitionEntryVotesV3({
          params: { wave_id: W, competition_id: id, entry_id: entryRowId },
          query: {}
        } as any)
      ).data
    ).toEqual([
      expect.objectContaining({
        entry_id: entryRowId,
        voter_profile_id: VOTER,
        value: 12
      })
    ]);
    expect(
      (
        await handleListCompetitionLeaderboardV3({
          params: { wave_id: W, competition_id: id },
          query: {}
        } as any)
      ).data
    ).toEqual([
      expect.objectContaining({
        entry_id: entryRowId,
        drop_id: ENTRY,
        rating: 12,
        rank: 1
      })
    ]);

    // Signed in, the voter, neither its creator nor in its admin group,
    // may not administer the wave or create a competition in it.
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId(VOTER));
    expect(
      (await handleGetWaveHubV3({ params: { wave_id: W }, query: {} } as any))
        .permissions
    ).toMatchObject({ administer: false, create_competition: false });

    // Its creator may (the hub gives administer the same value).
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId(CREATOR));
    expect(
      await handleGetWaveHubV3({ params: { wave_id: W }, query: {} } as any)
    ).toMatchObject({ id: W, permissions: { create_competition: true } });
  });
});
