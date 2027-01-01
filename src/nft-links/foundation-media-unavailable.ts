import type { CanonicalLink } from '@/nft-links/types';

/** Raised only after Foundation metadata resolution completes without media. */
export class FoundationMediaUnavailableError extends Error {
  constructor(public readonly canonicalId: string) {
    super('Foundation token metadata has no usable media');
    Object.setPrototypeOf(this, FoundationMediaUnavailableError.prototype);
  }
}

export function isFoundationMediaUnavailable(
  error: unknown,
  canonical: CanonicalLink
): error is FoundationMediaUnavailableError {
  return (
    canonical.platform === 'FOUNDATION' &&
    error instanceof FoundationMediaUnavailableError &&
    error.canonicalId === canonical.canonicalId
  );
}
