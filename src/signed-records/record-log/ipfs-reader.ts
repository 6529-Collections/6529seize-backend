const IPFS_READ_TIMEOUT_MS = 60_000;

/** Read from the same IPFS endpoint used for uploads. */
export async function fetchFromIpfs(cid: string): Promise<Buffer> {
  const apiEndpoint = process.env.IPFS_API_ENDPOINT;
  if (!apiEndpoint) {
    throw new Error('IPFS_API_ENDPOINT not configured');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timer = setTimeout(abort, IPFS_READ_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${apiEndpoint.replace(/\/$/, '')}/api/v0/cat?arg=${encodeURIComponent(cid)}`,
      { method: 'POST', signal: controller.signal }
    );
    clearTimeout(timer);
    // The body had its own timeout in the previous client.
    timer = setTimeout(abort, IPFS_READ_TIMEOUT_MS);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `IPFS read of ${cid} failed with status ${response.status}`
      );
    }
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}
