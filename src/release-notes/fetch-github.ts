import { readLimitedResponse } from '@/http/read-limited-response';

export type GitHubResponse = Pick<
  Response,
  'ok' | 'status' | 'statusText' | 'headers' | 'json'
>;

/** Keep status, retry headers and the decoded byte limit on GitHub reads. */
export default async function fetchGitHub(
  url: string,
  {
    size,
    ...request
  }: {
    readonly headers: Record<string, string>;
    readonly redirect: 'error';
    readonly signal: AbortSignal;
    readonly size: number;
  }
): Promise<GitHubResponse> {
  const response = await fetch(url, request);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return response;
  }
  const { ok, status, statusText, headers } = response;
  return {
    ok,
    status,
    statusText,
    headers,
    json: async () => {
      const bytes = await readLimitedResponse(response, size);
      return JSON.parse(new TextDecoder().decode(bytes));
    }
  };
}
