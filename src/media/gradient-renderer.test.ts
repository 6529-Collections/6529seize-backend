import axios from 'axios';
import { s3ObjectExists, s3UploadObject } from '@/helpers/s3_helpers';
import { downloadImageBuffer } from '@/media/image-download';
import { selectAuditJobsToEnqueueForNft } from '@/nftsLoop/s3-uploader-audit';
import { processS3UploaderJob } from '@/s3';
import { S3UploaderCollectionType } from '@/s3Uploader/s3-uploader.jobs';
import { AbiCoder, toUtf8Bytes } from 'ethers';
import { GRADIENT_CONTRACT, MEMES_CONTRACT } from '@/constants';
import { NFT } from '@/entities/INFT';
import { updateUri } from '@/nftsLoop/nfts';
import { getRpcProvider } from '@/rpc-provider';
import {
  gradientFormat,
  gradientImageTag,
  isGradientUri,
  readGradientImage
} from './gradient-renderer';

jest.mock('@/helpers/s3_helpers', () => ({
  s3ObjectExists: jest.fn(),
  s3UploadObject: jest.fn()
}));
jest.mock('@/cloudfront', () => ({ invalidateCloudFront: jest.fn() }));
jest.mock('@/media/image-download', () => ({ downloadImageBuffer: jest.fn() }));
jest.mock('@/rpc-provider', () => ({ getRpcProvider: jest.fn() }));

const reader = '0xb1730d9bec5dc18c52a0c425a7bc7e499c1deb4f';
const prefix = `web3://${reader}/tokenJSON/`;
const call = jest.fn();
const coder = AbiCoder.defaultAbiCoder();
const metadata = {
  name: '6529 Gradient #49',
  metadata_contract: reader,
  image: 'onchain:image/svg+xml'
};

function existing(id: number) {
  return {
    nft: Object.assign(new NFT(), {
      contract: GRADIENT_CONTRACT,
      id,
      uri: 'https://example.org/' + id,
      metadata: { image: 'https://example.org/' + id + '.png' }
    }),
    changed: false,
    mediaChanged: false
  };
}

beforeEach(() => {
  call.mockReset();
  (getRpcProvider as jest.Mock).mockReturnValue({ call });
});

it('limits the route to the original collection, exact mainnet reader and matching ID', () => {
  expect(isGradientUri(GRADIENT_CONTRACT, 0, prefix + '0')).toBe(true);
  expect(isGradientUri(GRADIENT_CONTRACT, 100, prefix + '100')).toBe(true);
  expect(isGradientUri(MEMES_CONTRACT, 49, prefix + '49')).toBe(false);
  expect(isGradientUri(GRADIENT_CONTRACT, 101, prefix + '101')).toBe(false);
  for (const uri of [
    prefix + '50',
    prefix + '049',
    prefix + '49?a',
    prefix.replace(reader, MEMES_CONTRACT) + '49'
  ]) {
    expect(isGradientUri(GRADIENT_CONTRACT, 49, uri)).toBe(false);
  }
});

it.each([49, 50])(
  'refreshes #%i once and retains the onchain document',
  async (id) => {
    const entry = existing(id);
    const image = id === 50 ? 'onchain:image/gif' : metadata.image;
    const doc = { ...metadata, name: '6529 Gradient #' + id, image };
    call.mockResolvedValue(coder.encode(['string'], [JSON.stringify(doc)]));
    const uri = async () => prefix + id;
    await updateUri(entry, uri);
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({
        to: reader,
        data: expect.stringMatching(/^0x8f7bb179/)
      })
    );
    expect(entry.mediaChanged && entry.changed).toBe(true);
    expect(entry.nft.uri).toBe(prefix + id);
    expect(entry.nft.metadata).toEqual(doc);
    expect(entry.nft.image).toMatch(id === 50 ? /50\.GIF$/ : /49\.SVG$/);
    expect(entry.nft.thumbnail).toMatch(id === 50 ? /50\.GIF$/ : /49\.WEBP$/);
    await updateUri(entry, uri);
    expect(call).toHaveBeenCalledTimes(1);
  }
);

it('leaves the previous row intact when the renderer returns the wrong document', async () => {
  for (const bad of [
    { name: '6529 Gradient #50' },
    { metadata_contract: MEMES_CONTRACT },
    { image: 'onchain:image/gif' }
  ]) {
    const entry = existing(49);
    call.mockResolvedValue(
      coder.encode(['string'], [JSON.stringify({ ...metadata, ...bad })])
    );
    await expect(updateUri(entry, async () => prefix + '49')).rejects.toThrow(
      'Unexpected Gradient'
    );
    expect(entry).toEqual(existing(49));
  }
});

// 6529-gradient f8eab0d, gradient-svg/049.svg
const svg = toUtf8Bytes(
  '<svg id="Layer_1" data-name="Layer 1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><defs><style>.cls-1{fill:#fff;}.cls-2{fill:#7d7d7d;}</style></defs><rect class="cls-1" width="192" height="192"/><polygon class="cls-2" points="38.3 99.4 85.82 99.4 85.82 106.18 38.3 106.18 38.3 112.97 92.6 112.97 92.6 92.6 45.09 92.6 45.09 85.82 146.91 85.82 146.91 92.6 99.4 92.6 99.4 112.97 153.69 112.97 153.69 106.18 106.18 106.18 106.18 99.4 153.69 99.4 153.69 79.03 38.3 79.03 38.3 99.4"/><path class="cls-2" d="M38.3,140.12H146.91v6.79H38.3v6.79H153.7V119.76H38.3Zm6.79-13.57H146.91v6.78H45.09Z"/><path class="cls-2" d="M153.7,45.09V38.3H38.3V72.24H153.7V51.88H45.09V45.09Zm-6.79,13.58v6.78H45.09V58.67Z"/></svg>'
);

it('checks SVG bytes against the archive before accepting an image', async () => {
  call.mockResolvedValueOnce(coder.encode(['bytes'], [svg]));
  expect(await readGradientImage(GRADIENT_CONTRACT, 49, metadata)).toEqual(
    Buffer.from(svg)
  );
  expect(call).toHaveBeenCalledWith(
    expect.objectContaining({
      to: reader,
      data: expect.stringMatching(/^0xdf670be1/)
    })
  );
  call.mockResolvedValueOnce(coder.encode(['bytes'], [svg.slice(1)]));
  await expect(
    readGradientImage(GRADIENT_CONTRACT, 49, metadata)
  ).rejects.toThrow('differs');
  expect(gradientImageTag(GRADIENT_CONTRACT, 49, metadata.image)).toHaveLength(
    64
  );
});

it('keeps the gateway original and uses the uploader keys for #50 previews on rollback', async () => {
  const entry = existing(50);
  entry.nft.uri = prefix + '50';
  const get = jest.spyOn(axios, 'get').mockResolvedValueOnce({
    data: { name: '6529 Gradient #50', image: 'https://example.org/050.gif' }
  });
  try {
    await updateUri(entry, async () => 'https://example.org/50');
  } finally {
    get.mockRestore();
  }
  expect(entry.nft.image).toMatch(/50\.gif$/);
  const { icon, thumbnail, scaled } = entry.nft;
  for (const url of [icon, thumbnail, scaled]) expect(url).toMatch(/50\.GIF$/);
  expect(call).not.toHaveBeenCalled();
});

it('uploads verified SVG and WebP variants once under the exact audit keys', async () => {
  const entry = existing(49);
  call.mockResolvedValueOnce(
    coder.encode(['string'], [JSON.stringify(metadata)])
  );
  await updateUri(entry, async () => prefix + '49');
  const { nft } = entry;
  const input = {
    nft,
    collectionType: S3UploaderCollectionType.NFT,
    bucket: 'test'
  };
  const stored = new Map<string, string>();
  jest.mocked(s3ObjectExists).mockImplementation(async (_, key, tag) => ({
    exists: stored.get(key) === tag
  }));
  jest
    .mocked(s3UploadObject)
    .mockImplementation(async ({ key, txId, contentType, body }) => {
      expect(contentType).toBe(
        key.endsWith('.SVG') ? 'image/svg+xml' : 'image/webp'
      );
      if (key.endsWith('.SVG')) expect(body).toEqual(Buffer.from(svg));
      stored.set(key, txId);
      return { ETag: 'test', $metadata: {} };
    });
  const audit = await selectAuditJobsToEnqueueForNft(input);
  expect(audit.jobsToEnqueue).toHaveLength(1);
  call.mockResolvedValueOnce(coder.encode(['bytes'], [svg]));
  await processS3UploaderJob(nft, audit.jobsToEnqueue[0]);
  expect(call).toHaveBeenCalledTimes(2);
  expect(downloadImageBuffer).not.toHaveBeenCalled();
  expect(stored.size).toBe(4);
  for (const url of [nft.image, nft.icon, nft.thumbnail, nft.scaled]) {
    expect(stored.get(new URL(url ?? '').pathname.slice(1))).toBe(
      gradientImageTag(nft.contract, nft.id, metadata.image)
    );
  }
  expect((await selectAuditJobsToEnqueueForNft(input)).jobsToEnqueue).toEqual(
    []
  );
  nft.metadata.image = 'onchain:image/gif';
  expect((await selectAuditJobsToEnqueueForNft(input)).jobsToEnqueue).toEqual(
    []
  );
});

it('preserves the historical file extensions and ignores unrelated collections', () => {
  expect(
    gradientFormat(GRADIENT_CONTRACT, 49, {
      image: 'https://example.org/049.png'
    })
  ).toBe('png');
  expect(
    gradientFormat(GRADIENT_CONTRACT, 50, {
      image: 'https://example.org/050.gif'
    })
  ).toBe('gif');
  expect(gradientFormat(MEMES_CONTRACT, 49, metadata)).toBeUndefined();
  expect(gradientImageTag(MEMES_CONTRACT, 49, metadata.image)).toBeUndefined();
});
