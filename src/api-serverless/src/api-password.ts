import { timingSafeEqual } from 'node:crypto';
import { Logger } from '@/logging';

const logger = Logger.get('API_PASSWORD');

/** Longest password compared, in UTF-8 bytes; longer values never match. */
export const MAX_API_PASSWORD_BYTES = 512;

/** A password in a zero-filled buffer of fixed size, with its real length. */
export interface ApiPasswordBytes {
  readonly padded: Buffer;
  readonly length: number;
}

function toPaddedBytes(value: string): ApiPasswordBytes {
  const bytes = Buffer.from(value, 'utf8');
  const padded = Buffer.alloc(MAX_API_PASSWORD_BYTES);
  bytes.copy(padded, 0, 0, MAX_API_PASSWORD_BYTES);
  return { padded, length: bytes.length };
}

/** The comma-separated API_PASSWORD values, ready for comparison. */
export function apiPasswords(
  configured: string | undefined
): ApiPasswordBytes[] {
  if (!configured) {
    return [];
  }
  const passwords: ApiPasswordBytes[] = [];
  for (const entry of configured.split(',')) {
    const bytes = toPaddedBytes(entry);
    if (bytes.length > MAX_API_PASSWORD_BYTES) {
      logger.warn(
        `Ignoring API_PASSWORD entry exceeding ${MAX_API_PASSWORD_BYTES} UTF-8 bytes (${bytes.length} bytes)`
      );
      continue;
    }
    passwords.push(bytes);
  }
  return passwords;
}

/**
 * True when the supplied header value equals one of the configured
 * passwords. Fixed-size buffers are compared with timingSafeEqual and the
 * lengths separately, against every configured password without stopping
 * early, so timing does not reveal which password (or how much of one)
 * matched.
 */
export function matchesApiPassword(
  supplied: unknown,
  passwords: readonly ApiPasswordBytes[]
): boolean {
  if (typeof supplied !== 'string' || supplied.length === 0) {
    return false;
  }
  const candidate = toPaddedBytes(supplied);
  let matched = false;
  for (const password of passwords) {
    const sameBytes = timingSafeEqual(candidate.padded, password.padded);
    const sameLength = candidate.length === password.length;
    const withinLimit = password.length <= MAX_API_PASSWORD_BYTES;
    if (sameBytes && sameLength && withinLimit) {
      matched = true;
    }
  }
  return matched;
}
