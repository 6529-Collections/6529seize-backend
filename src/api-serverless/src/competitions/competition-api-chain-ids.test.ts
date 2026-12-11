import { identityFetcher } from '@/api/identities/identity.fetcher';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { ChainIdOutputContext } from '@/chain-ids/chain-id-output';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import {
  CompetitionEntry,
  CompetitionLeaderboardEntry
} from '@/competitions/competition.types';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { memeCardDropMappingsDb } from '@/minting-claims/meme-card-drop-mappings.db';
import {
  toApiEntry,
  toApiEntryPage,
  toApiLeaderboardPage
} from './competition-api.mapper';

const CHAIN_ID_A = `0x${'a'.repeat(64)}`;
const CHAIN_ID_B = `0x${'b'.repeat(64)}`;

const submitter = { id: 'artist', handle: 'Artist' } as ApiProfileMin;

function entry(id: string): CompetitionEntry {
  return {
    id,
    wave_id: 'wave',
    competition_id: 'competition',
    drop_id: `drop-${id}`,
    submitter_id: submitter.id,
    status: CompetitionEntryStatus.ACTIVE,
    config_version: 1,
    submitted_at: 10,
    rank: null,
    won_at: null,
    decision_id: null
  };
}

function leaderboardEntry(id: string): CompetitionLeaderboardEntry {
  return {
    competition_id: 'competition',
    entry_id: id,
    drop_id: `drop-${id}`,
    rating: 1,
    real_time_rating: 1,
    rank: 1,
    submitted_at: 10
  };
}

function page<T>(data: T[]) {
  return { data, has_more: false, next_cursor: null };
}

let toChainIds: jest.SpyInstance;
let hiddenDropIds: jest.SpyInstance;

beforeEach(() => {
  jest
    .spyOn(identityFetcher, 'getOverviewsByIds')
    .mockResolvedValue({ artist: submitter });
  jest
    .spyOn(memeCardDropMappingsDb, 'findMemeCardIdsByEntryIds')
    .mockResolvedValue({});
  hiddenDropIds = jest
    .spyOn(competitionAnonymityService, 'hiddenDropIds')
    .mockResolvedValue(new Set());
  toChainIds = jest.spyOn(chainIdResolver, 'toChainIds').mockResolvedValue(
    new Map([
      ['drop-a', CHAIN_ID_A],
      ['drop-b', CHAIN_ID_B]
    ])
  );
});

afterEach(() => jest.restoreAllMocks());

describe('competition entry chain ids', () => {
  it('gives a single entry its chain id by its drop', async () => {
    const result = await toApiEntry(entry('a'), {});

    expect(result.chain_id).toBe(CHAIN_ID_A);
    expect(toChainIds).toHaveBeenCalledWith('entry', ['drop-a'], {});
  });

  it('gives a page of entries their chain ids from one lookup', async () => {
    const result = await toApiEntryPage(
      page([entry('a'), entry('b'), entry('c')]),
      {}
    );

    expect(result.data.map((it) => it.chain_id)).toEqual([
      CHAIN_ID_A,
      CHAIN_ID_B,
      null
    ]);
    expect(toChainIds).toHaveBeenCalledTimes(1);
    expect(toChainIds).toHaveBeenCalledWith(
      'entry',
      ['drop-a', 'drop-b', 'drop-c'],
      {}
    );
  });

  it('hides the chain id of an entry whose author is hidden', async () => {
    hiddenDropIds.mockResolvedValue(new Set(['drop-a']));

    const result = await toApiEntryPage(page([entry('a'), entry('b')]), {});

    expect(result.data.map((it) => it.chain_id)).toEqual([null, CHAIN_ID_B]);
  });
});

describe('competition leaderboard chain ids', () => {
  it('gives each leaderboard entry its chain id from one lookup', async () => {
    const result = await toApiLeaderboardPage(
      page([leaderboardEntry('a'), leaderboardEntry('c')]),
      {}
    );

    expect(result.data.map((it) => it.chain_id)).toEqual([CHAIN_ID_A, null]);
    expect(toChainIds).toHaveBeenCalledTimes(1);
    expect(hiddenDropIds).toHaveBeenCalledWith(['drop-a'], {});
  });

  it('hides the chain id of an entry whose author is hidden', async () => {
    hiddenDropIds.mockResolvedValue(new Set(['drop-b']));

    const result = await toApiLeaderboardPage(
      page([leaderboardEntry('a'), leaderboardEntry('b')]),
      {}
    );

    expect(result.data.map((it) => it.chain_id)).toEqual([CHAIN_ID_A, null]);
  });

  it('checks no anonymity when no entry is on the chain', async () => {
    toChainIds.mockResolvedValue(new Map());

    const result = await toApiLeaderboardPage(
      page([leaderboardEntry('c')]),
      {}
    );

    expect(result.data[0].chain_id).toBeNull();
    expect(hiddenDropIds).not.toHaveBeenCalled();
  });

  it('makes no lookup for an empty page', async () => {
    const result = await toApiLeaderboardPage(page([]), {});

    expect(result.data).toEqual([]);
    expect(toChainIds).not.toHaveBeenCalled();
  });
});

describe('when the entry chain id lookup fails', () => {
  beforeEach(() => {
    toChainIds.mockRejectedValue(new Error('lookup failed'));
  });

  it('answers chain_id null on an entry and a leaderboard row', async () => {
    const single = await toApiEntry(entry('a'), {});
    const leaderboard = await toApiLeaderboardPage(
      page([leaderboardEntry('a')]),
      {}
    );

    expect(single.chain_id).toBeNull();
    expect(leaderboard.data[0].chain_id).toBeNull();
  });

  it('fails the read under a strict context', async () => {
    const strict: ChainIdOutputContext = { strictChainIdOutputs: true };

    await expect(toApiEntry(entry('a'), strict)).rejects.toThrow(
      'lookup failed'
    );
  });
});
