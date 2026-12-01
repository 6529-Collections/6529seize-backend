import { Readable } from 'node:stream';
import fetch from 'node-fetch';
import { PDFDocument } from 'pdf-lib';
import { withArweaveFallback } from '@/arweave-gateway-fallback';
import { BadRequestException } from '@/exceptions';

const DOWNLOAD_TIMEOUT_MS = 15000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Use the bytes, since canonical Arweave URLs need not have an extension. */
export function embedDistributionPhoto(doc: PDFDocument, bytes: Uint8Array) {
  return Buffer.from(bytes.subarray(0, PNG_SIGNATURE.length)).equals(
    PNG_SIGNATURE
  )
    ? doc.embedPng(bytes)
    : doc.embedJpg(bytes);
}

export async function downloadDistributionPhoto(url: string): Promise<Buffer> {
  return withArweaveFallback(
    url,
    async (candidate, signal) => {
      const response = await fetch(candidate, {
        signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; 6529DistributionBot/1.0; +https://6529.io)',
          Accept: 'image/*,*/*;q=0.8'
        }
      });
      try {
        if (!response.ok) {
          throw new BadRequestException(
            `Failed to fetch photo from ${candidate}: ${response.status} ${response.statusText}`
          );
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        // Validate with the PDF consumer before accepting a gateway's body.
        await embedDistributionPhoto(await PDFDocument.create(), bytes);
        return bytes;
      } finally {
        (response.body as Readable | null)?.destroy?.();
      }
    },
    {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      attemptTimeoutMs: 5000
    }
  );
}
