import type { MintingClaimUpdateRequest } from '@/api/generated/models/MintingClaimUpdateRequest';
import { DbPoolName } from '@/db-query.options';
import type { MintingClaimRow } from '@/api/minting-claims/api.minting-claims.db';
import { DISTRIBUTION_PHASE_AIRDROP_TEAM } from '@/airdrop-phases';
import {
  buildUpdatesForClaimPatch,
  patchMintingClaim
} from '@/api/minting-claims/api.minting-claims.service';
import {
  computeAnimationDetailsVideo,
  computeImageDetails
} from '@/minting-claims/media-inspector';
import {
  fetchMaxSeasonId,
  fetchMintingClaimByClaimId,
  updateMintingClaimIfEditable
} from '@/api/minting-claims/api.minting-claims.db';
import { upsertAutomaticAirdropsForPhase } from '@/api/distributions/api.distributions.service';
import { refreshNormalizedAirdrops } from '@/api/distributions/normalized-airdrops';
import { MEMES_CONTRACT } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';

jest.mock('@/meme-collaborations/meme-collaborations.db', () => ({
  memeCollaborationsDb: { context: jest.fn().mockResolvedValue(null) }
}));

jest.mock('@/minting-claims/media-inspector', () => ({
  computeImageDetails: jest.fn(),
  computeAnimationDetailsVideo: jest.fn(),
  computeAnimationDetailsGlb: jest.fn(),
  animationDetailsHtml: jest.fn(() => ({ format: 'HTML' }))
}));

jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  fetchMaxSeasonId: jest.fn(),
  fetchMintingClaimByClaimId: jest.fn(),
  updateMintingClaimIfEditable: jest.fn(),
  updateMintingClaim: jest.fn()
}));

jest.mock('@/api/distributions/api.distributions.service', () => ({
  upsertAutomaticAirdropsForPhase: jest.fn()
}));

jest.mock('@/api/distributions/normalized-airdrops', () => ({
  ...jest.requireActual('@/api/distributions/normalized-airdrops'),
  refreshNormalizedAirdrops: jest.fn()
}));

jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    execute: jest.fn()
  }
}));

function baseClaim(overrides: Partial<MintingClaimRow> = {}): MintingClaimRow {
  return {
    drop_id: 'drop-1',
    contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
    claim_id: 1,
    image_location: 'old-image-tx',
    animation_location: 'old-animation-tx',
    metadata_location: 'old-metadata-tx',
    media_uploading: false,
    edition_size: 300,
    description: 'desc',
    name: 'name',
    image_url: 'https://cdn.example.com/image.png',
    external_url: 'https://6529.io',
    attributes: '[]',
    image_details: JSON.stringify({
      bytes: 100,
      format: 'PNG',
      sha256: 'a'.repeat(64),
      width: 10,
      height: 10
    }),
    animation_url: 'https://cdn.example.com/animation.mp4',
    animation_details: JSON.stringify({
      bytes: 100,
      format: 'MP4',
      duration: 1,
      sha256: 'b'.repeat(64),
      width: 10,
      height: 10,
      codecs: []
    }),
    ...overrides
  };
}

describe('buildUpdatesForClaimPatch', () => {
  const computeImageDetailsMock = computeImageDetails as jest.MockedFunction<
    typeof computeImageDetails
  >;
  const computeAnimationDetailsVideoMock =
    computeAnimationDetailsVideo as jest.MockedFunction<
      typeof computeAnimationDetailsVideo
    >;
  const fetchMaxSeasonIdMock = fetchMaxSeasonId as jest.MockedFunction<
    typeof fetchMaxSeasonId
  >;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMaxSeasonIdMock.mockResolvedValue(14);
  });

  it('clears image_location when image_url changes', async () => {
    computeImageDetailsMock.mockResolvedValue({
      bytes: 123,
      format: 'GIF',
      sha256: 'c'.repeat(64),
      width: 20,
      height: 20
    });
    const body: MintingClaimUpdateRequest = {
      image_url: 'https://cdn.example.com/new-image.gif'
    };

    const updates = await buildUpdatesForClaimPatch(body, baseClaim(), false);

    expect(updates.image_location).toBeNull();
    expect(updates.metadata_location).toBeNull();
    expect(updates.image_url).toBe('https://cdn.example.com/new-image.gif');
  });

  it('keeps image_location when image_url is unchanged', async () => {
    computeImageDetailsMock.mockResolvedValue({
      bytes: 100,
      format: 'PNG',
      sha256: 'a'.repeat(64),
      width: 10,
      height: 10
    });
    const existing = baseClaim();
    const body: MintingClaimUpdateRequest = { image_url: existing.image_url };

    const updates = await buildUpdatesForClaimPatch(body, existing, false);

    expect(updates.image_location).toBeUndefined();
    expect(updates.metadata_location).toBeUndefined();
  });

  it('clears animation_location when animation_url changes', async () => {
    computeAnimationDetailsVideoMock.mockResolvedValue({
      bytes: 321,
      format: 'MP4',
      duration: 2,
      sha256: 'd'.repeat(64),
      width: 30,
      height: 30,
      codecs: ['avc1']
    });
    const body: MintingClaimUpdateRequest = {
      animation_url: 'https://cdn.example.com/new-animation.mp4'
    };

    const updates = await buildUpdatesForClaimPatch(body, baseClaim(), false);

    expect(updates.animation_location).toBeNull();
    expect(updates.metadata_location).toBeNull();
    expect(updates.animation_url).toBe(
      'https://cdn.example.com/new-animation.mp4'
    );
  });

  it('treats whitespace-only URL differences as unchanged', async () => {
    const existing = baseClaim();
    const body: MintingClaimUpdateRequest = {
      image_url: `  ${existing.image_url}  `
    };

    const updates = await buildUpdatesForClaimPatch(body, existing, false);

    expect(updates.image_url).toBeUndefined();
    expect(updates.image_location).toBeUndefined();
    expect(updates.metadata_location).toBeUndefined();
  });

  it('treats empty-string image_url as unchanged when existing is null', async () => {
    const existing = baseClaim({ image_url: null, image_location: null });
    const body: MintingClaimUpdateRequest = {
      image_url: '   '
    };

    const updates = await buildUpdatesForClaimPatch(body, existing, false);

    expect(updates.image_url).toBeUndefined();
    expect(updates.image_location).toBeUndefined();
    expect(updates.metadata_location).toBeUndefined();
  });

  it('keeps metadata_location when only edition_size changes', async () => {
    const existing = baseClaim();
    const body: MintingClaimUpdateRequest = {
      edition_size: 500
    };

    const updates = await buildUpdatesForClaimPatch(body, existing, true);

    expect(updates.edition_size).toBe(500);
    expect(updates.metadata_location).toBeUndefined();
  });

  it('clears metadata_location when edition_size and metadata fields change together', async () => {
    const existing = baseClaim();
    const body: MintingClaimUpdateRequest = {
      edition_size: 500,
      name: 'updated-name'
    };

    const updates = await buildUpdatesForClaimPatch(body, existing, true);

    expect(updates.edition_size).toBe(500);
    expect(updates.name).toBe('updated-name');
    expect(updates.metadata_location).toBeNull();
  });

  it('trims metadata fields and attributes before persistence', async () => {
    const body: MintingClaimUpdateRequest = {
      description: '  Loom  description  ',
      name: ' The Loom ',
      external_url: '   ',
      attributes: [
        {
          trait_type: ' Artist ',
          value: '  Digital  Artist  ',
          display_type: 'text'
        }
      ]
    };

    const updates = await buildUpdatesForClaimPatch(body, baseClaim(), false);

    expect(updates).toMatchObject({
      description: 'Loom  description',
      name: 'The Loom',
      external_url: null,
      attributes: [
        {
          trait_type: 'Artist',
          value: 'Digital  Artist',
          display_type: 'text'
        }
      ],
      metadata_location: null
    });
  });

  it('rejects name and description that are empty after trimming', async () => {
    await expect(
      buildUpdatesForClaimPatch({ name: '   ' }, baseClaim(), false)
    ).rejects.toThrow('name is required');

    await expect(
      buildUpdatesForClaimPatch({ description: '   ' }, baseClaim(), false)
    ).rejects.toThrow('description is required');
  });

  it('rejects attribute trait_type that is empty after trimming', async () => {
    await expect(
      buildUpdatesForClaimPatch(
        {
          attributes: [
            {
              trait_type: '   ',
              value: 'value'
            }
          ]
        },
        baseClaim(),
        false
      )
    ).rejects.toThrow('attribute trait_type is required');
  });

  it('normalizes camelCase traitType when extracting MEMES season attributes', async () => {
    const body = {
      attributes: [
        {
          traitType: ' Type - Season ',
          value: ' 15 '
        }
      ]
    } as unknown as MintingClaimUpdateRequest;

    const updates = await buildUpdatesForClaimPatch(body, baseClaim(), true);

    expect(updates.attributes).toEqual([
      {
        trait_type: 'Type - Season',
        value: 15,
        display_type: 'number'
      }
    ]);
  });

  it('allows other MEMES attributes to change when a historical season is unchanged', async () => {
    fetchMaxSeasonIdMock.mockResolvedValue(16);
    const existing = baseClaim({
      attributes: JSON.stringify([
        { trait_type: 'Palette', value: 'Monochrome' },
        { trait_type: 'Type - Season', value: 15 }
      ])
    });
    const body: MintingClaimUpdateRequest = {
      attributes: [
        { trait_type: 'Palette', value: 'Color' },
        { trait_type: 'Type - Season', value: 15 }
      ]
    };

    const updates = await buildUpdatesForClaimPatch(body, existing, true);

    expect(fetchMaxSeasonIdMock).not.toHaveBeenCalled();
    expect(updates.attributes).toEqual([
      { trait_type: 'Palette', value: 'Color' },
      {
        trait_type: 'Type - Season',
        value: 15,
        display_type: 'number'
      }
    ]);
    expect(updates.metadata_location).toBeNull();
  });

  it('recognizes an unchanged historical season after normalizing stored attributes', async () => {
    fetchMaxSeasonIdMock.mockResolvedValue(16);
    const existing = baseClaim({
      attributes: JSON.stringify([
        { trait_type: 'Palette', value: 'Monochrome' },
        { trait_type: ' Type - Season ', value: ' 15 ' }
      ])
    });
    const body: MintingClaimUpdateRequest = {
      attributes: [
        { trait_type: 'Palette', value: 'Color' },
        { trait_type: 'Type - Season', value: 15 }
      ]
    };

    const updates = await buildUpdatesForClaimPatch(body, existing, true);

    expect(fetchMaxSeasonIdMock).not.toHaveBeenCalled();
    expect(updates.attributes).toEqual([
      { trait_type: 'Palette', value: 'Color' },
      {
        trait_type: 'Type - Season',
        value: 15,
        display_type: 'number'
      }
    ]);
  });

  it('keeps current-season validation when the MEMES season changes', async () => {
    fetchMaxSeasonIdMock.mockResolvedValue(16);
    const existing = baseClaim({
      attributes: JSON.stringify([{ trait_type: 'Type - Season', value: 14 }])
    });
    const body: MintingClaimUpdateRequest = {
      attributes: [{ trait_type: 'Type - Season', value: 15 }]
    };

    await expect(
      buildUpdatesForClaimPatch(body, existing, true)
    ).rejects.toThrow(
      'Season must be 16 or 17 (current max season is 16), got 15'
    );
    expect(fetchMaxSeasonIdMock).toHaveBeenCalledTimes(1);
  });
});

describe('patchMintingClaim', () => {
  const fetchMintingClaimByClaimIdMock =
    fetchMintingClaimByClaimId as jest.MockedFunction<
      typeof fetchMintingClaimByClaimId
    >;
  const updateMintingClaimIfEditableMock =
    updateMintingClaimIfEditable as jest.MockedFunction<
      typeof updateMintingClaimIfEditable
    >;
  const upsertAutomaticAirdropsForPhaseMock =
    upsertAutomaticAirdropsForPhase as jest.MockedFunction<
      typeof upsertAutomaticAirdropsForPhase
    >;
  const sqlExecutorExecuteMock = sqlExecutor.execute as jest.MockedFunction<
    typeof sqlExecutor.execute
  >;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([false, true])(
    'saves admin artwork and artist credits independently of the initial collaboration roster (collab=%s)',
    async (collab) => {
      const originalAttributes = [
        { trait_type: 'Artist', value: collab ? 'A, B' : 'A' },
        {
          trait_type: 'SEIZE Artist Profile',
          value: collab ? 'userA, userB' : 'userA'
        },
        { trait_type: 'Collab', value: collab ? 'Yes' : 'No' },
        { trait_type: 'Type - Season', value: 14, display_type: 'number' }
      ];
      const attributes = [
        { trait_type: 'Artist', value: 'A, unaccepted' },
        { trait_type: 'SEIZE Artist Profile', value: 'userA, unaccepted' },
        { trait_type: 'Collab', value: 'Yes' },
        { trait_type: 'Type - Season', value: 14, display_type: 'number' }
      ];
      const existing = baseClaim({
        attributes: JSON.stringify(originalAttributes)
      });
      const context = jest.mocked(memeCollaborationsDb.context);
      context.mockResolvedValue({
        drop_id: existing.drop_id,
        author_id: 'A',
        author_handle: 'userA',
        wave_id: 'wave',
        artwork_hash: 'a'.repeat(64),
        terms_version: 'b'.repeat(64),
        base_artist: 'A',
        terms: null,
        closed_at: 1,
        artwork: {
          name: existing.name,
          description: existing.description,
          image_url: existing.image_url,
          animation_url: existing.animation_url
        },
        credit: {
          artist: collab ? 'A, B' : 'A',
          artist_profiles: collab ? 'userA, userB' : 'userA',
          collab
        }
      });
      const body = {
        name: 'Admin title',
        description: 'Admin description',
        attributes,
        image_url: 'https://cdn.example.com/admin.png',
        animation_url: null
      };
      const imageDetails = {
        bytes: 200,
        format: 'PNG',
        sha256: 'c'.repeat(64),
        width: 20,
        height: 20
      };
      jest.mocked(computeImageDetails).mockResolvedValue(imageDetails);
      const updated = baseClaim({
        ...body,
        attributes: JSON.stringify(attributes)
      });
      fetchMintingClaimByClaimIdMock.mockReset();
      fetchMintingClaimByClaimIdMock
        .mockResolvedValueOnce(existing)
        .mockResolvedValueOnce(updated);
      updateMintingClaimIfEditableMock.mockResolvedValue(true);

      const result = await patchMintingClaim(
        existing.contract,
        existing.claim_id,
        body,
        true
      );

      expect(result).toEqual(updated);
      expect(updateMintingClaimIfEditableMock).toHaveBeenCalledWith(
        existing.contract,
        existing.claim_id,
        expect.objectContaining({
          ...body,
          image_details: imageDetails,
          image_location: null,
          animation_location: null,
          metadata_location: null
        }),
        existing.attributes,
        undefined
      );
      expect(context).not.toHaveBeenCalled();
      context.mockResolvedValue(null);
    }
  );

  it('does not recreate the old Museum allocation when an edition size changes', async () => {
    const existing = baseClaim({
      claim_id: 595,
      edition_size: null,
      network_museum_wallet: '0xbECfa2bA5a782D11E1a0e821E8F2e30b6684178c',
      network_museum_entries: 1,
      network_museum_count: 1
    });
    const updated = { ...existing, edition_size: 328 };
    fetchMintingClaimByClaimIdMock
      .mockReset()
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(updated);
    updateMintingClaimIfEditableMock.mockResolvedValue(true);

    await expect(
      patchMintingClaim(
        existing.contract,
        existing.claim_id,
        { edition_size: 328 },
        true
      )
    ).resolves.toEqual(updated);
    expect(upsertAutomaticAirdropsForPhaseMock).not.toHaveBeenCalled();
    expect(refreshNormalizedAirdrops).not.toHaveBeenCalled();
  });

  it('uses the write pool when patching edition_size so reserve sync sees the latest claim row', async () => {
    const existing = baseClaim({ edition_size: null });
    const updated = baseClaim({ edition_size: 500 });

    fetchMintingClaimByClaimIdMock.mockImplementation(
      async (_contract, _claimId, options) => {
        if (options?.forcePool !== DbPoolName.WRITE) {
          return baseClaim({ edition_size: null });
        }

        if (fetchMintingClaimByClaimIdMock.mock.calls.length <= 1) {
          return existing;
        }

        return updated;
      }
    );
    updateMintingClaimIfEditableMock.mockResolvedValue(true);
    upsertAutomaticAirdropsForPhaseMock.mockResolvedValue(undefined);
    sqlExecutorExecuteMock.mockResolvedValue([
      { wallet: '0xc6400A5584db71e41B0E5dFbdC769b54B91256CD' }
    ]);

    const result = await patchMintingClaim(
      existing.contract,
      existing.claim_id,
      { edition_size: 500 },
      true
    );

    expect(fetchMintingClaimByClaimIdMock).toHaveBeenNthCalledWith(
      1,
      existing.contract,
      existing.claim_id,
      { forcePool: DbPoolName.WRITE }
    );
    expect(fetchMintingClaimByClaimIdMock).toHaveBeenNthCalledWith(
      2,
      existing.contract,
      existing.claim_id,
      { forcePool: DbPoolName.WRITE }
    );
    expect(fetchMintingClaimByClaimIdMock).toHaveBeenCalledTimes(2);
    expect(updateMintingClaimIfEditableMock).toHaveBeenCalledWith(
      existing.contract,
      existing.claim_id,
      { edition_size: 500 },
      undefined,
      undefined
    );
    expect(upsertAutomaticAirdropsForPhaseMock).toHaveBeenCalledWith(
      MEMES_CONTRACT,
      existing.claim_id,
      DISTRIBUTION_PHASE_AIRDROP_TEAM,
      [
        {
          address: '0xc6400a5584db71e41b0e5dfbdc769b54b91256cd',
          count: 50
        }
      ],
      undefined,
      false
    );
    expect(refreshNormalizedAirdrops).toHaveBeenCalledWith(
      MEMES_CONTRACT,
      existing.claim_id,
      ['0xc6400a5584db71e41b0e5dfbdc769b54b91256cd'],
      {}
    );
    expect(result).toEqual(updated);
  });

  it('rejects a stale full-attribute update instead of restoring an old season', async () => {
    const existing = baseClaim({
      attributes: JSON.stringify([
        { trait_type: 'Palette', value: 'Monochrome' },
        { trait_type: 'Type - Season', value: 15 }
      ])
    });
    const concurrentlyUpdated = baseClaim({
      attributes: JSON.stringify([
        { trait_type: 'Palette', value: 'Monochrome' },
        { trait_type: 'Type - Season', value: 16 }
      ])
    });
    fetchMintingClaimByClaimIdMock
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(concurrentlyUpdated);
    updateMintingClaimIfEditableMock.mockResolvedValue(false);

    await expect(
      patchMintingClaim(
        existing.contract,
        existing.claim_id,
        {
          attributes: [
            { trait_type: 'Palette', value: 'Color' },
            { trait_type: 'Type - Season', value: 15 }
          ]
        },
        true
      )
    ).rejects.toThrow(
      'Claim attributes changed while this update was being processed; refresh and retry'
    );
    expect(updateMintingClaimIfEditableMock).toHaveBeenCalledWith(
      existing.contract,
      existing.claim_id,
      expect.any(Object),
      existing.attributes,
      undefined
    );
  });

  it('rejects a patch when a media upload starts after the initial read', async () => {
    const existing = baseClaim();
    fetchMintingClaimByClaimIdMock
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(baseClaim({ media_uploading: true }));
    updateMintingClaimIfEditableMock.mockResolvedValue(false);

    await expect(
      patchMintingClaim(
        existing.contract,
        existing.claim_id,
        { name: 'Updated name' },
        true
      )
    ).rejects.toThrow(
      'Claim media upload in progress; updates are temporarily blocked'
    );
  });

  it('rejects a patch if a transient media lock prevented its changes', async () => {
    const existing = baseClaim();
    fetchMintingClaimByClaimIdMock
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(existing);
    updateMintingClaimIfEditableMock.mockResolvedValue(false);

    await expect(
      patchMintingClaim(
        existing.contract,
        existing.claim_id,
        { name: 'Updated name' },
        true
      )
    ).rejects.toThrow(
      'Claim changed while this update was being processed; refresh and retry'
    );
  });

  it('accepts an idempotent attribute patch when JSON object key order differs', async () => {
    const existing = baseClaim({
      metadata_location: null,
      attributes: JSON.stringify([
        {
          value: 15,
          display_type: 'number',
          trait_type: 'Type - Season'
        }
      ])
    });
    fetchMintingClaimByClaimIdMock.mockResolvedValue(existing);
    updateMintingClaimIfEditableMock.mockResolvedValue(false);

    await expect(
      patchMintingClaim(
        existing.contract,
        existing.claim_id,
        {
          attributes: [{ trait_type: 'Type - Season', value: 15 }]
        },
        true
      )
    ).resolves.toEqual(existing);
    expect(fetchMintingClaimByClaimIdMock).toHaveBeenCalledTimes(3);
  });

  it('resets published metadata when identical attributes are resubmitted', async () => {
    const attributes = JSON.stringify([
      { trait_type: 'Type - Season', value: 15, display_type: 'number' }
    ]);
    const existing = baseClaim({ attributes });
    const updated = baseClaim({ attributes, metadata_location: null });
    fetchMintingClaimByClaimIdMock
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(updated);
    updateMintingClaimIfEditableMock.mockResolvedValue(true);

    await expect(
      patchMintingClaim(
        existing.contract,
        existing.claim_id,
        {
          attributes: [{ trait_type: 'Type - Season', value: 15 }]
        },
        true
      )
    ).resolves.toEqual(updated);
    expect(updateMintingClaimIfEditableMock).toHaveBeenCalledWith(
      existing.contract,
      existing.claim_id,
      expect.objectContaining({ metadata_location: null }),
      existing.attributes,
      undefined
    );
  });
});
