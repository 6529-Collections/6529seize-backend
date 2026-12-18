import type { JsonRpcProvider } from 'ethers';
import * as ethereum from '@/ethereum-rpc/ethereum-rpc-provider';
import {
  NETWORK_MUSEUM_ENS,
  resolveNetworkMuseumAllocation
} from './memes-airdrop-policy';
import * as distributions from '@/api/distributions/api.distributions.service';
import { sqlExecutor } from '@/sql-executor';
import {
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { MEMES_CONTRACT } from '@/constants';
import { NETWORK_MUSEUM_ALLOCATION } from './museum.test-fixtures';
import { DropsDb } from '@/drops/drops.db';
import { fetchPublicUrlToBuffer } from '@/http/safe-fetch';
import {
  computeAnimationDetailsGlb,
  computeAnimationDetailsVideo,
  computeImageDetails
} from '@/minting-claims/media-inspector';
import { RequestContext } from '@/request.context';
import type { MintingClaimRowInput } from './minting-claim-from-drop.builder';
import { MemeCardDropMappingsDb } from './meme-card-drop-mappings.db';
import { MintingClaimsDb } from './minting-claims.db';
import { MintingClaimsService } from './minting-claims.service';
import * as claimBuilder from '@/minting-claims/minting-claim-from-drop.builder';
import type {
  MintingClaimAnimationDetailsVideo,
  MintingClaimImageDetails
} from '@/entities/IMintingClaim';

jest.mock('@/meme-collaborations/meme-collaborations.db', () => ({
  memeCollaborationsDb: { context: jest.fn().mockResolvedValue(null) }
}));

jest.mock('@/sql-executor', () => ({
  ...jest.requireActual('@/sql-executor'),
  sqlExecutor: { execute: jest.fn() }
}));

jest.mock('@/http/safe-fetch', () => ({
  fetchPublicUrlToBuffer: jest.fn()
}));
jest.mock('@/minting-claims/media-inspector', () => ({
  animationDetailsHtml: jest.fn(() => ({ format: 'HTML' })),
  computeAnimationDetailsGlb: jest.fn(),
  computeAnimationDetailsVideo: jest.fn(),
  computeImageDetails: jest.fn()
}));

type MappingInvoker = {
  saveMemeCardMappingIfMainStageWinner(
    dropId: string,
    memeCardId: number,
    ctx: RequestContext
  ): Promise<void>;
};

type SeasonInvoker = {
  resolveSeasonForClaimBuild(
    claimId: number,
    ctx: RequestContext
  ): Promise<number>;
};

type EnrichmentInvoker = {
  enrichRowWithComputedDetails(
    row: MintingClaimRowInput
  ): Promise<MintingClaimRowInput>;
};

function claimRowInput(
  overrides: Partial<MintingClaimRowInput> = {}
): MintingClaimRowInput {
  return {
    drop_id: 'drop-1',
    contract: '0x0000000000000000000000000000000000000001',
    claim_id: 1,
    image_location: null,
    animation_location: null,
    metadata_location: null,
    description: 'description',
    name: 'name',
    image_url: null,
    external_url: null,
    attributes: [],
    image_details: null,
    animation_url: null,
    animation_details: null,
    animation_kind: null,
    ...overrides
  };
}

describe('MintingClaimsService queue redelivery', () => {
  const connection = {} as NonNullable<RequestContext['connection']>;
  const findDropById = jest.fn();
  const existsByDropId = jest.fn();
  const transaction = jest.fn(async (work) => work(connection));
  let createClaim: jest.SpiedFunction<
    MintingClaimsService['createClaimForDrop']
  >;
  let service: MintingClaimsService;

  beforeEach(() => {
    jest.clearAllMocks();
    findDropById.mockResolvedValue({ id: 'drop-1' });
    existsByDropId.mockResolvedValue(false);
    service = new MintingClaimsService(
      { findDropById } as unknown as DropsDb,
      {
        existsByDropId,
        executeNativeQueriesInTransaction: transaction
      } as unknown as MintingClaimsDb,
      {} as MemeCardDropMappingsDb,
      () => null
    );
    createClaim = jest
      .spyOn(service, 'createClaimForDrop')
      .mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('skips rebuilding a claim already persisted for the drop', async () => {
    existsByDropId.mockResolvedValue(true);

    await service.createClaimForDropIfMissing('drop-1');

    expect(createClaim).not.toHaveBeenCalled();
    expect(existsByDropId).toHaveBeenCalledWith(
      expect.any(String),
      'drop-1',
      connection
    );
  });

  it('rejects a missing source drop before building a claim', async () => {
    findDropById.mockResolvedValue(null);

    await expect(service.createClaimForDropIfMissing('drop-1')).rejects.toThrow(
      'drop not found'
    );

    expect(existsByDropId).not.toHaveBeenCalled();
    expect(createClaim).not.toHaveBeenCalled();
  });

  it('propagates a failed transaction and rebuilds on redelivery if still missing', async () => {
    const failure = new Error('claim persistence unavailable');
    createClaim.mockRejectedValueOnce(failure);

    await expect(service.createClaimForDropIfMissing('drop-1')).rejects.toBe(
      failure
    );
    await expect(
      service.createClaimForDropIfMissing('drop-1')
    ).resolves.toBeUndefined();

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(createClaim.mock.calls).toEqual([
      ['drop-1', { connection }],
      ['drop-1', { connection }]
    ]);
  });
});

describe('MintingClaimsService Main Stage mapping', () => {
  it('resolves the Main Stage wave after runtime configuration loads', async () => {
    let mainStageWaveId: string | null = null;
    const mappingsDb = {
      isMainStageWinnerDrop: jest.fn().mockResolvedValue(true),
      setMemeCardIdForDrop: jest.fn().mockResolvedValue(undefined)
    } as unknown as MemeCardDropMappingsDb;
    const service = new MintingClaimsService(
      {} as DropsDb,
      {} as MintingClaimsDb,
      mappingsDb,
      () => mainStageWaveId
    ) as unknown as MappingInvoker;
    const ctx = { connection: {} } as RequestContext;

    await service.saveMemeCardMappingIfMainStageWinner('drop-1', 521, ctx);
    expect(mappingsDb.isMainStageWinnerDrop).toHaveBeenCalledWith(
      'drop-1',
      null,
      ctx
    );

    mainStageWaveId = 'main-stage-wave';
    await service.saveMemeCardMappingIfMainStageWinner('drop-1', 521, ctx);

    expect(mappingsDb.isMainStageWinnerDrop).toHaveBeenCalledWith(
      'drop-1',
      'main-stage-wave',
      ctx
    );
    expect(mappingsDb.setMemeCardIdForDrop).toHaveBeenCalledWith(
      'drop-1',
      521,
      'main-stage-wave',
      ctx
    );
  });
});

describe('MintingClaimsService claim season resolution', () => {
  const fetchPublicUrlToBufferMock =
    fetchPublicUrlToBuffer as jest.MockedFunction<
      typeof fetchPublicUrlToBuffer
    >;
  const getMaxSeasonIdMock = jest.fn().mockResolvedValue(16);
  const ctx = { connection: {} } as RequestContext;
  const service = new MintingClaimsService(
    {} as DropsDb,
    { getMaxSeasonId: getMaxSeasonIdMock } as unknown as MintingClaimsDb,
    {} as MemeCardDropMappingsDb,
    () => null
  ) as unknown as SeasonInvoker;

  beforeEach(() => {
    jest.clearAllMocks();
    getMaxSeasonIdMock.mockResolvedValue(16);
  });

  it.each([
    [521, 16],
    [564, 17]
  ])('resolves claim %s locally to season %s', async (claim, season) => {
    await expect(service.resolveSeasonForClaimBuild(claim, ctx)).resolves.toBe(
      season
    );
    expect(fetchPublicUrlToBufferMock).not.toHaveBeenCalled();
  });

  it.each([1, 1000, 0])(
    'preserves the creation-window fallback for claim %s',
    async (claim) => {
      await expect(
        service.resolveSeasonForClaimBuild(claim, ctx)
      ).resolves.toBe(16);
      expect(getMaxSeasonIdMock).toHaveBeenCalledTimes(1);
      expect(fetchPublicUrlToBufferMock).not.toHaveBeenCalled();
    }
  );
});

describe('MintingClaimsService media enrichment', () => {
  const imageDetails: MintingClaimImageDetails = {
    bytes: 100,
    format: 'PNG',
    sha256: 'a'.repeat(64),
    width: 100,
    height: 100
  };
  const videoDetails: MintingClaimAnimationDetailsVideo = {
    ...imageDetails,
    format: 'MP4',
    duration: 1,
    codecs: ['avc1']
  };
  const service = new MintingClaimsService(
    {} as DropsDb,
    {} as MintingClaimsDb,
    {} as MemeCardDropMappingsDb,
    () => null
  ) as unknown as EnrichmentInvoker;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['zero bytes', { bytes: 0 }],
    ['oversize', { bytes: 250_000_001 }],
    ['empty hash', { sha256: '' }],
    ['zero dimension', { width: 0 }],
    ['zero duration', { duration: 0 }],
    ['empty codecs', { codecs: [] }]
  ])('does not insert a claim with computed %s', async (_label, overrides) => {
    jest
      .mocked(computeAnimationDetailsVideo)
      .mockResolvedValue({ ...videoDetails, ...overrides });
    jest.spyOn(claimBuilder, 'buildMintingClaimRowFromDrop').mockReturnValue(
      claimRowInput({
        animation_url: 'https://cdn.example.com/art.mp4',
        animation_kind: 'video'
      })
    );
    const createMintingClaim = jest.fn();
    const db = {
      createMintingClaim,
      getMaxClaimId: jest.fn().mockResolvedValue(520),
      getMaxSeasonId: jest.fn().mockResolvedValue(16)
    };
    const drops = {
      getDropMedia: jest.fn().mockResolvedValue({}),
      findMetadataByDropIds: jest.fn().mockResolvedValue([])
    };
    const creationService = new MintingClaimsService(
      drops as unknown as DropsDb,
      db as unknown as MintingClaimsDb,
      {} as MemeCardDropMappingsDb,
      () => null
    );
    await expect(
      creationService.createClaimForDrop('drop-1', {
        connection: {}
      } as RequestContext)
    ).rejects.toThrow('Invalid computed media details');
    expect(createMintingClaim).not.toHaveBeenCalled();
  });

  it('rejects invalid computed preview metadata', async () => {
    jest
      .mocked(computeImageDetails)
      .mockResolvedValue({ ...imageDetails, sha256: '' });
    await expect(
      service.enrichRowWithComputedDetails(
        claimRowInput({ image_url: 'https://cdn.example.com/art.png' })
      )
    ).rejects.toThrow('sha256');
  });

  it('accepts valid image/video details without requiring finished draft fields', async () => {
    jest.mocked(computeImageDetails).mockResolvedValue(imageDetails);
    jest.mocked(computeAnimationDetailsVideo).mockResolvedValue(videoDetails);
    const row = claimRowInput({
      image_url: 'https://cdn.example.com/art.png',
      animation_url: 'https://cdn.example.com/art.mp4',
      animation_kind: 'video'
    });
    await expect(service.enrichRowWithComputedDetails(row)).resolves.toEqual({
      ...row,
      image_details: imageDetails,
      animation_details: videoDetails
    });
  });

  it('accepts GLB details without video-only properties', async () => {
    const details = {
      bytes: 100,
      format: 'GLB' as const,
      sha256: 'a'.repeat(64)
    };
    jest.mocked(computeAnimationDetailsGlb).mockResolvedValue(details);
    await expect(
      service.enrichRowWithComputedDetails(
        claimRowInput({
          animation_url: 'https://cdn.example.com/art.glb',
          animation_kind: 'glb'
        })
      )
    ).resolves.toMatchObject({ animation_details: details });
  });

  it('preserves HTML details without fabricated binary properties', async () => {
    await expect(
      service.enrichRowWithComputedDetails(
        claimRowInput({
          animation_url: 'https://arweave.net/art',
          animation_kind: 'html'
        })
      )
    ).resolves.toMatchObject({ animation_details: { format: 'HTML' } });
  });

  it('fails claim creation enrichment when preview inspection fails', async () => {
    jest.mocked(computeImageDetails).mockRejectedValue(new Error('too large'));

    await expect(
      service.enrichRowWithComputedDetails(
        claimRowInput({ image_url: 'https://cdn.example.com/preview.png' })
      )
    ).rejects.toThrow('too large');
  });

  it('fails claim creation enrichment when GLB inspection fails', async () => {
    jest
      .mocked(computeAnimationDetailsGlb)
      .mockRejectedValue(new Error('invalid glb'));

    await expect(
      service.enrichRowWithComputedDetails(
        claimRowInput({
          animation_url: 'https://cdn.example.com/scene.glb',
          animation_kind: 'glb'
        })
      )
    ).rejects.toThrow('invalid glb');
  });
});

describe('Memes airdrop policy at the Epoch 2 boundary', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(sqlExecutor.execute).mockReset();
  });

  it.each([
    [594, DISTRIBUTION_PHASE_AIRDROP_TEAM],
    [595, DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM],
    [751, DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM]
  ])('creates claim %i with the scheduled policy', async (claimId, phase) => {
    const resolveName = jest
      .fn()
      .mockResolvedValue(NETWORK_MUSEUM_ALLOCATION.address);
    jest
      .spyOn(ethereum, 'getEthereumRpcProvider')
      .mockReturnValue({ resolveName } as unknown as JsonRpcProvider);
    const artist = '0x0000000000000000000000000000000000000001';
    const artistChoice = '0x0000000000000000000000000000000000000002';
    const team = '0x0000000000000000000000000000000000000003';
    const fund = '0x0000000000000000000000000000000000000004';
    const allocation = jest
      .spyOn(distributions, 'upsertAutomaticAirdropsForPhase')
      .mockResolvedValue(undefined);
    const wallets = jest.mocked(sqlExecutor.execute).mockResolvedValue([
      { wallet: team, collection: '6529Team' },
      { wallet: fund, collection: '6529Funds' }
    ]);
    const connection = {} as NonNullable<RequestContext['connection']>;
    const artistAllocations = [
      { address: artist, count: 5 },
      { address: artistChoice, count: 15 }
    ];
    jest
      .spyOn(claimBuilder, 'buildMintingClaimRowFromDrop')
      .mockReturnValue(claimRowInput({ claim_id: claimId }));
    const createMintingClaim = jest.fn();
    const service = new MintingClaimsService(
      {
        getDropMedia: jest.fn().mockResolvedValue({}),
        findMetadataByDropIds: jest.fn().mockResolvedValue([
          {
            data_key: 'airdrop_config',
            data_value: JSON.stringify(artistAllocations)
          }
        ])
      } as unknown as DropsDb,
      {
        createMintingClaim,
        getMaxClaimId: jest.fn().mockResolvedValue(claimId - 1),
        getMaxSeasonId: jest.fn().mockResolvedValue(17)
      } as unknown as MintingClaimsDb,
      {
        isMainStageWinnerDrop: jest.fn().mockResolvedValue(false)
      } as unknown as MemeCardDropMappingsDb,
      () => null
    );

    await service.createClaimForDrop('drop-1', { connection });

    expect(createMintingClaim).toHaveBeenCalledTimes(1);
    expect(allocation.mock.calls).toEqual([
      [
        MEMES_CONTRACT,
        claimId,
        DISTRIBUTION_PHASE_AIRDROP_ARTIST,
        artistAllocations,
        connection,
        true
      ],
      [
        MEMES_CONTRACT,
        claimId,
        phase,
        phase === DISTRIBUTION_PHASE_AIRDROP_TEAM
          ? [
              { address: team, count: 1 },
              { address: fund, count: 1 }
            ]
          : [NETWORK_MUSEUM_ALLOCATION],
        connection,
        true
      ]
    ]);
    expect(resolveName).toHaveBeenCalledTimes(claimId >= 595 ? 1 : 0);
    if (claimId >= 595)
      expect(resolveName).toHaveBeenCalledWith(
        'thememes.networkmuseum.6529.eth'
      );
    expect(wallets).toHaveBeenCalledTimes(
      phase === DISTRIBUTION_PHASE_AIRDROP_TEAM ? 1 : 0
    );
  });

  it('retries missing and unavailable ENS without a fallback and resolves each new claim independently', async () => {
    const resolveName = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(NETWORK_MUSEUM_ALLOCATION.address)
      .mockResolvedValueOnce('0x' + '77'.repeat(20));
    jest
      .spyOn(ethereum, 'getEthereumRpcProvider')
      .mockReturnValue({ resolveName } as unknown as JsonRpcProvider);
    await expect(resolveNetworkMuseumAllocation()).rejects.toThrow(
      NETWORK_MUSEUM_ENS
    );
    await expect(resolveNetworkMuseumAllocation()).rejects.toThrow(
      NETWORK_MUSEUM_ENS
    );
    const first = await resolveNetworkMuseumAllocation();
    expect((await resolveNetworkMuseumAllocation()).address).toBe(
      '0x' + '77'.repeat(20)
    );
    expect(first).toEqual(NETWORK_MUSEUM_ALLOCATION);
    expect(resolveName.mock.calls).toEqual(Array(4).fill([NETWORK_MUSEUM_ENS]));
  });
});
