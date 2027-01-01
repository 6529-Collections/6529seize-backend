import { withArweaveFallback } from '@/arweave-gateway-fallback';
import { sha256Hex } from '@/subscriptions-identity/opening/opening-file';

/** Validate before a gateway attempt is accepted; injected fetchers may ignore it. */
export type Fetcher = (
  uri: string,
  validate?: (text: string) => void
) => Promise<string>;

export const publicFetcher: Fetcher = (uri, validate) =>
  withArweaveFallback(uri, async (candidate, signal) => {
    const response = await fetch(candidate, { signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GET ${candidate} answered ${response.status}`);
    }
    // Preserve a leading UTF-8 BOM when checking the exact published text.
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    validate?.(text);
    return text;
  });

export async function fetchVerifiedPublishedFile(
  uri: string,
  expectedSha256: string,
  fetcher: Fetcher
): Promise<string> {
  const validate = (text: string) => {
    if (sha256Hex(text) !== expectedSha256) {
      throw new Error(`${uri} does not hash to ${expectedSha256}`);
    }
  };
  const text = await fetcher(uri, validate);
  // Keep the journal's integrity check even for an injected fetcher.
  validate(text);
  return text;
}
