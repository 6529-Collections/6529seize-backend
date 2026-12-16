import fetch from 'node-fetch';
import {
  readPinnedImage,
  screeningGate,
  uploadCapabilities
} from './content-services';
import { rawCidOf } from './raw-cid';

jest.mock('node-fetch', () => jest.fn());
const http = jest.mocked(fetch);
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
  http.mockReset();
  process.env = {
    ...original,
    FEATURE_IDENTITY_CONTENT_API: 'true',
    FEATURE_IDENTITY_CONTENT_PINNING: 'true',
    FEATURE_IDENTITY_CONTENT_DENYLIST: 'true',
    FEATURE_IDENTITY_CONTENT_UPLOADS: 'true',
    IPFS_API_ENDPOINT: endpoint,
    IDENTITY_CONTENT_IMAGE_GATEWAY: 'https://read.example.test',
    IDENTITY_CONTENT_SCREENING_URL: 'https://screen.example.test/check',
    IDENTITY_CONTENT_SCREENING_TOKEN: 'mock-test-value'
  };
});
afterEach(() => {
  process.env = original;
});

it.each([
  'FEATURE_IDENTITY_CONTENT_API',
  'FEATURE_IDENTITY_CONTENT_PINNING',
  'FEATURE_IDENTITY_CONTENT_DENYLIST',
  'FEATURE_IDENTITY_CONTENT_UPLOADS',
  'IPFS_API_ENDPOINT',
  'IDENTITY_CONTENT_IMAGE_GATEWAY',
  'IDENTITY_CONTENT_SCREENING_URL',
  'IDENTITY_CONTENT_SCREENING_TOKEN'
])('stays closed without %s', async (key) => {
  delete process.env[key];
  expect(uploadCapabilities()).toEqual({ images: false, documents: false });
  expect((await screeningGate().screen(request)).verdict).toBe('unavailable');
  expect(http).not.toHaveBeenCalled();
});

it('accepts an exact provider pass without sending the site profile ID', async () => {
  http.mockResolvedValue({
    status: 200,
    json: async () => ({ verdict: 'pass', cid: request.cid, kind: 'image' })
  } as import('node-fetch').Response);
  expect(uploadCapabilities()).toEqual({ images: true, documents: true });
  expect((await screeningGate().screen(request)).verdict).toBe('pass');
  expect(http).toHaveBeenCalledWith(
    process.env.IDENTITY_CONTENT_SCREENING_URL,
    expect.objectContaining({ method: 'POST', redirect: 'error', body: bytes })
  );
  expect(JSON.stringify(http.mock.calls)).not.toContain(request.profileId);
});

it.each([
  { cid: 'different', kind: 'image' },
  { cid: request.cid, kind: 'profile_doc' },
  {},
  null
])('does not accept a mismatched answer %p', async (answer) => {
  http.mockResolvedValue({
    status: 200,
    json: async () => answer && { ...answer, verdict: 'pass' }
  } as import('node-fetch').Response);
  expect((await screeningGate().screen(request)).verdict).toBe('unavailable');
});

it('does not accept an upstream error or insecure screening endpoint', async () => {
  http.mockRejectedValue(new Error('unavailable'));
  expect((await screeningGate().screen(request)).verdict).toBe('unavailable');
  process.env.IDENTITY_CONTENT_SCREENING_URL = 'http://screen.example.test';
  expect(uploadCapabilities().images).toBe(false);
});

it('only returns bytes matching the requested raw CID', async () => {
  http.mockResolvedValue({
    status: 200,
    buffer: async () => bytes
  } as import('node-fetch').Response);
  expect(await readPinnedImage(endpoint, request.cid)).toEqual(bytes);
  expect(
    await readPinnedImage(endpoint, rawCidOf(Buffer.from('other')))
  ).toBeNull();
});
