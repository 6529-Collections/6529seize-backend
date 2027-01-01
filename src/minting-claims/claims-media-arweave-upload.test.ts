import { describe, expect, it, beforeEach, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { validGlb } from '@/tests/fixtures/glb';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { withCollaborationCredit } from '@/meme-collaborations/meme-collaboration-credit';

jest.mock('@/meme-collaborations/meme-collaborations.db', () => ({
  memeCollaborationsDb: {
    context: jest
      .fn<typeof memeCollaborationsDb.context>()
      .mockResolvedValue(null)
  }
}));
import {
  ClaimMediaUploadRecovery,
  ClaimUploadYieldError,
  claimUploadInputHash,
  restoreClaimUploadState,
  type ClaimUploadRecoveryState
} from '@/minting-claims/claims-media-upload-recovery';
import { BadRequestException } from '@/exceptions';
import type { MintingClaimRow } from '@/api/minting-claims/api.minting-claims.db';
import { arweaveFileUploader } from '@/arweave';
import { GRADIENT_CONTRACT, MEMES_CONTRACT } from '@/constants';
import { fetchPublicUrlToBuffer } from '@/http/safe-fetch';
import {
  uploadMintingClaimToArweave,
  validateMintingClaimReadyForArweaveUpload
} from '@/minting-claims/claims-media-arweave-upload';
import {
  fetchMaxSeasonId,
  fetchMemeIdByMemeName
} from '@/api/minting-claims/api.minting-claims.db';

jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  fetchMaxSeasonId: jest.fn(),
  fetchMemeIdByMemeName: jest.fn()
}));

jest.mock('./claim-publication', () => ({ verifyClaimFile: jest.fn() }));
jest.mock('@/arweave', () => ({
  arweaveFileUploader: {
    uploadFile: jest.fn(),
    uploadFileWithTransactionId: jest.fn()
  }
}));

jest.mock('@/http/safe-fetch', () => ({
  fetchPublicUrlToBuffer: jest.fn()
}));

function buildMemesRawAttributes() {
  return [
    {
      trait_type: 'Artist',
      value: 'awhurst',
      display_type: 'text'
    },
    {
      trait_type: 'SEIZE Artist Profile',
      value: 'awhurst'
    },
    {
      trait_type: 'Meme Name',
      value: 'Survive'
    },
    {
      display_type: 'boost_percentage',
      trait_type: 'Points - Power',
      value: 100,
      max_value: 100
    },
    {
      display_type: 'boost_percentage',
      trait_type: 'Points - Wisdom',
      value: 100,
      max_value: 100
    },
    {
      display_type: 'boost_percentage',
      trait_type: 'Points - Loki',
      value: 100,
      max_value: 100
    },
    {
      display_type: 'boost_percentage',
      trait_type: 'Points - Speed',
      value: 5,
      max_value: 100
    },
    {
      trait_type: 'Punk 6529',
      value: 'No'
    },
    {
      trait_type: 'Gradient',
      value: 'Yes'
    },
    {
      trait_type: 'Movement',
      value: 'Yes'
    },
    {
      trait_type: 'Dynamic',
      value: 'No'
    },
    {
      trait_type: 'Interactive',
      value: 'No'
    },
    {
      trait_type: 'Collab',
      value: 'No'
    },
    {
      trait_type: 'OM',
      value: 'No'
    },
    {
      trait_type: '3D',
      value: 'No'
    },
    {
      trait_type: 'Pepe',
      value: 'No'
    },
    {
      trait_type: 'GM',
      value: 'No'
    },
    {
      trait_type: 'Summer',
      value: 'No'
    },
    {
      trait_type: 'Tulip',
      value: 'No'
    },
    {
      trait_type: 'Bonus',
      value: 'm0dest'
    },
    {
      trait_type: 'Boost',
      value: 'bribe'
    },
    {
      trait_type: 'Palette',
      value: 'Color'
    },
    {
      trait_type: 'Style',
      value: 'noise'
    },
    {
      trait_type: 'Jewel',
      value: 'visionary'
    },
    {
      trait_type: 'Superpower',
      value: 'networked'
    },
    {
      trait_type: 'Dharma',
      value: 'strong'
    },
    {
      trait_type: 'Gear',
      value: 'gold chain'
    },
    {
      trait_type: 'Clothing',
      value: 'optional'
    },
    {
      trait_type: 'Element',
      value: 'fire'
    },
    {
      trait_type: 'Mystery',
      value: 'death and taxes'
    },
    {
      trait_type: 'Secrets',
      value: 'paying taxes'
    },
    {
      trait_type: 'Weapon',
      value: 'audit'
    },
    {
      trait_type: 'Home',
      value: '6529 Foundation'
    },
    {
      trait_type: 'Parent',
      value: 'none'
    },
    {
      trait_type: 'Sibling',
      value: 'none'
    },
    {
      trait_type: 'Food',
      value: 'ETH'
    },
    {
      trait_type: 'Drink',
      value: 'none'
    },
    {
      display_type: 'number',
      trait_type: 'Type - Season',
      value: 14
    }
  ];
}

function baseClaim(overrides: Partial<MintingClaimRow> = {}): MintingClaimRow {
  return {
    drop_id: 'drop-1',
    contract: MEMES_CONTRACT,
    claim_id: 471,
    image_location: null,
    animation_location: null,
    metadata_location: null,
    media_uploading: false,
    edition_size: 300,
    description: 'desc',
    name: 'name',
    image_url: 'https://cdn.example.com/image.png',
    external_url: 'https://6529.io/the-memes/471',
    attributes: JSON.stringify(buildMemesRawAttributes()),
    image_details: JSON.stringify({
      bytes: 123,
      format: 'PNG',
      sha256: 'a'.repeat(64),
      width: 800,
      height: 800
    }),
    animation_url: null,
    animation_details: null,
    ...overrides
  };
}

describe('validateMintingClaimReadyForArweaveUpload', () => {
  const fetchMaxSeasonIdMock = fetchMaxSeasonId as jest.MockedFunction<
    typeof fetchMaxSeasonId
  >;
  const fetchMemeIdByMemeNameMock =
    fetchMemeIdByMemeName as jest.MockedFunction<typeof fetchMemeIdByMemeName>;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMaxSeasonIdMock.mockResolvedValue(14);
    fetchMemeIdByMemeNameMock.mockResolvedValue(9);
  });

  it('accepts a MEMES claim when the final trait set is exact', async () => {
    await expect(
      validateMintingClaimReadyForArweaveUpload(baseClaim(), MEMES_CONTRACT)
    ).resolves.toEqual({
      imageUrl: 'https://cdn.example.com/image.png',
      typeMemeId: 9,
      seasonValue: 14
    });
  });

  it('accepts MEMES claims with extra traits outside the skeleton', async () => {
    const attributes = [
      ...buildMemesRawAttributes(),
      {
        trait_type: 'Allowlist_batches',
        value: '[]'
      }
    ];

    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ attributes: JSON.stringify(attributes) }),
        MEMES_CONTRACT
      )
    ).resolves.toEqual({
      imageUrl: 'https://cdn.example.com/image.png',
      typeMemeId: 9,
      seasonValue: 14
    });
  });

  it('accepts a historical positive season for Arweave republishing', async () => {
    const attributes = buildMemesRawAttributes().map((attribute) =>
      attribute.trait_type === 'Type - Season'
        ? { ...attribute, value: 1 }
        : attribute
    );

    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ attributes: JSON.stringify(attributes) }),
        MEMES_CONTRACT
      )
    ).resolves.toEqual({
      imageUrl: 'https://cdn.example.com/image.png',
      typeMemeId: 9,
      seasonValue: 1
    });
    expect(fetchMaxSeasonIdMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-positive season before Arweave upload', async () => {
    const attributes = buildMemesRawAttributes().map((attribute) =>
      attribute.trait_type === 'Type - Season'
        ? { ...attribute, value: 0 }
        : attribute
    );

    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ attributes: JSON.stringify(attributes) }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(
      'Invalid fields for Arweave upload: Season (must be a positive integer, got 0).'
    );
    expect(fetchMaxSeasonIdMock).not.toHaveBeenCalled();
  });

  it('rejects a season above the current and next-season window', async () => {
    const attributes = buildMemesRawAttributes().map((attribute) =>
      attribute.trait_type === 'Type - Season'
        ? { ...attribute, value: 16 }
        : attribute
    );

    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ attributes: JSON.stringify(attributes) }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(
      'Invalid fields for Arweave upload: Season (must not exceed 15; current max season is 14, got 16).'
    );
    expect(fetchMaxSeasonIdMock).toHaveBeenCalledTimes(1);
  });

  it('accepts the next season at the upper boundary', async () => {
    const attributes = buildMemesRawAttributes().map((attribute) =>
      attribute.trait_type === 'Type - Season'
        ? { ...attribute, value: 15 }
        : attribute
    );

    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ attributes: JSON.stringify(attributes) }),
        MEMES_CONTRACT
      )
    ).resolves.toEqual({
      imageUrl: 'https://cdn.example.com/image.png',
      typeMemeId: 9,
      seasonValue: 15
    });
    expect(fetchMaxSeasonIdMock).toHaveBeenCalledTimes(1);
  });

  it('rejects missing MEMES traits before Arweave upload', async () => {
    const attributes = buildMemesRawAttributes().filter(
      (attribute) => attribute.trait_type !== 'Boost'
    );

    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ attributes: JSON.stringify(attributes) }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(
      'Invalid fields for Arweave upload: MEMES Attributes (missing traits: Boost).'
    );
  });

  it('rejects MEMES claims with missing required metadata keys', async () => {
    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({ external_url: null, image_details: null }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(
      'Invalid fields for Arweave upload: MEMES Metadata (missing keys: external_url, image_details).'
    );
  });

  it('rejects MEMES claims with incomplete animation metadata', async () => {
    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({
          animation_url: 'https://cdn.example.com/animation.mp4',
          animation_details: JSON.stringify({
            format: 'MP4',
            bytes: 456,
            duration: 4,
            width: 1000,
            height: 1000,
            codecs: ['HEVC (H.265)']
          })
        }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(
      'Invalid fields for Arweave upload: MEMES animation_details (missing keys: sha256).'
    );
  });

  it('rejects placeholder image details before Arweave upload', async () => {
    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({
          image_details: JSON.stringify({
            bytes: 0,
            format: 'PNG',
            sha256: '',
            width: 0,
            height: 0
          })
        }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(/MEMES image_details/);
  });

  describe.each(['PNG', 'MP4', 'GLB'])('%s decimal byte limit', (format) => {
    function claimWithBytes(bytes: number): MintingClaimRow {
      const details = JSON.stringify({
        bytes,
        format,
        sha256: 'a'.repeat(64),
        width: 800,
        height: 800,
        duration: 4,
        codecs: ['h264']
      });
      return baseClaim(
        format === 'PNG'
          ? { image_details: details }
          : {
              animation_url: `https://cdn.example.com/animation.${format.toLowerCase()}`,
              animation_details: details
            }
      );
    }

    it.each([249_999_999, 250_000_000])('accepts %i bytes', async (bytes) => {
      await expect(
        validateMintingClaimReadyForArweaveUpload(
          claimWithBytes(bytes),
          MEMES_CONTRACT
        )
      ).resolves.toBeDefined();
    });

    it.each([250_000_001, 262_144_000])('rejects %i bytes', async (bytes) => {
      await expect(
        validateMintingClaimReadyForArweaveUpload(
          claimWithBytes(bytes),
          MEMES_CONTRACT
        )
      ).rejects.toThrow('bytes exceeds the Main Stage media limit');
    });
  });

  it('rejects placeholder video details before Arweave upload', async () => {
    await expect(
      validateMintingClaimReadyForArweaveUpload(
        baseClaim({
          animation_url: 'https://cdn.example.com/animation.mp4',
          animation_details: JSON.stringify({
            bytes: 0,
            format: 'MP4',
            duration: 0,
            sha256: '',
            width: 0,
            height: 0,
            codecs: []
          })
        }),
        MEMES_CONTRACT
      )
    ).rejects.toThrow(/MEMES animation_details/);
  });

  it.each([[], [''], ''])(
    'rejects otherwise valid video details with empty codecs: %p',
    async (codecs) => {
      await expect(
        validateMintingClaimReadyForArweaveUpload(
          baseClaim({
            animation_url: 'https://cdn.example.com/animation.mp4',
            animation_details: JSON.stringify({
              bytes: 456,
              format: 'MP4',
              duration: 4,
              sha256: 'b'.repeat(64),
              width: 1000,
              height: 1000,
              codecs
            })
          }),
          MEMES_CONTRACT
        )
      ).rejects.toThrow(
        'MEMES animation_details (codecs must contain non-empty strings)'
      );
    }
  );
});

describe('uploadMintingClaimToArweave', () => {
  const fetchMaxSeasonIdMock = fetchMaxSeasonId as jest.MockedFunction<
    typeof fetchMaxSeasonId
  >;
  const fetchMemeIdByMemeNameMock =
    fetchMemeIdByMemeName as jest.MockedFunction<typeof fetchMemeIdByMemeName>;
  const uploadFileMock = arweaveFileUploader.uploadFile as jest.MockedFunction<
    typeof arweaveFileUploader.uploadFile
  >;
  const fetchPublicUrlToBufferMock =
    fetchPublicUrlToBuffer as jest.MockedFunction<
      typeof fetchPublicUrlToBuffer
    >;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMaxSeasonIdMock.mockResolvedValue(14);
    fetchMemeIdByMemeNameMock.mockResolvedValue(9);
    fetchPublicUrlToBufferMock.mockResolvedValue({
      buffer: Buffer.from('image-bytes'),
      contentType: 'image/png',
      finalUrl: 'https://cdn.example.com/image.png'
    });
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });
  });

  it.each([false, true])(
    'publishes saved admin credits and artwork independently of the initial collaboration roster (collab=%s)',
    async (collab) => {
      const initial = baseClaim();
      const context = jest.mocked(memeCollaborationsDb.context);
      context.mockResolvedValue({
        drop_id: initial.drop_id,
        author_id: 'A',
        author_handle: 'userA',
        wave_id: 'wave',
        artwork_hash: 'a'.repeat(64),
        terms_version: 'b'.repeat(64),
        base_artist: 'A',
        terms: null,
        closed_at: 1,
        credit: {
          artist: collab ? 'A, B' : 'A',
          artist_profiles: collab ? 'userA, userB' : 'userA',
          collab
        },
        artwork: {
          name: initial.name,
          description: initial.description,
          image_url: initial.image_url,
          animation_url: initial.animation_url
        }
      });
      const adminCredit = {
        artist: 'A, unaccepted',
        artist_profiles: 'userA, unaccepted',
        collab: true
      };
      const adminImageUrl = 'https://cdn.example.com/admin.png';
      const claim = baseClaim({
        name: 'Admin title',
        description: 'Admin description',
        image_url: adminImageUrl,
        attributes: JSON.stringify(
          withCollaborationCredit(buildMemesRawAttributes(), adminCredit)
        )
      });

      await uploadMintingClaimToArweave(MEMES_CONTRACT, claim);

      const metadataBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
      const metadata = JSON.parse(metadataBuffer.toString('utf8'));
      expect(metadata).toMatchObject({
        name: claim.name,
        description: claim.description
      });
      expect(metadata.attributes).toEqual(
        expect.arrayContaining([
          {
            trait_type: 'Artist',
            value: adminCredit.artist,
            display_type: 'text'
          },
          {
            trait_type: 'SEIZE Artist Profile',
            value: adminCredit.artist_profiles
          },
          { trait_type: 'Collab', value: 'Yes' }
        ])
      );
      expect(fetchPublicUrlToBufferMock).toHaveBeenCalledWith(
        adminImageUrl,
        expect.any(Object)
      );
      expect(context).not.toHaveBeenCalled();
      context.mockResolvedValue(null);
    }
  );

  it('uploads only the known MEMES metadata keys', async () => {
    await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        attributes: JSON.stringify([
          ...buildMemesRawAttributes(),
          {
            trait_type: 'Allowlist_batches',
            value: 'drop-me'
          }
        ]),
        image_details: JSON.stringify({
          bytes: 123,
          format: 'PNG',
          sha256: 'a'.repeat(64),
          width: 800,
          height: 800,
          ignored: 'drop-me'
        })
      })
    );

    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(fetchPublicUrlToBufferMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ maxBytes: 250_000_000 })
    );
    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(Object.keys(uploadedMetadata).sort()).toEqual([
      'attributes',
      'created_by',
      'description',
      'external_url',
      'image',
      'image_details',
      'image_url',
      'name'
    ]);
    expect(uploadedMetadata.image_details).toEqual({
      bytes: 123,
      format: 'PNG',
      sha256: 'a'.repeat(64),
      width: 800,
      height: 800
    });
    expect(uploadedMetadata.attributes).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          trait_type: 'Allowlist_batches'
        })
      ])
    );
  });

  it('trims dirty claim metadata before uploading JSON', async () => {
    const dirtyAttributes = buildMemesRawAttributes().map((attribute) => ({
      ...attribute,
      trait_type: ` ${attribute.trait_type} `,
      value:
        typeof attribute.value === 'string'
          ? ` ${attribute.value} `
          : attribute.value
    }));

    await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        name: ' The Loom ',
        description: '  Loom  description  ',
        external_url: ' https://6529.io/the-memes/519 ',
        claim_id: 519,
        attributes: JSON.stringify(dirtyAttributes)
      })
    );

    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.name).toBe('The Loom');
    expect(uploadedMetadata.description).toBe('Loom  description');
    expect(uploadedMetadata.external_url).toBe('https://6529.io/the-memes/519');
    expect(uploadedMetadata.attributes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          trait_type: 'Artist',
          value: 'awhurst'
        }),
        expect.objectContaining({
          trait_type: 'Gear',
          value: 'gold chain'
        })
      ])
    );
  });

  it('does not re-emit stored media resolver URLs on image reuse', async () => {
    uploadFileMock.mockReset();
    uploadFileMock.mockResolvedValueOnce({
      url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
    });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        image_location:
          'https://media.6529.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        image_details: JSON.stringify({
          bytes: 123,
          format: 'PNG',
          sha256:
            '2c8648d103e3dd7ad87660da0f126a1443b6d21ac1bd3ec000c5e24e2373a90c',
          width: 800,
          height: 800
        })
      })
    );

    expect(result.imageLocationUrl).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadFileMock).toHaveBeenCalledTimes(1);
    const metadataUploadBuffer = uploadFileMock.mock.calls[0]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.image).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadedMetadata.image_url).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
  });

  it('reuses checkpointed Arweave transactions when source hashes still match', async () => {
    uploadFileMock.mockReset();
    uploadFileMock.mockResolvedValueOnce({
      url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
    });
    fetchPublicUrlToBufferMock
      .mockResolvedValueOnce({
        buffer: Buffer.from('image-bytes'),
        contentType: 'image/png',
        finalUrl: 'https://cdn.example.com/image.png'
      })
      .mockResolvedValueOnce({
        buffer: Buffer.from('animation-bytes'),
        contentType: 'video/mp4',
        finalUrl: 'https://cdn.example.com/animation.mp4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        image_location: 'image-checkpoint-tx',
        image_details: JSON.stringify({
          bytes: 11,
          format: 'PNG',
          sha256:
            '2c8648d103e3dd7ad87660da0f126a1443b6d21ac1bd3ec000c5e24e2373a90c',
          width: 800,
          height: 800
        }),
        animation_url: 'https://cdn.example.com/animation.mp4',
        animation_location: 'animation-checkpoint-tx',
        animation_details: JSON.stringify({
          bytes: 15,
          codecs: ['avc1'],
          duration: 1,
          format: 'MP4',
          sha256:
            '79badeea50fb56bc902cf2704ad33da0a69421fdf81b9657066be4eef6014f51',
          width: 800,
          height: 800
        })
      })
    );

    expect(result.imageLocationUrl).toBe(
      'https://arweave.net/image-checkpoint-tx'
    );
    expect(result.animationLocationUrl).toBe(
      'https://arweave.net/animation-checkpoint-tx'
    );
    expect(uploadFileMock).toHaveBeenCalledTimes(1);
    expect(uploadFileMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      'application/json'
    );
  });

  it('stops publication when the image checkpoint cannot be persisted', async () => {
    const failure = new Error('checkpoint unavailable');
    const onImageUploaded = jest
      .fn<(_location: string) => Promise<void>>()
      .mockRejectedValue(failure);
    const onAnimationUploaded = jest.fn<(_location: string) => Promise<void>>();

    await expect(
      uploadMintingClaimToArweave(MEMES_CONTRACT, baseClaim(), {
        onImageUploaded,
        onAnimationUploaded
      })
    ).rejects.toBe(failure);

    expect(uploadFileMock).toHaveBeenCalledTimes(1);
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe('image/png');
    expect(onAnimationUploaded).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])(
    'checks ownership before publication phase %s',
    async (failedPhase) => {
      uploadFileMock.mockReset();
      fetchPublicUrlToBufferMock.mockReset();
      uploadFileMock.mockResolvedValue({
        url: 'https://arweave.net/checkpoint-tx'
      });
      fetchPublicUrlToBufferMock
        .mockResolvedValueOnce({
          buffer: Buffer.from('image-bytes'),
          contentType: 'image/png',
          finalUrl: 'https://cdn.example.com/image.png'
        })
        .mockResolvedValueOnce({
          buffer: Buffer.from('video-bytes'),
          contentType: 'video/mp4',
          finalUrl: 'https://cdn.example.com/animation.mp4'
        });
      let phase = 0;
      const failure = new Error('upload ownership lost');
      const beforePublish = jest
        .fn<() => Promise<void>>()
        .mockImplementation(async () => {
          phase += 1;
          if (phase === failedPhase) throw failure;
        });
      await expect(
        uploadMintingClaimToArweave(
          MEMES_CONTRACT,
          baseClaim({
            animation_url: 'https://cdn.example.com/animation.mp4',
            animation_details: JSON.stringify({
              bytes: 11,
              format: 'MP4',
              sha256: 'b'.repeat(64),
              width: 800,
              height: 800,
              duration: 1,
              codecs: ['avc1']
            })
          }),
          { beforePublish }
        )
      ).rejects.toBe(failure);
      expect(uploadFileMock).toHaveBeenCalledTimes(failedPhase - 1);
    }
  );

  it('reuses persisted media when metadata publication fails and is retried', async () => {
    const imageUrl = 'https://arweave.net/image-checkpoint-tx';
    const metadataUrl = 'https://arweave.net/metadata-retry-tx';
    const failure = new Error('metadata publication unavailable');
    uploadFileMock.mockReset();
    uploadFileMock
      .mockResolvedValueOnce({ url: imageUrl })
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ url: metadataUrl });
    const persisted = baseClaim({
      image_details: JSON.stringify({
        bytes: 11,
        format: 'PNG',
        sha256: createHash('sha256').update('image-bytes').digest('hex'),
        width: 800,
        height: 800
      })
    });
    const onImageUploaded = jest
      .fn<(_location: string) => Promise<void>>()
      .mockImplementation(async (location) => {
        persisted.image_location = location;
      });

    await expect(
      uploadMintingClaimToArweave(
        MEMES_CONTRACT,
        { ...persisted },
        {
          onImageUploaded
        }
      )
    ).rejects.toBe(failure);
    expect(persisted.image_location).toBe(imageUrl);

    await expect(
      uploadMintingClaimToArweave(
        MEMES_CONTRACT,
        { ...persisted },
        {
          onImageUploaded
        }
      )
    ).resolves.toEqual({
      imageLocationUrl: imageUrl,
      animationLocationUrl: null,
      metadataLocationUrl: metadataUrl
    });
    expect(uploadFileMock.mock.calls.map((call) => call[1])).toEqual([
      'image/png',
      'application/json',
      'application/json'
    ]);
    expect(uploadFileMock.mock.calls[1]?.[0]).toEqual(
      uploadFileMock.mock.calls[2]?.[0]
    );
  });

  it('uploads HTML MEMES metadata in object shape', async () => {
    uploadFileMock.mockReset();
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url: 'https://cdn.example.com/interactive.html',
        animation_details: JSON.stringify({
          format: 'HTML',
          ignored: 'drop-me'
        })
      })
    );

    expect(result.animationLocationUrl).toBeNull();
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(fetchPublicUrlToBufferMock).toHaveBeenCalledTimes(1);
    expect(
      fetchPublicUrlToBufferMock.mock.calls.some(
        ([url]) => url === 'https://cdn.example.com/interactive.html'
      )
    ).toBe(false);
    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.animation).toBeUndefined();
    expect(uploadedMetadata.animation_url).toBe(
      'https://cdn.example.com/interactive.html'
    );
    expect(uploadedMetadata.animation_details).toEqual({ format: 'HTML' });
  });

  it('copies html ipfs animation_url to animation_location as the original URL', async () => {
    uploadFileMock.mockReset();
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url:
          'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        animation_details: JSON.stringify({
          format: 'HTML'
        })
      })
    );

    expect(result.animationLocationUrl).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(fetchPublicUrlToBufferMock).toHaveBeenCalledTimes(1);
    expect(
      fetchPublicUrlToBufferMock.mock.calls.some(
        ([url]) =>
          url ===
          'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
      )
    ).toBe(false);

    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.animation).toBeUndefined();
    expect(uploadedMetadata.animation_url).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadedMetadata.animation_details).toEqual({ format: 'HTML' });
  });

  it('copies html media resolver animation_url to animation_location as native ipfs', async () => {
    uploadFileMock.mockReset();
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url:
          'https://media.6529.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        animation_details: JSON.stringify({
          format: 'HTML'
        })
      })
    );

    expect(result.animationLocationUrl).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(fetchPublicUrlToBufferMock).toHaveBeenCalledTimes(1);

    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.animation).toBeUndefined();
    expect(uploadedMetadata.animation_url).toBe(
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadedMetadata.animation_details).toEqual({ format: 'HTML' });
  });

  it.each([
    [
      'https://media.6529usercontent.com/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    ],
    [
      'https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.6529usercontent.com/index.html',
      'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/index.html'
    ],
    [
      'https://media.6529usercontent.com/arweave/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8',
      'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
    ],
    [
      'https://ipfs.6529.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      'https://ipfs.6529.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    ]
  ])(
    'stores html animation_url %s as %s',
    async (animationUrl, expectedLocation) => {
      uploadFileMock.mockReset();
      uploadFileMock
        .mockResolvedValueOnce({
          url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
        })
        .mockResolvedValueOnce({
          url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
        });

      const result = await uploadMintingClaimToArweave(
        MEMES_CONTRACT,
        baseClaim({
          animation_url: animationUrl,
          animation_details: JSON.stringify({
            format: 'HTML'
          })
        })
      );

      expect(result.animationLocationUrl).toBe(expectedLocation);
      const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
      const uploadedMetadata = JSON.parse(
        metadataUploadBuffer.toString('utf8')
      );
      expect(uploadedMetadata.animation_url).toBe(expectedLocation);
    }
  );

  it('copies html arweave animation_url to animation_location as an Arweave URL', async () => {
    uploadFileMock.mockReset();
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url:
          'https://arweave.net/oi6-rpj2c3ab4hizrwt5a1sumhjnyigmspbpx0icbj8',
        animation_details: JSON.stringify({
          format: 'HTML'
        })
      })
    );

    expect(result.animationLocationUrl).toBe(
      'https://arweave.net/oi6-rpj2c3ab4hizrwt5a1sumhjnyigmspbpx0icbj8'
    );
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(fetchPublicUrlToBufferMock).toHaveBeenCalledTimes(1);
    expect(
      fetchPublicUrlToBufferMock.mock.calls.some(
        ([url]) =>
          url ===
          'https://arweave.net/oi6-rpj2c3ab4hizrwt5a1sumhjnyigmspbpx0icbj8'
      )
    ).toBe(false);

    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.animation).toBeUndefined();
    expect(uploadedMetadata.animation_url).toBe(
      'https://arweave.net/oi6-rpj2c3ab4hizrwt5a1sumhjnyigmspbpx0icbj8'
    );
    expect(uploadedMetadata.animation_details).toEqual({ format: 'HTML' });
  });

  it('uploads non-html ipfs animation_url via gateway fetch', async () => {
    uploadFileMock.mockReset();
    fetchPublicUrlToBufferMock
      .mockResolvedValueOnce({
        buffer: Buffer.from('image-bytes'),
        contentType: 'image/png',
        finalUrl: 'https://cdn.example.com/image.png'
      })
      .mockResolvedValueOnce({
        buffer: Buffer.from('video-bytes'),
        contentType: 'application/octet-stream',
        finalUrl:
          'https://ipfs.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
      });
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url:
          'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        animation_details: JSON.stringify({
          bytes: 456,
          format: 'MP4',
          duration: 4,
          sha256: 'b'.repeat(64),
          width: 1000,
          height: 1000,
          codecs: ['avc1']
        })
      })
    );

    expect(result.animationLocationUrl).toBe(
      'https://arweave.net/OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc'
    );
    expect(fetchPublicUrlToBufferMock.mock.calls[1]?.[0]).toBe(
      'https://ipfs.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadFileMock).toHaveBeenNthCalledWith(
      2,
      Buffer.from('video-bytes'),
      'video/mp4'
    );

    const metadataUploadBuffer = uploadFileMock.mock.calls[2]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.animation).toBe(
      'https://arweave.net/OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc'
    );
    expect(uploadedMetadata.animation_url).toBe(
      'https://arweave.net/OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc'
    );
  });

  it('uploads non-html uppercase ipfs animation_url via gateway fetch', async () => {
    uploadFileMock.mockReset();
    fetchPublicUrlToBufferMock
      .mockResolvedValueOnce({
        buffer: Buffer.from('image-bytes'),
        contentType: 'image/png',
        finalUrl: 'https://cdn.example.com/image.png'
      })
      .mockResolvedValueOnce({
        buffer: Buffer.from('video-bytes'),
        contentType: 'application/octet-stream',
        finalUrl:
          'https://ipfs.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
      });
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    const result = await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url:
          'IPFS://IPFS/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        animation_details: JSON.stringify({
          bytes: 456,
          format: 'MP4',
          duration: 4,
          sha256: 'b'.repeat(64),
          width: 1000,
          height: 1000,
          codecs: ['avc1']
        })
      })
    );

    expect(result.animationLocationUrl).toBe(
      'https://arweave.net/OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc'
    );
    expect(fetchPublicUrlToBufferMock.mock.calls[1]?.[0]).toBe(
      'https://ipfs.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    );
    expect(uploadFileMock).toHaveBeenNthCalledWith(
      2,
      Buffer.from('video-bytes'),
      'video/mp4'
    );
  });

  it('fetches non-html bare arweave animation_url as an Arweave gateway URL', async () => {
    const arweaveTxId = 'OdpVtqurZU9P-uEAJ4BsDIjAduAufQ6_sJxTu6MNYHc';
    uploadFileMock.mockReset();
    fetchPublicUrlToBufferMock
      .mockResolvedValueOnce({
        buffer: Buffer.from('image-bytes'),
        contentType: 'image/png',
        finalUrl: 'https://cdn.example.com/image.png'
      })
      .mockResolvedValueOnce({
        buffer: Buffer.from('video-bytes'),
        contentType: 'video/mp4',
        finalUrl: `https://arweave.net/${arweaveTxId}`
      });
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: `https://arweave.net/${arweaveTxId}`
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url: arweaveTxId,
        animation_details: JSON.stringify({
          bytes: 456,
          format: 'MP4',
          duration: 4,
          sha256: 'b'.repeat(64),
          width: 1000,
          height: 1000,
          codecs: ['avc1']
        })
      })
    );

    expect(fetchPublicUrlToBufferMock.mock.calls[1]?.[0]).toBe(
      `https://arweave.net/${arweaveTxId}`
    );
  });

  it('uploads GLB MEMES metadata in the expected object shape', async () => {
    uploadFileMock.mockReset();
    fetchPublicUrlToBufferMock.mockResolvedValue({
      buffer: validGlb(),
      contentType: 'model/gltf-binary',
      finalUrl: 'https://cdn.example.com/model.glb'
    });
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/4nB40b2aSkEM2w69cZIK9YHyg4Zy80iTA6fcwJwZk6w'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    await uploadMintingClaimToArweave(
      MEMES_CONTRACT,
      baseClaim({
        animation_url: 'https://cdn.example.com/model.glb',
        animation_details: JSON.stringify({
          bytes: 8133420,
          format: 'GLB',
          sha256: 'b'.repeat(64),
          ignored: 'drop-me'
        })
      })
    );

    const metadataUploadBuffer = uploadFileMock.mock.calls[2]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.animation).toBe(
      'https://arweave.net/4nB40b2aSkEM2w69cZIK9YHyg4Zy80iTA6fcwJwZk6w'
    );
    expect(uploadedMetadata.animation_url).toBe(
      'https://arweave.net/4nB40b2aSkEM2w69cZIK9YHyg4Zy80iTA6fcwJwZk6w'
    );
    expect(uploadedMetadata.animation_details).toEqual({
      bytes: 8133420,
      format: 'GLB',
      sha256: 'b'.repeat(64)
    });
  });

  it.each([null, 'https://arweave.net/existing-animation'])(
    'rejects invalid GLB before animation publication or checkpoint reuse (%s)',
    async (animationLocation) => {
      const buffer = Buffer.from('renamed text pretending to be a GLB');
      fetchPublicUrlToBufferMock.mockResolvedValue({
        buffer,
        contentType: 'model/gltf-binary',
        finalUrl: 'https://cdn.example.com/art.glb'
      });
      const onImageUploaded = jest
        .fn<(_location: string) => Promise<void>>()
        .mockResolvedValue(undefined);
      await expect(
        uploadMintingClaimToArweave(
          MEMES_CONTRACT,
          baseClaim({
            animation_url: 'https://cdn.example.com/art.glb',
            animation_location: animationLocation,
            animation_details: JSON.stringify({
              bytes: buffer.length,
              format: 'GLB',
              sha256: createHash('sha256').update(buffer).digest('hex')
            })
          }),
          { onImageUploaded }
        )
      ).rejects.toThrow(BadRequestException);
      expect(onImageUploaded).toHaveBeenCalledTimes(1);
      expect(uploadFileMock).toHaveBeenCalledTimes(1);
      expect(uploadFileMock.mock.calls[0]?.[1]).toBe('image/png');
    }
  );

  it('preserves non-MEMES metadata shape', async () => {
    uploadFileMock.mockReset();
    uploadFileMock
      .mockResolvedValueOnce({
        url: 'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
      })
      .mockResolvedValueOnce({
        url: 'https://arweave.net/_MSzxiISR3AgFJqhzBoAbCtFGMglSqRmZi5NTgZLfL4'
      });

    await uploadMintingClaimToArweave(
      GRADIENT_CONTRACT,
      baseClaim({
        contract: GRADIENT_CONTRACT,
        attributes: JSON.stringify([
          ...buildMemesRawAttributes(),
          {
            trait_type: 'Allowlist_batches',
            value: 'keep-me'
          }
        ]),
        image_details: JSON.stringify({
          bytes: 123,
          format: 'PNG',
          sha256: 'a'.repeat(64),
          width: 800,
          height: 800,
          ignored: 'keep-me'
        }),
        animation_url: 'https://cdn.example.com/interactive.html',
        animation_details: JSON.stringify({
          format: 'HTML',
          ignored: 'keep-me'
        })
      })
    );

    const metadataUploadBuffer = uploadFileMock.mock.calls[1]?.[0] as Buffer;
    const uploadedMetadata = JSON.parse(metadataUploadBuffer.toString('utf8'));

    expect(uploadedMetadata.attributes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          trait_type: 'Allowlist_batches',
          value: 'keep-me'
        })
      ])
    );
    expect(uploadedMetadata.image_details).toEqual({
      bytes: 123,
      format: 'PNG',
      sha256: 'a'.repeat(64),
      width: 800,
      height: 800
    });
    expect(uploadedMetadata.animation).toBeUndefined();
    expect(uploadedMetadata.animation_url).toBe(
      'https://cdn.example.com/interactive.html'
    );
    expect(uploadedMetadata.animation_details).toEqual({ format: 'HTML' });
  });

  it.each([
    'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    'https://arweave.net/OI6-rpJ2C3Ab4HiZRWt5A1SumhjnYigmSPBPX0ICBj8'
  ])(
    'preserves external-link reuse when recovery is enabled: %s',
    async (animationUrl) => {
      const publisher = jest.fn(async (kind: string) => ({
        url: `https://arweave.net/${kind}-transaction`
      }));
      const result = await uploadMintingClaimToArweave(
        MEMES_CONTRACT,
        baseClaim({
          animation_url: animationUrl,
          animation_details: JSON.stringify({ format: 'HTML' })
        }),
        { publishFile: publisher }
      );
      expect(result.animationLocationUrl).toBe(animationUrl);
      expect(publisher.mock.calls.map((call) => call[0])).toEqual([
        'image',
        'metadata'
      ]);
      expect(fetchPublicUrlToBufferMock).toHaveBeenCalledTimes(1);
      expect(uploadFileMock).not.toHaveBeenCalled();
    }
  );

  it('keeps the original signed metadata after a deadline but refuses a changed resolved meme mapping', async () => {
    const claim = baseClaim();
    let durable = restoreClaimUploadState(null, claimUploadInputHash(claim));
    const persist = async (state: ClaimUploadRecoveryState) => {
      durable = structuredClone(state);
    };
    const transport = jest.mocked(
      arweaveFileUploader.uploadFileWithTransactionId
    );
    transport.mockReset();
    transport.mockImplementation(async (_bytes, type, hooks) => {
      const id = (type === 'application/json' ? 'm' : 'i').repeat(43);
      await hooks!.onState(
        {
          transaction: { id },
          data_base64: '',
          chunkIndex: type === 'application/json' ? 0 : 1,
          txPosted: true,
          lastRequestTimeEnd: 0,
          lastResponseStatus: 200,
          lastResponseError: ''
        },
        { signal: new AbortController().signal }
      );
      if (type === 'application/json')
        throw new ClaimUploadYieldError('deadline handoff');
      return { url: `https://arweave.net/${id}`, transaction_id: id };
    });
    const recovery = new ClaimMediaUploadRecovery(
      durable,
      persist,
      new AbortController().signal
    );
    await recovery.begin();
    await expect(
      uploadMintingClaimToArweave(MEMES_CONTRACT, claim, {
        publishFile: recovery.publishFile
      })
    ).rejects.toBeInstanceOf(ClaimUploadYieldError);
    expect(durable.files.metadata!.upload!.transaction.id).toBe('m'.repeat(43));
    const frozen = durable.files.metadata!.metadataBytes;
    fetchMemeIdByMemeNameMock.mockResolvedValueOnce(10);
    const resumed = new ClaimMediaUploadRecovery(
      restoreClaimUploadState(durable, claimUploadInputHash(claim)),
      persist,
      new AbortController().signal
    );
    await resumed.begin();
    await expect(
      uploadMintingClaimToArweave(MEMES_CONTRACT, claim, {
        publishFile: resumed.publishFile
      })
    ).rejects.toThrow('source identity changed');
    expect(
      transport.mock.calls.filter((call) => call[1] === 'application/json')
    ).toHaveLength(1);
    expect(durable.files.metadata!.metadataBytes).toBe(frozen);
  });
});
