import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exchangeKey,
  RecordedExchange,
  startHttpRecording
} from '@/rebuild/sources/http-recording';
import { chainHeadTime } from './mint-log-rebuild.chain-clock';

function exchange(
  block: string,
  timestamp: string,
  status = 200
): RecordedExchange {
  const call = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getBlockByNumber',
      params: [block, false]
    })
  );
  return {
    key: exchangeKey('POST', '/', call),
    method: 'POST',
    path: '/',
    status,
    contentType: 'application/json',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { timestamp } }),
    encoding: 'utf8'
  };
}

it('uses the replay clock for latest and block zero and fails on HTTP errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mint-clock-'));
  const request = jest.spyOn(globalThis, 'fetch');
  try {
    const records = [
      exchange('latest', '0x20'),
      exchange('0x0', '0x1'),
      exchange('0x2', '0x2', 502)
    ];
    writeFileSync(
      join(dir, 'recording.jsonl'),
      records.map((row) => JSON.stringify(row)).join('\n')
    );
    const server = await startHttpRecording({ name: 'ethereum', dir });
    try {
      expect((await chainHeadTime(server.url)).toMillis()).toBe(32000);
      expect((await chainHeadTime(server.url, 0)).toMillis()).toBe(1000);
      expect(server.problems()).toEqual([]);
      await expect(chainHeadTime(server.url, 2)).rejects.toThrow(
        'The ethereum source answered 502'
      );
      await expect(chainHeadTime(server.url, 3)).rejects.toThrow(
        'The ethereum source answered 599'
      );
      expect(request).toHaveBeenCalledTimes(4);
      for (const result of request.mock.results.slice(2)) {
        const failed = await result.value;
        expect(failed.bodyUsed).toBe(true);
      }
    } finally {
      await server.stop();
    }
  } finally {
    request.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
