import { IpfsAddPinner } from '@/identity-content/ipfs-add-pinner';
import * as services from '@/identity-content/content-services';
import {
  AddIdentityContentBlockRequest,
  GetIdentityContentBlocksRequest,
  RemoveIdentityContentBlockRequest,
  UploadIdentityContentDocumentRequest,
  UploadIdentityContentImageRequest
} from '@/api/generated/routes/operations';
import { getAuthenticationContext } from '@/api/auth/auth';
import { cidHex } from '@/chain-gateway/chain-gateway.client';
import { assertModerationDeveloper } from '@/content-moderation/moderation-developer-access';
import {
  ApiCompliantException,
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { identityContentDb } from '@/identity-content/identity-content.db';
import { rawCidOf } from '@/identity-content/raw-cid';
import { identifyingPng } from '@/media/metadata-strip/fixtures/identifying-image-fixtures';
import { stripMetadataLosslessly } from '@/media/metadata-strip/lossless-metadata-strip';
import { encodeTestProfileDoc } from '@/tests/fixtures/profile-cms-chain.fixture';
import {
  handleAddIdentityContentBlock,
  handleGetIdentityContentBlocks,
  handleGetIdentityContentCapabilities,
  handleGetIdentityContentDenylist,
  handleGetIdentityContentImage,
  handleRemoveIdentityContentBlock,
  handleUploadIdentityContentDocument,
  handleUploadIdentityContentImage,
  respond
} from './identity-content.handlers';

// Made-up profiles.
const UPLOADER = 'profile-made-up-7';
const MODERATOR = 'profile-made-up-8';
const PRINCIPAL = `0x${'c3'.repeat(32)}`;

const mockIsProxy = jest.fn(() => false);
const mockActingAs = jest.fn((): string | null => UPLOADER);

jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(async () => ({
    isUserFullyAuthenticated: () => true,
    isAuthenticatedAsProxy: mockIsProxy,
    getActingAsId: mockActingAs
  }))
}));
jest.mock('@/content-moderation/moderation-developer-access', () => ({
  assertModerationDeveloper: jest.fn()
}));
jest.mock('@/profiles/abusiveness-check.service', () => ({
  abusivenessCheckService: { checkBio: jest.fn() }
}));
jest.mock('@/profiles/profiles.db', () => ({
  profilesDb: { getProfileById: jest.fn() }
}));
jest.mock('@/time', () => ({ Timer: { getFromRequest: jest.fn() } }));
jest.mock('@/identity-content/identity-content.db', () => ({
  identityContentDb: {
    activeBlocks: jest.fn(),
    blockSequence: jest.fn(async () => 1),
    blockedOf: jest.fn(),
    countUploadsSince: jest.fn(),
    recordUpload: jest.fn(),
    markUploadPinned: jest.fn(),
    passedUpload: jest.fn(),
    principalOfProfile: jest.fn(),
    listBlocks: jest.fn(),
    findBlock: jest.fn(),
    addBlock: jest.fn(),
    removeBlock: jest.fn()
  }
}));

const db = identityContentDb as unknown as Record<string, jest.Mock>;
const assertModerator = assertModerationDeveloper as jest.Mock;

function request<T>(
  parts: { body?: unknown; params?: unknown; query?: unknown } = {}
): T {
  const res = { setHeader: jest.fn(), status: jest.fn() };
  return { query: {}, params: {}, ...parts, res } as unknown as T;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

function statusOf(error: unknown): number {
  return (error as ApiCompliantException).getStatusCode();
}

let clean: Buffer;
const fetchSpy = jest.fn();
const realFetch = global.fetch;

beforeAll(async () => {
  clean = stripMetadataLosslessly(await identifyingPng(), 'png').output;
  global.fetch = fetchSpy as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = realFetch;
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.FEATURE_IDENTITY_CONTENT_API = 'true';
  process.env.IPFS_API_ENDPOINT = 'https://ipfs-api.example.test';
  mockIsProxy.mockReturnValue(false);
  mockActingAs.mockReturnValue(UPLOADER);
  db.blockedOf.mockResolvedValue(new Set());
  db.countUploadsSince.mockResolvedValue(0);
  db.recordUpload.mockResolvedValue(undefined);
  assertModerator.mockResolvedValue(MODERATOR);
});

afterEach(() => {
  delete process.env.FEATURE_IDENTITY_CONTENT_API;
  delete process.env.IPFS_API_ENDPOINT;
});

function imageRequest(bytes: Buffer, contentType = 'image/png') {
  return request<UploadIdentityContentImageRequest>({
    body: { content_type: contentType, data: bytes.toString('base64') }
  });
}

describe('identity content uploads', () => {
  it('answers 503 and touches nothing while the routes are off', async () => {
    delete process.env.FEATURE_IDENTITY_CONTENT_API;

    const error = await rejection(
      handleUploadIdentityContentImage(imageRequest(clean))
    );

    expect(statusOf(error)).toBe(503);
    expect((error as CustomApiCompliantException).code).toBe(
      'IDENTITY_CONTENT_OFF'
    );
    expect(getAuthenticationContext).not.toHaveBeenCalled();
    expect(db.recordUpload).not.toHaveBeenCalled();
  });

  it('fails closed: a clean picture is recorded, answered 503 and never stored', async () => {
    const error = await rejection(
      handleUploadIdentityContentImage(imageRequest(clean))
    );

    expect(statusOf(error)).toBe(503);
    expect((error as CustomApiCompliantException).code).toBe(
      'SCREENING_UNAVAILABLE'
    );
    expect(JSON.stringify(error)).not.toContain(rawCidOf(clean));
    expect(db.recordUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        cid: rawCidOf(clean),
        profile_id: UPLOADER,
        verdict: 'unavailable',
        pinned_at: null
      })
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed for a document of the uploader too', async () => {
    db.principalOfProfile.mockResolvedValue(PRINCIPAL);
    const bytes = encodeTestProfileDoc({
      principal: PRINCIPAL,
      version: 1,
      fields: { bio: 'Made-up about text.' }
    });

    const error = await rejection(
      handleUploadIdentityContentDocument(
        request<UploadIdentityContentDocumentRequest>({
          body: { data: bytes.toString('base64') }
        })
      )
    );

    expect(statusOf(error)).toBe(503);
    expect(db.principalOfProfile).toHaveBeenCalledWith(UPLOADER);
    expect(db.recordUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'profile_doc',
        cid: rawCidOf(bytes),
        verdict: 'unavailable'
      })
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a document for another identity before screening', async () => {
    db.principalOfProfile.mockResolvedValue(null);
    const error = await rejection(
      handleUploadIdentityContentDocument(
        request<UploadIdentityContentDocumentRequest>({
          body: {
            data: encodeTestProfileDoc({
              principal: PRINCIPAL,
              version: 1,
              fields: {}
            }).toString('base64')
          }
        })
      )
    );
    expect(statusOf(error)).toBe(422);
    expect((error as CustomApiCompliantException).code).toBe(
      'NOT_YOUR_IDENTITY'
    );
    expect(db.recordUpload).not.toHaveBeenCalled();
  });

  it('refuses a proxy and a caller without a profile', async () => {
    mockIsProxy.mockReturnValue(true);
    expect(
      await rejection(handleUploadIdentityContentImage(imageRequest(clean)))
    ).toBeInstanceOf(ForbiddenException);

    mockIsProxy.mockReturnValue(false);
    mockActingAs.mockReturnValue(null);
    expect(
      await rejection(handleUploadIdentityContentImage(imageRequest(clean)))
    ).toBeInstanceOf(ForbiddenException);
    expect(db.recordUpload).not.toHaveBeenCalled();
  });

  it('refuses a body that is not base64 or names another type', async () => {
    const notBase64 = request<UploadIdentityContentImageRequest>({
      body: { content_type: 'image/png', data: '%%%' }
    });
    expect(
      await rejection(handleUploadIdentityContentImage(notBase64))
    ).toBeInstanceOf(BadRequestException);

    const svg = imageRequest(Buffer.from('<svg/>'), 'image/svg+xml');
    expect(
      await rejection(handleUploadIdentityContentImage(svg))
    ).toBeInstanceOf(BadRequestException);
    expect(db.recordUpload).not.toHaveBeenCalled();
  });

  it('answers an intake refusal with its status, code and details', async () => {
    const error = await rejection(
      handleUploadIdentityContentImage(imageRequest(await identifyingPng()))
    );
    expect(statusOf(error)).toBe(400);
    expect((error as CustomApiCompliantException).code).toBe('METADATA');
    expect((error as CustomApiCompliantException).details?.blocks).toEqual(
      expect.any(String)
    );
  });
});

describe('respond', () => {
  it('answers stored content with 200 and held content with 202 and no CID', () => {
    const stored = request<UploadIdentityContentImageRequest>();
    expect(
      respond(stored, {
        status: 200,
        body: {
          status: 'stored',
          cid: 'bafkreiexample',
          size: 3,
          content_type: 'image/png'
        }
      })
    ).toEqual({
      status: 'stored',
      cid: 'bafkreiexample',
      size: 3,
      content_type: 'image/png'
    });
    expect(stored.res!.status).not.toHaveBeenCalled();

    const held = request<UploadIdentityContentImageRequest>();
    expect(respond(held, { status: 202, body: { status: 'held' } })).toEqual({
      status: 'held'
    });
    expect(held.res!.status).toHaveBeenCalledWith(202);
  });

  it('throws the rest as API errors', () => {
    const req = request<UploadIdentityContentDocumentRequest>();
    let error: unknown;
    try {
      respond(req, {
        status: 422,
        body: { error: 'unscreened_image', keys: ['avatar', 'banner1'] }
      });
    } catch (e) {
      error = e;
    }
    expect(statusOf(error)).toBe(422);
    expect((error as CustomApiCompliantException).code).toBe(
      'UNSCREENED_IMAGE'
    );
    expect((error as CustomApiCompliantException).details).toEqual({
      keys: 'avatar,banner1'
    });
  });
});

describe('identity content block list', () => {
  const CID = rawCidOf(Buffer.from('made-up blocked content'));
  const row = {
    cid: CID,
    reason: 'abuse',
    note: 'made-up note',
    added_by: MODERATOR,
    added_at: '1800000000000',
    removed_by: null,
    removed_at: null
  };

  it('is for moderators only', async () => {
    assertModerator.mockRejectedValue(new ForbiddenException('no'));
    expect(
      await rejection(
        handleGetIdentityContentBlocks(
          request<GetIdentityContentBlocksRequest>()
        )
      )
    ).toBeInstanceOf(ForbiddenException);
    expect(db.listBlocks).not.toHaveBeenCalled();
  });

  it('lists entries with numeric times', async () => {
    db.listBlocks.mockResolvedValue([row]);
    await expect(
      handleGetIdentityContentBlocks(request<GetIdentityContentBlocksRequest>())
    ).resolves.toEqual([{ ...row, added_at: 1_800_000_000_000 }]);
  });

  it('adds a raw CID given as chain hex, by the moderator', async () => {
    db.addBlock.mockResolvedValue(true);
    db.findBlock.mockResolvedValue(row);
    const hex = cidHex(CID);
    expect(hex).toMatch(/^0x01551220[0-9a-f]{64}$/);

    await handleAddIdentityContentBlock(
      request<AddIdentityContentBlockRequest>({
        body: { cid: hex, reason: 'abuse', note: '' }
      })
    );

    expect(db.addBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        cid: CID,
        reason: 'abuse',
        note: null,
        added_by: MODERATOR
      })
    );
  });

  it('refuses another kind of CID, a bad reason, and a CID on the list', async () => {
    const v0 = request<AddIdentityContentBlockRequest>({
      body: {
        cid: 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
        reason: 'abuse'
      }
    });
    expect(await rejection(handleAddIdentityContentBlock(v0))).toBeInstanceOf(
      BadRequestException
    );
    const badReason = request<AddIdentityContentBlockRequest>({
      body: { cid: CID, reason: 'Not A Code' }
    });
    expect(
      await rejection(handleAddIdentityContentBlock(badReason))
    ).toBeInstanceOf(BadRequestException);
    expect(db.addBlock).not.toHaveBeenCalled();

    db.addBlock.mockResolvedValue(false);
    const again = await rejection(
      handleAddIdentityContentBlock(
        request<AddIdentityContentBlockRequest>({
          body: { cid: CID, reason: 'abuse' }
        })
      )
    );
    expect(statusOf(again)).toBe(409);
  });

  it('takes a CID off the list, and answers 404 when it was not on it', async () => {
    db.removeBlock.mockResolvedValue(true);
    db.findBlock.mockResolvedValue({
      ...row,
      removed_by: MODERATOR,
      removed_at: '1800000001000'
    });
    await expect(
      handleRemoveIdentityContentBlock(
        request<RemoveIdentityContentBlockRequest>({ params: { cid: CID } })
      )
    ).resolves.toMatchObject({
      removed_by: MODERATOR,
      removed_at: 1_800_000_001_000
    });
    expect(db.removeBlock).toHaveBeenCalledWith(
      CID,
      MODERATOR,
      expect.any(Number)
    );

    db.removeBlock.mockResolvedValue(false);
    expect(
      await rejection(
        handleRemoveIdentityContentBlock(
          request<RemoveIdentityContentBlockRequest>({ params: { cid: CID } })
        )
      )
    ).toBeInstanceOf(NotFoundException);
  });
});

describe('public identity content', () => {
  afterEach(() => {
    delete process.env.FEATURE_IDENTITY_CONTENT_DENYLIST;
    delete process.env.IDENTITY_CONTENT_IMAGE_GATEWAY;
  });

  it('advertises no uploads when the screening service is not configured', async () => {
    expect(await handleGetIdentityContentCapabilities(request())).toEqual({
      images: false,
      documents: false
    });
  });

  it('does not publish block details or bytes while off', async () => {
    const res = {
      setHeader: jest.fn()
    } as unknown as import('express').Response;
    expect(
      statusOf(
        await rejection(handleGetIdentityContentDenylist(request(), res))
      )
    ).toBe(503);
    expect(
      statusOf(await rejection(handleGetIdentityContentImage(request())))
    ).toBe(503);
    expect(db.activeBlocks).not.toHaveBeenCalled();
    expect(db.blockedOf).not.toHaveBeenCalled();
  });

  it('pins only decoded synthetic image bytes without a historical watcher', async () => {
    process.env.FEATURE_IDENTITY_CONTENT_DENYLIST = 'true';
    process.env.FEATURE_IDENTITY_CONTENT_UPLOADS = 'true';
    const cid = rawCidOf(clean);
    const pin = jest
      .spyOn(IpfsAddPinner.prototype, 'pin')
      .mockResolvedValue([{ cid, status: 'pinned' }]);
    try {
      const answer = await handleUploadIdentityContentImage(
        imageRequest(clean)
      );
      expect(answer).toMatchObject({
        status: 'stored',
        cid,
        size: clean.length
      });
      expect(pin).toHaveBeenCalledWith([{ cid, bytes: clean }]);
      expect(db.markUploadPinned).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.FEATURE_IDENTITY_CONTENT_UPLOADS;
      pin.mockRestore();
    }
  });

  it('serves the initial empty list and refreshes it after moderation', async () => {
    process.env.FEATURE_IDENTITY_CONTENT_DENYLIST = 'true';
    db.activeBlocks.mockResolvedValue([]);
    const send = jest.fn();
    const res = {
      setHeader: jest.fn(),
      type: () => ({ send })
    } as unknown as import('express').Response<string>;
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      await handleGetIdentityContentDenylist(request(), res);
      expect(send).toHaveBeenCalledWith(
        'version: 1\nname: 6529\nsequence: 1\n---\n'
      );
      now.mockReturnValue(17000);
      db.activeBlocks.mockResolvedValue([{ cid: rawCidOf(clean) }]);
      db.blockSequence.mockResolvedValueOnce(2000);
      await handleGetIdentityContentDenylist(request(), res);
      expect(send.mock.calls[1][0]).toContain('sequence: 2000');
      expect(send.mock.calls[1][0]).toContain('//');
    } finally {
      now.mockRestore();
    }
  });

  it('serves verified bytes only while the image remains available', async () => {
    process.env.FEATURE_IDENTITY_CONTENT_DENYLIST = 'true';
    const cid = rawCidOf(clean);
    const read = () =>
      handleGetIdentityContentImage(
        request({ params: { cid }, query: { format: 'base64' } })
      );
    const gateway = jest
      .spyOn(services, 'readPinnedImage')
      .mockResolvedValueOnce(null)
      .mockResolvedValue(clean);
    db.passedUpload.mockResolvedValue(true);
    try {
      expect(statusOf(await rejection(read()))).toBe(503);
      db.blockedOf
        .mockResolvedValueOnce(new Set())
        .mockResolvedValueOnce(new Set([cid]));
      expect(statusOf(await rejection(read()))).toBe(451);
      expect(await read()).toEqual({ data: clean.toString('base64') });
    } finally {
      gateway.mockRestore();
    }
  });

  it('publishes only double hashes', async () => {
    process.env.FEATURE_IDENTITY_CONTENT_DENYLIST = 'true';
    db.activeBlocks.mockResolvedValue([
      { cid: rawCidOf(clean), note: 'not-for-publication' }
    ]);
    const send = jest.fn();
    const res = {
      setHeader: jest.fn(),
      type: () => ({ send })
    } as unknown as import('express').Response<string>;
    await handleGetIdentityContentDenylist(request(), res);
    const list = send.mock.calls[0][0];
    expect(list).toContain('//');
    expect(list).not.toContain('not-for-publication');
    expect(list).not.toContain(rawCidOf(clean));
  });

  it('rejects blocked and unscreened CIDs before a store lookup', async () => {
    process.env.FEATURE_IDENTITY_CONTENT_DENYLIST = 'true';
    process.env.IDENTITY_CONTENT_IMAGE_GATEWAY = 'https://read.example.test';
    const cid = rawCidOf(clean);
    const read = () =>
      handleGetIdentityContentImage(
        request({ params: { cid }, query: { format: 'base64' } })
      );
    db.blockedOf.mockResolvedValueOnce(new Set([cid]));
    expect(statusOf(await rejection(read()))).toBe(451);
    db.passedUpload.mockResolvedValue(false);
    expect(statusOf(await rejection(read()))).toBe(404);
  });
});
