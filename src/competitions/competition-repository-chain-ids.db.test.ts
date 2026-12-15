import 'reflect-metadata';
import {
  CHAIN_DECISIONS_TABLE,
  COMPETITIONS_TABLE,
  WAVES_CHAIN_INDEX_STATE_TABLE
} from '@/constants';
import { describeWithSeed, Seed } from '@/tests/_setup/seed';
import { CHAIN_NETWORK_ID_ENV } from '@/waves-chain-index/waves-chain-mapping';
import { nativeCompetitionId } from '@/waves-chain-mirror/waves-chain-mirror.ids';
import { competitionRepository } from './competition.repository';

const cid = (n: string) => `0x${n.padStart(64, '0')}`;
const D_IMPORTED = cid('1d');
const D_NATIVE = cid('2d');
const COMP_IMPORTED = '5e1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5a01';
const COMP_NATIVE = nativeCompetitionId(D_NATIVE);

const decision = (
  decision_id: string,
  legacy_id: string | null,
  origin: string
) => ({
  decision_id,
  legacy_id,
  origin,
  wave_id: cid('aa'),
  status: 'published',
  kind: 'rank',
  next_result_time: 0,
  due: false,
  height: 1,
  generation: 0,
  data: {}
});

const competition = (id: string, chain_id: string | null) => ({
  id,
  wave_id: '5e1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5aaa',
  chain_id,
  type: 'RANK',
  lifecycle: 'PUBLISHED',
  title: 'A competition',
  participation_config: {},
  voting_config: {},
  decision_config: {},
  winner_config: {},
  outcome_config: [],
  created_at: 1,
  updated_at: 1
});

const seeds: Seed[] = [
  {
    table: CHAIN_DECISIONS_TABLE,
    rows: [
      decision(D_IMPORTED, COMP_IMPORTED, 'legacy'),
      decision(D_NATIVE, null, 'native')
    ]
  },
  {
    table: COMPETITIONS_TABLE,
    rows: [competition(COMP_IMPORTED, null), competition(COMP_NATIVE, D_NATIVE)]
  }
];

// Not read in full yet: the rows read so far count all the same.
const indexState = {
  table: WAVES_CHAIN_INDEX_STATE_TABLE,
  rows: [
    { name: 'waves', last_full_at: null, network: cid('beef'), updated_at: 1 }
  ]
};

describeWithSeed(
  'CompetitionRepository chain ids, the chain index of any network',
  [indexState, ...seeds],
  () => {
    it('finds a competition by its chain id: imported, native, unknown', async () => {
      const unknown = cid('3d');
      expect(
        await competitionRepository.findCompetitionIdOfChainId(
          D_IMPORTED.toUpperCase().replace('0X', '0x'),
          {}
        )
      ).toBe(COMP_IMPORTED);
      expect(
        await competitionRepository.findCompetitionIdOfChainId(D_NATIVE, {})
      ).toBe(COMP_NATIVE);
      expect(
        await competitionRepository.findCompetitionIdOfChainId(unknown, {})
      ).toBe(nativeCompetitionId(unknown));
    });

    it("finds a competition's chain id: imported, native", async () => {
      expect(
        await competitionRepository.findImportedChainDecisionId(
          COMP_IMPORTED,
          {}
        )
      ).toBe(D_IMPORTED);
      expect(
        await competitionRepository.findImportedChainDecisionId(COMP_NATIVE, {})
      ).toBe(D_NATIVE);
      expect(
        await competitionRepository.findImportedChainDecisionId(
          '5e1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5aff',
          {}
        )
      ).toBeNull();
    });
  }
);

describeWithSeed(
  'CompetitionRepository chain ids, the chain index of another network',
  [indexState, ...seeds],
  () => {
    beforeAll(() => {
      process.env[CHAIN_NETWORK_ID_ENV] = cid('dead');
    });
    afterAll(() => {
      delete process.env[CHAIN_NETWORK_ID_ENV];
    });

    it('finds a native competition, and no imported one', async () => {
      expect(
        await competitionRepository.findCompetitionIdOfChainId(D_NATIVE, {})
      ).toBe(COMP_NATIVE);
      // An id that names no competition, so a request by it finds none.
      expect(
        await competitionRepository.findCompetitionIdOfChainId(D_IMPORTED, {})
      ).toBe(nativeCompetitionId(D_IMPORTED));
      expect(
        await competitionRepository.findImportedChainDecisionId(
          COMP_IMPORTED,
          {}
        )
      ).toBeNull();
      expect(
        await competitionRepository.findImportedChainDecisionId(COMP_NATIVE, {})
      ).toBe(D_NATIVE);
    });
  }
);
