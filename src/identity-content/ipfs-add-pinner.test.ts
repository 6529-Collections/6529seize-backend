import {
  addedHashes,
  batchesOf,
  DEFAULT_MIN_INTERVAL_MS,
  IpfsAddPinner,
  PinMismatchError,
  RAW_BLOCK_ADD_PATH,
  RawBlock
} from './ipfs-add-pinner';
import { MAX_BLOCK_BYTES, rawCidOf } from './raw-cid';

function block(text: string): RawBlock {
  const bytes = Buffer.from(text);
  return { cid: rawCidOf(bytes), bytes };
}

function answer(lines: { Name: string; Hash: string }[], status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () =>
      lines.map((line) => JSON.stringify({ ...line, Size: '1' })).join('\n') +
      '\n'
  };
}

function echo(blocks: RawBlock[], status = 200) {
  return answer(
    blocks.map((it) => ({ Name: it.cid, Hash: it.cid })),
    status
  );
}

/** A pinner on a fake clock; `sleeps` records every wait. */
function pinnerWith(
  fetchImpl: jest.Mock,
  options: { maxBatchFiles?: number; retryWaitsMs?: number[] } = {}
) {
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const pinner = new IpfsAddPinner({
    endpoint: 'https://ipfs-api.example.test/',
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    ...options
  });
  return { pinner, sleeps };
}

describe('IpfsAddPinner', () => {
  it('adds each block as a file named by its CID and checks the answer', async () => {
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    const blocks = [block('first document'), { bytes, cid: rawCidOf(bytes) }];
    const fetchImpl = jest.fn().mockResolvedValue(echo(blocks));
    const { pinner } = pinnerWith(fetchImpl);

    const outcomes = await pinner.pin(blocks);

    expect(outcomes).toEqual(
      blocks.map((it) => ({ cid: it.cid, status: 'pinned' }))
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://ipfs-api.example.test${RAW_BLOCK_ADD_PATH}`);
    expect(RAW_BLOCK_ADD_PATH).toContain('cid-version=1');
    expect(RAW_BLOCK_ADD_PATH).toContain('raw-leaves=true');
    expect(RAW_BLOCK_ADD_PATH).toContain('chunker=size-1048576');
    expect(init.method).toBe('POST');
    const request = new Request(url, init);
    expect(request.headers.get('content-type')).toMatch(
      /^multipart\/form-data; boundary=.+/
    );
    const form = await request.formData();
    const files = form.getAll('file');
    expect(files).toHaveLength(blocks.length);
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      if (typeof file === 'string') throw new Error('Expected a file');
      expect(file.name).toBe(blocks[index].cid);
      expect(file.type).toBe('application/octet-stream');
      const body = Buffer.from(await file.arrayBuffer());
      expect(body).toEqual(blocks[index].bytes);
    }
  });

  it('retries a timed out response body with a fresh signal and files', async () => {
    const item = block('retry');
    const controller = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(controller.signal);
    try {
      const fetchImpl = jest
        .fn()
        .mockImplementationOnce(async (_url: string, init: RequestInit) => ({
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init.signal?.addEventListener(
                'abort',
                () => reject(new Error('timeout')),
                { once: true }
              );
              controller.abort();
            })
        }))
        .mockResolvedValueOnce(echo([item]));
      const { pinner } = pinnerWith(fetchImpl);
      await expect(pinner.pin([item])).resolves.toEqual([
        { cid: item.cid, status: 'pinned' }
      ]);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const [first, second] = fetchImpl.mock.calls;
      expect(first[1].signal.aborted).toBe(true);
      expect(second[1].signal.aborted).toBe(false);
      expect(second[1].body).not.toBe(first[1].body);
    } finally {
      timeout.mockRestore();
    }
  });

  it('stops the run when the node answers another CID', async () => {
    const it = block('a document');
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(answer([{ Name: it.cid, Hash: 'bafybeidagpbroot' }]));
    const { pinner } = pinnerWith(fetchImpl);

    await expect(pinner.pin([it])).rejects.toBeInstanceOf(PinMismatchError);
  });

  it('refuses bytes that are not the CID, empty or over one block, sending nothing', async () => {
    const wrong = { cid: block('one').cid, bytes: Buffer.from('another') };
    const empty = { cid: rawCidOf(Buffer.alloc(0)), bytes: Buffer.alloc(0) };
    const big = Buffer.alloc(MAX_BLOCK_BYTES + 1, 1);
    const tooBig = { cid: rawCidOf(big), bytes: big };
    const fetchImpl = jest.fn();
    const { pinner } = pinnerWith(fetchImpl);

    const outcomes = await pinner.pin([wrong, empty, tooBig]);

    expect(outcomes.map((it) => it.status)).toEqual([
      'refused',
      'refused',
      'refused'
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('takes a block of exactly one block size', async () => {
    const full = Buffer.alloc(MAX_BLOCK_BYTES, 7);
    const it = { cid: rawCidOf(full), bytes: full };
    const fetchImpl = jest.fn().mockResolvedValue(echo([it]));
    const { pinner } = pinnerWith(fetchImpl);

    await expect(pinner.pin([it])).resolves.toEqual([
      { cid: it.cid, status: 'pinned' }
    ]);
  });

  it('spaces adds by the API rate and sends each CID once', async () => {
    const blocks = ['a', 'b', 'c'].map(block);
    const fetchImpl = jest
      .fn()
      .mockImplementation(async (url: string, init: RequestInit) => {
        const form = await new Request(url, init).formData();
        const file = form.get('file');
        if (!file || typeof file === 'string') {
          throw new Error('Expected file');
        }
        return echo(blocks.filter((it) => it.cid === file.name));
      });
    const { pinner, sleeps } = pinnerWith(fetchImpl, { maxBatchFiles: 1 });

    const outcomes = await pinner.pin([...blocks, blocks[0]]);

    expect(outcomes).toEqual(
      blocks.map((it) => ({ cid: it.cid, status: 'pinned' }))
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([DEFAULT_MIN_INTERVAL_MS, DEFAULT_MIN_INTERVAL_MS]);
    expect(pinner.requestCount).toBe(3);
  });

  it('waits out a refusal for rate and asks again', async () => {
    const it = block('rate limited');
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(answer([], 503))
      .mockResolvedValueOnce(answer([], 429))
      .mockResolvedValueOnce(echo([it]));
    const { pinner, sleeps } = pinnerWith(fetchImpl);

    await expect(pinner.pin([it])).resolves.toEqual([
      { cid: it.cid, status: 'pinned' }
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps.slice(0, 1)).toEqual([15_000]);
  });

  it('sends nothing with no time left before its deadline', async () => {
    const it = block('too late');
    const fetchImpl = jest.fn();
    const { pinner } = pinnerWith(fetchImpl);

    const [outcome] = await pinner.pin([it], undefined, 1_000_000 + 500);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      cid: it.cid,
      status: 'failed',
      batch: 'no_time'
    });
  });

  it('asks again only if the wait ends before its deadline', async () => {
    const it = block('rate limited near the end');
    const fetchImpl = jest.fn().mockResolvedValue(answer([], 429));
    const { pinner, sleeps } = pinnerWith(fetchImpl);

    // 20 s left: the first wait (15 s) fits, the second (30 s) doesn't.
    const [outcome] = await pinner.pin([it], undefined, 1_000_000 + 20_000);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([15_000]);
    expect(outcome).toMatchObject({ status: 'failed', batch: 'failed' });
  });

  it('asks once when it may not wait', async () => {
    const it = block('rate limited once');
    const fetchImpl = jest.fn().mockResolvedValue(answer([], 429));
    const { pinner, sleeps } = pinnerWith(fetchImpl, { retryWaitsMs: [] });

    const [outcome] = await pinner.pin([it]);
    expect(outcome).toMatchObject({ cid: it.cid, status: 'failed' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('fails the batch on another refusal, and a file the node left out', async () => {
    const [a, b] = [block('a'), block('b')];
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(answer([], 500))
      .mockResolvedValueOnce(answer([{ Name: a.cid, Hash: a.cid }]));
    const { pinner } = pinnerWith(fetchImpl, { maxBatchFiles: 2 });

    const first = await pinner.pin([a, b]);
    expect(first.map((it) => it.status)).toEqual(['failed', 'failed']);

    const second = await pinner.pin([a, b]);
    expect(second).toEqual([
      { cid: a.cid, status: 'pinned' },
      {
        cid: b.cid,
        status: 'failed',
        reason: 'the node gave no answer for this file'
      }
    ]);
  });
});

describe('batchesOf', () => {
  it('splits by files and by bytes', () => {
    const blocks = ['aa', 'bb', 'cc', 'dd', 'ee'].map(block);
    expect(batchesOf(blocks, 2, 100).map((it) => it.length)).toEqual([2, 2, 1]);
    expect(batchesOf(blocks, 10, 4).map((it) => it.length)).toEqual([2, 2, 1]);
    // A block over the byte bound still goes, alone.
    expect(batchesOf(blocks, 10, 1).map((it) => it.length)).toEqual([
      1, 1, 1, 1, 1
    ]);
  });
});

describe('addedHashes', () => {
  it('reads the answer lines and skips the rest', () => {
    expect(
      addedHashes('{"Name":"x","Hash":"y"}\nnot json\n{"Bytes":3}\n\n')
    ).toEqual(new Map([['x', 'y']]));
  });
});
