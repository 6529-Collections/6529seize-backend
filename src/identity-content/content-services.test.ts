import sharp from 'sharp';
import { encodeTestProfileDoc } from '@/tests/fixtures/profile-cms-chain.fixture';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
jest.mock('@/profiles/abusiveness-check.service', () => ({
  abusivenessCheckService: { checkBio: jest.fn() }
}));
jest.mock('@/profiles/profiles.db', () => ({
  profilesDb: { getProfileById: async () => ({ handle: 'madeup' }) }
}));
import {
  readPinnedImage,
  screeningGate,
  uploadCapabilities
} from './content-services';
import { MAX_IMAGE_BYTES, rawCidOf } from './raw-cid';

let http: jest.SpiedFunction<typeof fetch>;
const endpoint = 'https://store.example.test';
const bytes = Buffer.from('test-image');
const request = {
  kind: 'image',
  cid: rawCidOf(bytes),
  bytes,
  profileId: 'made-up',
  contentType: 'image/png'
} as const;
const original = process.env;

beforeEach(() => {
  http = jest.spyOn(globalThis, 'fetch').mockReset();
  process.env = {
    ...original,
    FEATURE_IDENTITY_CONTENT_API: 'true',
    FEATURE_IDENTITY_CONTENT_DENYLIST: 'true',
    FEATURE_IDENTITY_CONTENT_UPLOADS: 'true',
    IPFS_API_ENDPOINT: endpoint
  };
});
afterEach(() => {
  http.mockRestore();
  process.env = original;
});

it.each([
  'FEATURE_IDENTITY_CONTENT_API',
  'FEATURE_IDENTITY_CONTENT_DENYLIST',
  'FEATURE_IDENTITY_CONTENT_UPLOADS',
  'IPFS_API_ENDPOINT'
])('stays closed without %s', async (key) => {
  delete process.env[key];
  expect(uploadCapabilities()).toEqual({ images: false, documents: false });
  expect((await screeningGate().screen(request)).verdict).toBe('unavailable');
});

it('requires an exact format match and complete decode of each supported image format', async () => {
  const gate = screeningGate();
  expect(uploadCapabilities()).toEqual({ images: true, documents: true });
  for (const format of ['png', 'jpeg', 'webp', 'gif'] as const) {
    const buffer = await sharp({
      create: { width: 24, height: 12, channels: 3, background: 'red' }
    })
      .toFormat(format)
      .toBuffer();
    const input = {
      ...request,
      bytes: buffer,
      cid: rawCidOf(buffer),
      contentType: 'image/' + format
    };
    expect((await gate.screen(input)).verdict).toBe('pass');
    expect(
      (await gate.screen({ ...input, bytes: buffer.subarray(0, 10) })).verdict
    ).toBe('refuse');
    expect(
      (await gate.screen({ ...input, contentType: 'image/other' })).verdict
    ).toBe('refuse');
  }
});

it('checks the bio of the signed profile against existing moderation', async () => {
  const bytes = encodeTestProfileDoc({
    principal: '0x' + 'fa'.repeat(32),
    version: 1,
    fields: { bio: 'Sample bio', avatar: request.cid }
  });
  const input = {
    ...request,
    bytes,
    kind: 'profile_doc' as const,
    cid: rawCidOf(bytes)
  };
  const check = abusivenessCheckService.checkBio as jest.Mock;
  check
    .mockResolvedValueOnce({ status: 'DISALLOWED' })
    .mockResolvedValueOnce({ status: 'ALLOWED' });
  expect((await screeningGate().screen(input)).verdict).toBe('refuse');
  expect((await screeningGate().screen(input)).verdict).toBe('pass');
  expect(check).toHaveBeenCalledWith(
    expect.objectContaining({
      text: 'Sample bio',
      profile_id: request.profileId
    })
  );
  expect(http).not.toHaveBeenCalled();
});

it('only returns bytes matching the requested raw CID', async () => {
  http.mockImplementation(async () => new Response(Uint8Array.from(bytes)));
  expect(await readPinnedImage(endpoint, request.cid)).toEqual(bytes);
  expect(await readPinnedImage(endpoint, request.cid)).toEqual(bytes);
  expect(http).toHaveBeenCalledTimes(1);
  expect(
    await readPinnedImage(endpoint, rawCidOf(Buffer.from('other')))
  ).toBeNull();
});

it('accepts the full limit and refuses excess bytes', async () => {
  const allowed = new Uint8Array(MAX_IMAGE_BYTES);
  const tooLarge = new Uint8Array(MAX_IMAGE_BYTES + 1);
  http.mockResolvedValueOnce(new Response(allowed));
  const result = await readPinnedImage(endpoint, rawCidOf(allowed));
  expect(result?.equals(allowed)).toBe(true);
  http.mockResolvedValueOnce(new Response(tooLarge));
  await expect(
    readPinnedImage(endpoint, rawCidOf(tooLarge))
  ).resolves.toBeNull();
});

it('disposes of errors without caching them and keeps the existing request contract', async () => {
  const raw = Buffer.from('unavailable thumbnail');
  const cid = rawCidOf(raw);
  const response = new Response('busy', { status: 503 });
  http
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(Uint8Array.from(raw)));
  const timeout = jest.spyOn(AbortSignal, 'timeout');
  try {
    await expect(readPinnedImage(endpoint, cid)).resolves.toBeNull();
    expect(response.bodyUsed).toBe(true);
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(http).toHaveBeenCalledWith(
      endpoint + '/ipfs/' + cid + '?format=raw',
      {
        method: 'GET',
        headers: { Accept: 'application/vnd.ipld.raw' },
        redirect: 'error',
        signal: expect.any(AbortSignal)
      }
    );
    await expect(readPinnedImage(endpoint, cid)).resolves.toEqual(raw);
    expect(http).toHaveBeenCalledTimes(2);
  } finally {
    timeout.mockRestore();
  }
});
