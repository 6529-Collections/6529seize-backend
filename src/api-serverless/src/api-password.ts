import { createHash, timingSafeEqual } from 'node:crypto';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** SHA-256 digests of the comma-separated API_PASSWORD values. */
export function apiPasswordDigests(configured: string | undefined): Buffer[] {
  return configured ? configured.split(',').map(sha256) : [];
}

/**
 * True when the supplied header value equals one of the configured
 * passwords. Fixed-length digests are compared in constant time, and every
 * configured password is compared, so timing does not reveal which one (or
 * how much of one) matched.
 */
export function matchesApiPassword(
  supplied: unknown,
  passwordDigests: readonly Buffer[]
): boolean {
  if (typeof supplied !== 'string' || supplied.length === 0) {
    return false;
  }
  const suppliedDigest = sha256(supplied);
  let matched = false;
  for (const passwordDigest of passwordDigests) {
    if (timingSafeEqual(suppliedDigest, passwordDigest)) {
      matched = true;
    }
  }
  return matched;
}
