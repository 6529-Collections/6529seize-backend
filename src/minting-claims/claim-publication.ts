import { withArweaveFallback } from '@/arweave-gateway-fallback';
import { arweaveContentUrl } from '@/arweave/gateways';
import { publicFetch } from '@/http/public-fetch';

export async function verifyClaimFile(
  id: string,
  expected: Buffer,
  signal: AbortSignal
): Promise<void> {
  if (!/^[\w-]{43}$/.test(id) || !expected.length)
    throw new Error('Invalid claim file');
  const large = expected.length > 5_000_000;
  const attemptTimeoutMs = large ? 60000 : 6000;
  await withArweaveFallback(
    arweaveContentUrl(id),
    async (url, attempt) => {
      const response = await publicFetch(url, {
        signal: attempt,
        httpsOnly: true,
        maxBytes: expected.length,
        maxRedirects: 3,
        // Limit time to response headers separately from the full download.
        requestTimeoutMs: large ? 15000 : attemptTimeoutMs
      });
      if (response.status !== 200 || !response.body.equals(expected))
        throw new Error('Claim file unavailable or bytes differ');
    },
    {
      signal,
      timeoutMs: large ? 120000 : 24000,
      attemptTimeoutMs
    }
  );
}
