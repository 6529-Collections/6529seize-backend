/** Count decoded bytes while reading. Content-Length can be absent or compressed. */
export async function readLimitedResponse(
  response: Response,
  maxBytes: number
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    await response.body?.cancel();
    throw new RangeError('Invalid response size limit');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      if (value.byteLength > maxBytes - size) {
        await reader.cancel();
        throw new RangeError('Response exceeds the byte limit');
      }
      size += value.byteLength;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
