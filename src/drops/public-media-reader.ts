import fetch from 'node-fetch';
import { CustomApiCompliantException } from '@/exceptions';

/** Bounds one read, body included, so a stalled CDN fails the caller. */
export const PUBLIC_MEDIA_READ_TIMEOUT_MS = 15_000;

/** Reads the whole file at `url`, or refuses one above `maxBytes`. */
export type PublicMediaReader = (
  url: string,
  maxBytes: number
) => Promise<Buffer>;

function tooLarge(maxBytes: number): CustomApiCompliantException {
  return new CustomApiCompliantException(
    413,
    `Media is too large: the limit is ${maxBytes.toLocaleString('en-US')} bytes`,
    'MEDIA_TOO_LARGE'
  );
}

/**
 * Reads a published file from the media CDN into memory. The caller chooses
 * the address; this function follows no redirect from it. The size is checked
 * from the declared length first and then as the body arrives, so an
 * oversized file is dropped without being held whole.
 */
export const readPublicMedia: PublicMediaReader = async (url, maxBytes) => {
  const response = await fetch(url, {
    redirect: 'error',
    // node-fetch also aborts reading the body when this signal fires.
    signal: AbortSignal.timeout(PUBLIC_MEDIA_READ_TIMEOUT_MS) as any
  });
  if (!response.ok) {
    throw new Error(`Reading media failed with status ${response.status}`);
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw tooLarge(maxBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk as Buffer);
    total += bytes.length;
    if (total > maxBytes) {
      throw tooLarge(maxBytes);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
};
