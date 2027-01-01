import { Readable } from 'node:stream';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import {
  downloadDistributionPhoto,
  embedDistributionPhoto
} from './distribution-photo-download';

const transport = jest.spyOn(globalThis, 'fetch').mockReset();
afterAll(() => transport.mockRestore());
const uri = `https://arweave.net/${'a'.repeat(43)}`;
const alternative = getArweaveFallbackUrls(uri)[0];
let png: Buffer;
let jpeg: Buffer;

beforeAll(async () => {
  const image = sharp({
    create: { width: 2, height: 3, channels: 3, background: '#336699' }
  });
  png = await image.png().toBuffer();
  jpeg = await image.jpeg().toBuffer();
});
afterEach(() => {
  jest.resetAllMocks();
  jest.useRealTimers();
});

it.each([404, 503])(
  'recovers HTTP %s and accepts the alternate photo bytes',
  async (status) => {
    const unavailable = new Response('unavailable', { status });
    const cancel = jest.spyOn(unavailable.body!, 'cancel');
    transport
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(new Response(png));
    await expect(downloadDistributionPhoto(uri)).resolves.toEqual(png);
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      uri,
      alternative
    ]);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  }
);

it.each(['empty', 'html', 'truncated-png'])(
  'recovers HTTP-200 unusable image content: %s',
  async (kind) => {
    const body =
      kind === 'empty'
        ? Buffer.alloc(0)
        : kind === 'html'
          ? Buffer.from('<html>gateway error</html>')
          : png.subarray(0, 20);
    transport
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(new Response(jpeg));
    await expect(downloadDistributionPhoto(uri)).resolves.toEqual(jpeg);
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      uri,
      alternative
    ]);
  }
);

it('embeds PNG and JPEG by bytes without a filename extension', async () => {
  const doc = await PDFDocument.create();
  for (const bytes of [png, jpeg]) {
    const image = await embedDistributionPhoto(doc, bytes);
    expect([image.width, image.height]).toEqual([2, 3]);
    doc.addPage([image.width, image.height]);
  }
  expect((await PDFDocument.load(await doc.save())).getPageCount()).toBe(2);
});

it('recovers a body read error and closes the failed stream', async () => {
  const stream = new Readable({
    read() {
      this.destroy(new Error('interrupted body'));
    }
  });
  transport
    .mockResolvedValueOnce(new Response(stream))
    .mockResolvedValueOnce(new Response(png));
  await expect(downloadDistributionPhoto(uri)).resolves.toEqual(png);
  expect(stream.destroyed).toBe(true);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('cancels a stalled body before recovering on another gateway', async () => {
  jest.useFakeTimers();
  try {
    let firstSignal: AbortSignal | undefined;
    transport
      .mockImplementationOnce(async (_url, init) => {
        firstSignal = init?.signal as AbortSignal;
        const response = new Response('');
        jest.spyOn(response, 'arrayBuffer').mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              firstSignal!.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true }
              );
            })
        );
        return response;
      })
      .mockResolvedValueOnce(new Response(png));
    const pending = downloadDistributionPhoto(uri);
    await jest.advanceTimersByTimeAsync(5001);
    await expect(pending).resolves.toEqual(png);
    expect(firstSignal?.aborted).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it('reports failure when every Arweave gateway is unavailable', async () => {
  transport.mockImplementation(
    async () => new Response('missing', { status: 404 })
  );
  await expect(downloadDistributionPhoto(uri)).rejects.toThrow(
    'Failed to fetch photo'
  );
  expect(transport.mock.calls.map(([url]) => url)).toEqual(
    Array.from(new Set([uri, ...getArweaveFallbackUrls(uri)]))
  );
});

it('resolves a native Arweave photo URI through the shared registry', async () => {
  const nativeUri = `ar://${'a'.repeat(43)}`;
  transport.mockResolvedValueOnce(new Response(png));
  await expect(downloadDistributionPhoto(nativeUri)).resolves.toEqual(png);
  expect(transport.mock.calls[0][0]).toBe(getArweaveFallbackUrls(nativeUri)[0]);
});

it('stops stalled gateway attempts at the overall photo deadline', async () => {
  jest.useFakeTimers();
  try {
    const signals: AbortSignal[] = [];
    transport.mockImplementation(async (_url, init) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      const response = new Response('');
      jest.spyOn(response, 'arrayBuffer').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true }
            );
          })
      );
      return response;
    });
    const failure = expect(downloadDistributionPhoto(uri)).rejects.toThrow(
      'deadline exceeded'
    );
    await jest.advanceTimersByTimeAsync(15001);
    await failure;
    expect(signals.length).toBeGreaterThan(1);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

it('keeps non-Arweave photos on their original URL', async () => {
  transport.mockResolvedValueOnce(new Response(png));
  await expect(
    downloadDistributionPhoto('https://photos.example/card.png')
  ).resolves.toEqual(png);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    'https://photos.example/card.png'
  ]);
  transport
    .mockReset()
    .mockResolvedValueOnce(new Response('missing', { status: 404 }));
  await expect(
    downloadDistributionPhoto('https://photos.example/missing.png')
  ).rejects.toThrow('Failed to fetch photo');
  expect(transport).toHaveBeenCalledTimes(1);
});
