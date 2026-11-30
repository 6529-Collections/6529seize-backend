import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  NftLinkMediaPreviewService,
  nftLinkMediaPreviewService
} from '@/nft-links/nft-link-media-preview.service';
import * as publicFetch from '@/http/public-fetch';
import { env } from '@/env';
import { NftLinksDb } from '@/nft-links/nft-links.db';
import { SQS } from '@/sqs';
import { validateLinkUrl } from '@/nft-links/nft-link-resolver.validator';

it('queues only the canonical ID and source hash for inline images', async () => {
  const source = `data:image/png;base64,${Buffer.alloc(40_000).toString('base64')}`;
  const markPending = jest.fn().mockResolvedValue(true);
  const send = jest.fn().mockResolvedValue(undefined);
  const service = new NftLinkMediaPreviewService(
    { markMediaPreviewPendingIfNeeded: markPending } as unknown as NftLinksDb,
    { send } as unknown as SQS
  );
  const canonical = validateLinkUrl(
    'https://foundation.app/mint/eth/0x79be6e08fa6f72f7ca8e25a4f752f96ee3ec4fe3/4'
  );
  const queue = jest.spyOn(env, 'getStringOrNull').mockReturnValue('queue');
  try {
    await service.onResolvedCard(
      {
        identifier: canonical,
        asset: { media: { kind: 'image', imageUrl: source } },
        market: { saleType: 'UNKNOWN' },
        links: { viewUrl: canonical.viewUrl }
      },
      {}
    );
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0][0].message;
    expect(message).toEqual({
      canonicalId: canonical.canonicalId,
      sourceHash: expect.stringMatching(/^[a-f\d]{64}$/)
    });
    expect(JSON.stringify(message)).not.toContain(source);
  } finally {
    queue.mockRestore();
  }
});

it.each(['jpeg', 'png', 'webp', 'tiff', 'avif', 'svg', 'gif'])(
  'renders real %s NFT preview variants through the dynamic Sharp loader',
  async (format) => {
    const input = readFileSync(
      join(__dirname, '../../scripts/media-fixtures', format)
    );
    const rendered =
      await nftLinkMediaPreviewService['renderPreviewVariants'](input);
    for (const bytes of [rendered.thumb, rendered.small, rendered.card]) {
      const meta = await sharp(bytes).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(format === 'jpeg' ? 12 : 24);
      expect(meta.height).toBe(format === 'jpeg' ? 24 : 12);
      expect(meta.pages).toBeUndefined();
      expect(meta.exif).toBeUndefined();
    }
  }
);

it.each(['png', 'jpeg', 'gif', 'webp'])(
  'decodes inline %s and renders sanitized preview variants without network access',
  async (format) => {
    const input = readFileSync(
      join(__dirname, '../../scripts/media-fixtures', format)
    );
    const uri = `data:image/${format};base64,${input.toString('base64')}`;
    const fetch = jest.spyOn(publicFetch, 'openPublicResponse');
    try {
      const downloaded =
        await nftLinkMediaPreviewService['downloadRemoteImage'](uri);
      expect(downloaded.bytes).toEqual(input);
      const rendered = await nftLinkMediaPreviewService[
        'renderPreviewVariants'
      ](downloaded.bytes);
      expect((await sharp(rendered.card).metadata()).format).toBe('webp');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  }
);

it('rejects inline active content before rendering or network access', async () => {
  await expect(
    nftLinkMediaPreviewService['downloadRemoteImage'](
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
    )
  ).rejects.toThrow('Unsupported or invalid inline NFT image');
});
