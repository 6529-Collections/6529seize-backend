import { createHash } from 'node:crypto';
import { AbiCoder } from 'ethers';
import axios from 'axios';
import { NFT } from '@/entities/INFT';
import { MEMES_CONTRACT, GRADIENT_CONTRACT } from '@/constants';
import { updateUri } from '@/nftsLoop/nfts';
import { getRpcProvider } from '@/rpc-provider';
import { s3ObjectExists, s3UploadObject } from '@/helpers/s3_helpers';
import { downloadImageBuffer } from '@/media/image-download';
import { selectAuditJobsToEnqueueForNft } from '@/nftsLoop/s3-uploader-audit';
import { processS3UploaderJob } from '@/s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  S3UploaderCollectionType,
  S3UploaderJobType,
  S3UploaderVideoVariant
} from '@/s3Uploader/s3-uploader.jobs';
import {
  isMemesUri,
  MEMES_READER,
  readMemesDocument,
  readMemesFile,
  memesTag
} from './memes-renderer';

jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));
jest.mock('@/s3.client', () => ({ getS3: jest.fn() }));
jest.mock('@/media/video-scale-output', () => ({
  ...jest.requireActual('@/media/video-scale-output'),
  collectVideoScaleOutput: jest.fn(async () => Buffer.from('scaled'))
}));
const mockOptions = jest.fn().mockReturnThis();
jest.mock('fluent-ffmpeg', () =>
  Object.assign(
    jest.fn(() => ({
      videoCodec: jest.fn().mockReturnThis(),
      audioCodec: jest.fn().mockReturnThis(),
      inputFormat: jest.fn().mockReturnThis(),
      outputFormat: jest.fn().mockReturnThis(),
      outputOptions: mockOptions
    })),
    { setFfmpegPath: jest.fn() }
  )
);
jest.mock('@/helpers/s3_helpers', () => ({
  s3ObjectExists: jest.fn(),
  s3UploadObject: jest.fn()
}));
jest.mock('@/cloudfront', () => ({ invalidateCloudFront: jest.fn() }));
jest.mock('@/media/image-download', () => ({ downloadImageBuffer: jest.fn() }));
jest.mock('@/rpc-provider', () => ({ getRpcProvider: jest.fn() }));

const coder = AbiCoder.defaultAbiCoder();
const contract = MEMES_CONTRACT;
const call = jest.fn();
const key = '0x' + '1'.repeat(40);
const videoKey = '0x' + '2'.repeat(40);
const base = 'web3://' + MEMES_READER + '/tokenJSON/';
const uri = base + '10/' + key;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const video = Buffer.alloc(16 * 24575 + 41, 42);
const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const info = (bytes: Buffer) =>
  coder.encode(['uint256', 'bytes32'], [bytes.length, '0x' + hash(bytes)]);
const data = (bytes: Buffer) => coder.encode(['bytes'], [bytes]);
const doc = {
  name: 'Archive test',
  metadata_contract: MEMES_READER,
  image: 'onchain:image/png?key=' + key,
  image_details: { format: 'PNG', bytes: png.length, sha256: hash(png) },
  animation_url: 'onchain:video/mp4?key=' + videoKey,
  animation_details: { format: 'MP4', bytes: video.length, sha256: hash(video) }
};
const token = { contract, id: 10, metadata: doc };
function entry() {
  return {
    nft: Object.assign(new NFT(), {
      ...token,
      uri: 'https://arweave.net/example',
      metadata: { name: 'old' }
    }),
    changed: false,
    mediaChanged: false
  };
}
function documentResult(value: unknown) {
  return coder.encode(['string'], [JSON.stringify(value)]);
}
beforeEach(() => {
  call.mockReset();
  (getRpcProvider as jest.Mock).mockReturnValue({ call });
});

it('binds each route to this renderer, collection, ID and argument count', () => {
  for (const id of [1, 2, 3, 4])
    expect(isMemesUri(contract, id, base + id)).toBe(true);
  for (const id of [5, 10, 99999])
    expect(isMemesUri(contract, id, base + id + '/' + key)).toBe(true);
  expect(isMemesUri(GRADIENT_CONTRACT, 10, uri)).toBe(false);
  expect(isMemesUri(contract, 4, base + '4/' + key)).toBe(false);
  for (const bad of [
    base + '10',
    uri + '?test',
    uri + '/',
    uri.replace(MEMES_READER, key),
    base + '010/' + key,
    base + '11/' + key
  ]) {
    expect(isMemesUri(contract, 10, bad)).toBe(false);
  }
});
it('rejects a changed genesis document before updating any field', async () => {
  const item = entry();
  item.nft.id = 1;
  call.mockResolvedValueOnce(documentResult(doc));
  await expect(updateUri(item, async () => base + '1')).rejects.toThrow(
    'original card JSON'
  );
  expect(item.nft.metadata).toEqual({ name: 'old' });
  expect(item.changed).toBe(false);
});
it('checks both file indexes before accepting a later card and supports rollback', async () => {
  const item = entry();
  call
    .mockResolvedValueOnce(documentResult(doc))
    .mockResolvedValueOnce(info(png))
    .mockResolvedValueOnce(info(video));
  await updateUri(item, async () => uri);
  expect(item.nft.uri).toBe(uri);
  expect(item.nft.image).toMatch(/10\.PNG$/);
  expect(item.nft.animation).toMatch(/10\.MP4$/);
  expect(item.nft.thumbnail).toMatch(/10\.WEBP$/);
  expect(item.mediaChanged).toBe(true);
  await updateUri(item, async () => uri);
  expect(call).toHaveBeenCalledTimes(3);
  for (const [request] of call.mock.calls)
    expect(request.to).toBe(MEMES_READER);
  const get = jest.spyOn(axios, 'get').mockResolvedValueOnce({
    data: {
      name: 'original',
      image: 'https://example.org/10.jpg',
      image_details: { format: 'JPEG' }
    }
  });
  try {
    await updateUri(item, async () => 'https://example.org/meta');
  } finally {
    get.mockRestore();
  }
  expect(item.nft.image).toMatch(/10\.JPEG$/);
  expect(memesTag(item.nft, 'image')).toBeUndefined();
});
it.each([
  ['HTML', 'text/html'],
  ['GLB', 'model/gltf-binary'],
  ['MP3', 'audio/mpeg'],
  ['WAV', 'audio/wav'],
  ['WEBM', 'video/webm']
])(
  'keeps %s in the document without publishing active content to S3',
  async (format, mime) => {
    const item = entry();
    jest.mocked(s3ObjectExists).mockResolvedValue({ exists: false });
    const metadata = {
      ...doc,
      animation_url: 'onchain:' + mime + '?key=' + videoKey,
      animation_details: { ...doc.animation_details, format }
    };
    call
      .mockResolvedValueOnce(documentResult(metadata))
      .mockResolvedValueOnce(info(png))
      .mockResolvedValueOnce(info(video));
    await updateUri(item, async () => uri);
    expect(item.nft.metadata.animation_url).toBe(metadata.animation_url);
    expect(item.nft.animation).toBeFalsy();
    expect(memesTag(item.nft, 'animation')).toBe(hash(video));
    const audit = await selectAuditJobsToEnqueueForNft({
      nft: item.nft,
      collectionType: S3UploaderCollectionType.NFT,
      bucket: 'test'
    });
    expect(audit.jobsToEnqueue).toMatchObject([
      { jobType: S3UploaderJobType.IMAGE }
    ]);
  }
);
it('rejects altered file descriptors, RPC targets and incomplete results', async () => {
  for (const bad of [
    { metadata_contract: key },
    { image: 'onchain:image/png?key=external' },
    { animation_url: 'https://example.org/a' },
    { image_details: { ...doc.image_details, bytes: -1 } }
  ]) {
    call.mockResolvedValueOnce(documentResult({ ...doc, ...bad }));
    await expect(readMemesDocument(contract, 10, uri)).rejects.toThrow();
  }
  call.mockResolvedValueOnce(info(video));
  await expect(readMemesFile(token, 'image')).rejects.toThrow('index mismatch');
  call
    .mockResolvedValueOnce(info(png))
    .mockResolvedValueOnce(data(png.subarray(1)));
  await expect(readMemesFile(token, 'image')).rejects.toThrow('range length');
  call
    .mockResolvedValueOnce(info(png))
    .mockResolvedValueOnce(data(Buffer.alloc(png.length)));
  await expect(readMemesFile(token, 'image')).rejects.toThrow('hash mismatch');
});
it('reconstructs a video across a range boundary', async () => {
  call
    .mockResolvedValueOnce(info(video))
    .mockResolvedValueOnce(data(video.subarray(0, 16 * 24575)))
    .mockResolvedValueOnce(data(video.subarray(16 * 24575)));
  const bytes = await readMemesFile(token, 'animation');
  expect(bytes.equals(video)).toBe(true);
  expect(call).toHaveBeenCalledTimes(3);
  expect(call.mock.calls[2][0].data).toContain(
    coder.encode(['uint256', 'uint256'], [16, 1]).slice(2)
  );
});
it('uploads verified originals and previews with the same hashes as the audit', async () => {
  const item = entry();
  call
    .mockResolvedValueOnce(documentResult(doc))
    .mockResolvedValueOnce(info(png))
    .mockResolvedValueOnce(info(video));
  await updateUri(item, async () => uri);
  const stored = new Map<string, string>();
  jest.mocked(s3ObjectExists).mockImplementation(async (_, path, tag) => ({
    exists: stored.get(path) === tag
  }));
  jest
    .mocked(s3UploadObject)
    .mockImplementation(async ({ key: path, txId, body }) => {
      if (path.endsWith('.PNG')) expect(body).toEqual(png);
      stored.set(path, txId);
      return { ETag: 'test', $metadata: {} };
    });
  const request = {
    nft: item.nft,
    collectionType: S3UploaderCollectionType.NFT,
    bucket: 'test'
  };
  const audit = await selectAuditJobsToEnqueueForNft(request);
  expect(audit.jobsToEnqueue).toHaveLength(2);
  call.mockResolvedValueOnce(info(png)).mockResolvedValueOnce(data(png));
  await processS3UploaderJob(item.nft, audit.jobsToEnqueue[0]);
  expect(downloadImageBuffer).not.toHaveBeenCalled();
  expect(stored.size).toBe(4);
  expect(new Set(stored.values())).toEqual(new Set([hash(png)]));
  expect(
    (await selectAuditJobsToEnqueueForNft(request)).jobsToEnqueue
  ).toHaveLength(1);
});

it.each([true, false])(
  'restores a verified video before a scale-only retry (signing succeeds: %s)',
  async (succeeds) => {
    const nft = Object.assign(new NFT(), { ...token, id: 30 });
    const original = 'videos/' + contract + '/30.MP4';
    const uploaded = new Map<string, unknown>();
    jest.mocked(s3ObjectExists).mockImplementation(async (_, key, tag) => ({
      exists: uploaded.has(key) && tag === hash(video)
    }));
    jest.mocked(s3UploadObject).mockImplementation(async ({ key, body }) => {
      uploaded.set(key, body);
      return { ETag: 'ok', $metadata: {} };
    });
    call
      .mockResolvedValueOnce(info(video))
      .mockResolvedValueOnce(data(video.subarray(0, 16 * 24575)))
      .mockResolvedValueOnce(data(video.subarray(16 * 24575)));
    mockOptions.mockClear();
    if (succeeds)
      jest.mocked(getSignedUrl).mockResolvedValueOnce('https://example.org/30');
    else jest.mocked(getSignedUrl).mockRejectedValueOnce(Error('Unavailable'));
    const job = processS3UploaderJob(nft, {
      jobType: S3UploaderJobType.VIDEO,
      collectionType: S3UploaderCollectionType.NFT,
      reason: 'audit',
      tokenId: 30,
      contract,
      variants: [S3UploaderVideoVariant.SCALED_750]
    });
    if (succeeds) {
      await job;
      expect(mockOptions).toHaveBeenCalledWith(['-filter:v scale=750:-1']);
      expect(uploaded.size).toBe(2);
    } else {
      await expect(job).rejects.toThrow(
        'Verified video unavailable for scaling'
      );
      expect(mockOptions).not.toHaveBeenCalled();
      expect(uploaded.size).toBe(1);
    }
    expect(uploaded.get(original)).toEqual(video);
  }
);

it('limits concurrent Ethereum calls across simultaneous refreshes', async () => {
  let active = 0;
  let peak = 0;
  call.mockImplementation(async ({ data }) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return data.length === 138
      ? documentResult({ ...doc, animation_url: undefined })
      : info(png);
  });
  await Promise.all(
    Array.from({ length: 6 }, () => readMemesDocument(contract, 10, uri))
  );
  expect(peak).toBe(2);
  expect(call).toHaveBeenCalledTimes(12);
});
it('stops before fetching another range after the file budget expires', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(0);
  try {
    call.mockResolvedValueOnce(info(video)).mockImplementationOnce(async () => {
      now.mockReturnValue(301000);
      return data(video.subarray(0, 16 * 24575));
    });
    await expect(readMemesFile(token, 'animation')).rejects.toThrow(
      'budget exhausted'
    );
    expect(call).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});
