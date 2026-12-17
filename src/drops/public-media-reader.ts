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

function readFailed(
  message = 'Could not read the complete published file'
): CustomApiCompliantException {
  return new CustomApiCompliantException(
    502,
    message,
    'DROP_MEDIA_IPFS_PIN_READ_FAILED'
  );
}

async function readCompleteBody(
  response: Response,
  maxBytes: number
): Promise<Buffer> {
  if (response.status !== 200 || !response.body) {
    throw readFailed(`Reading media failed with status ${response.status}`);
  }
  if (response.headers.has('content-range')) {
    throw readFailed();
  }
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > maxBytes) {
    throw tooLarge(maxBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      throw tooLarge(maxBytes);
    }
    chunks.push(Buffer.from(value));
  }
  if (length !== null && total !== Number(length)) {
    throw readFailed();
  }
  return Buffer.concat(chunks, total);
}

/** Read only complete responses, including when the CDN sends a chunked body. */
export const readPublicMedia: PublicMediaReader = async (url, maxBytes) => {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    PUBLIC_MEDIA_READ_TIMEOUT_MS
  );
  try {
    const response = await fetch(url, {
      redirect: 'error',
      headers: { 'Accept-Encoding': 'identity' },
      signal: controller.signal
    });
    return await readCompleteBody(response, maxBytes);
  } catch (error) {
    if (error instanceof CustomApiCompliantException) {
      throw error;
    }
    throw readFailed();
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
};
