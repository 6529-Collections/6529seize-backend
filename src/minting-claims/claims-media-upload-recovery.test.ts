import { verifyClaimFile } from './claim-publication';
import { createHash } from 'node:crypto';
import { arweaveFileUploader, type ArweaveUploadState } from '@/arweave';
import { BadRequestException } from '@/exceptions';
import {
  ClaimMediaUploadRecovery,
  ClaimUploadYieldError,
  restoreClaimUploadState,
  type ClaimUploadRecoveryState
} from './claims-media-upload-recovery';

jest.mock('./claim-publication', () => ({ verifyClaimFile: jest.fn() }));
jest.mock('@/arweave', () => ({
  arweaveFileUploader: { uploadFileWithTransactionId: jest.fn() }
}));
const inputHash = 'b'.repeat(64);
const tx = 'a'.repeat(43);
const uploadState = (chunkIndex = 0): ArweaveUploadState => ({
  transaction: { id: tx },
  data_base64: '',
  chunkIndex,
  txPosted: true,
  lastRequestTimeEnd: 0,
  lastResponseStatus: 200,
  lastResponseError: ''
});

describe('claim upload durable recovery', () => {
  const upload = jest.mocked(arweaveFileUploader.uploadFileWithTransactionId);
  beforeEach(() => jest.resetAllMocks());

  function fixture(saved?: unknown) {
    const persisted: ClaimUploadRecoveryState[] = [];
    const persist = jest.fn(async (state: ClaimUploadRecoveryState) => {
      persisted.push(structuredClone(state));
    });
    const controller = new AbortController();
    const recovery = new ClaimMediaUploadRecovery(
      restoreClaimUploadState(saved, inputHash),
      persist,
      controller.signal
    );
    return { recovery, persisted, persist, controller };
  }

  it('persists the signed transaction before submission and resumes its acknowledged prefix', async () => {
    const first = fixture();
    upload.mockImplementationOnce(
      async (_bytes, _type, hooks, _tags, options) => {
        expect(options!.signal).toBe(first.controller.signal);
        await hooks!.onState(uploadState(0), {
          signal: new AbortController().signal
        });
        expect(
          first.persisted.at(-1)!.files.animation!.upload!.transaction.id
        ).toBe(tx);
        await hooks!.onState(uploadState(735), {
          signal: new AbortController().signal
        });
        throw new Error('network failure');
      }
    );
    await first.recovery.begin();
    await expect(
      first.recovery.publishFile(
        'animation',
        Buffer.from('original video'),
        'video/mp4',
        'https://s3.example/video'
      )
    ).rejects.toThrow('network failure');
    const next = fixture(first.persisted.at(-1));
    upload.mockImplementationOnce(async (bytes, _type, hooks) => {
      expect(bytes.toString()).toBe('original video');
      expect(hooks!.savedState!.chunkIndex).toBe(735);
      expect(hooks!.savedState!.transaction.id).toBe(tx);
      return { url: `https://arweave.net/${tx}`, transaction_id: tx };
    });
    await next.recovery.begin();
    await next.recovery.publishFile(
      'animation',
      Buffer.from('original video'),
      'video/mp4',
      'https://s3.example/video'
    );
    expect(next.recovery.state.failures).toBe(0);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('rejects changed source bytes before resuming any network upload', async () => {
    const f = fixture();
    upload.mockRejectedValueOnce(new Error('interrupted'));
    await expect(
      f.recovery.publishFile(
        'image',
        Buffer.from('original'),
        'image/png',
        'https://s3.example/image'
      )
    ).rejects.toThrow('interrupted');
    const next = fixture(f.persisted.at(-1));
    await expect(
      next.recovery.publishFile(
        'image',
        Buffer.from('changed'),
        'image/png',
        'https://s3.example/image'
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('alerts once and replays only the signed prefix once before accepting a verified read', async () => {
    const notify = jest.fn();
    const signal = new AbortController().signal;
    let durable = restoreClaimUploadState(null, inputHash);
    const attempt = async () => {
      const worker = new ClaimMediaUploadRecovery(
        restoreClaimUploadState(durable, inputHash),
        async (state) => {
          durable = state;
        },
        signal,
        notify
      );
      await worker.publishFile(
        'metadata',
        Buffer.from('{}'),
        'application/json',
        'claim-metadata'
      );
      return worker.receipt('contract', 595, tx);
    };
    const start: (number | undefined)[] = [];
    upload.mockImplementation(async (_, __, hooks) => {
      expect(hooks?.requireChunks).toBe(true);
      start.push(hooks?.savedState?.chunkIndex);
      if (hooks?.savedState) expect(hooks.savedState.transaction.id).toBe(tx);
      await hooks!.onState(uploadState(1), { signal });
      return { url: 'https://arweave.net/' + tx, transaction_id: tx };
    });
    jest
      .mocked(verifyClaimFile)
      .mockRejectedValueOnce(new Error('missing'))
      .mockRejectedValueOnce(new Error('missing'));
    await expect(attempt()).rejects.toThrow('readback');
    await expect(attempt()).rejects.toThrow('readback');
    const receipt = await attempt();
    expect(start).toEqual([undefined, 0, 1]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(receipt).toMatchObject({
      status: 'verified',
      files: { metadata: { metadataBytes: 'e30=' } }
    });
    expect(
      restoreClaimUploadState(
        { ...receipt, newRequest: true, status: 'uploading' },
        inputHash
      ).files
    ).toEqual({});
  });

  it('retains checked media across metadata delays and only reuses identical bytes and IDs', async () => {
    const first = fixture();
    const bytes = Buffer.from('video');
    await first.recovery.verifyReuse('animation', tx, bytes);
    await first.recovery.verifyReuse('image', 'ipfs://example', bytes);
    expect(verifyClaimFile).toHaveBeenCalledTimes(1);
    const second = fixture(first.persisted.at(-1));
    await second.recovery.verifyReuse('animation', tx, bytes);
    expect(verifyClaimFile).toHaveBeenCalledTimes(1);
    await second.recovery.verifyReuse('animation', tx, Buffer.from('changed'));
    await second.recovery.verifyReuse('animation', 'x'.repeat(43), bytes);
    expect(verifyClaimFile).toHaveBeenCalledTimes(3);
  });

  it('isolates file delays and keeps the retry after a notification failure', async () => {
    const { controller, persist } = fixture();
    const notify = jest
      .fn()
      .mockRejectedValue(new Error('notification unavailable'));
    const worker = new ClaimMediaUploadRecovery(
      restoreClaimUploadState(null, inputHash),
      persist,
      controller.signal,
      notify
    );
    jest.mocked(verifyClaimFile).mockRejectedValue(new Error('pending'));
    const bytes = Buffer.from('art');
    for (const kind of ['image', 'animation'] as const) {
      await expect(worker.verifyReuse(kind, tx, bytes)).rejects.toMatchObject({
        delaySeconds: 10
      });
    }
    expect(notify).toHaveBeenCalledTimes(2);
    await expect(
      worker.verifyReuse('image', 'https://arweave.net/broken', bytes)
    ).rejects.toThrow('Invalid reused');
    await expect(worker.verifyReuse('image', 'invalid', bytes)).rejects.toThrow(
      'Invalid reused'
    );
    expect(verifyClaimFile).toHaveBeenCalledTimes(2);
  });

  it('stops before submission if the first durable checkpoint fails', async () => {
    const f = fixture();
    f.persist.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(
      f.recovery.publishFile(
        'animation',
        Buffer.from('video'),
        'video/mp4',
        'source'
      )
    ).rejects.toThrow('database unavailable');
    expect(upload).not.toHaveBeenCalled();
  });

  it('keeps a 226 MB source out of checkpoint JSON', async () => {
    const f = fixture();
    const video = Buffer.alloc(226000000, 7);
    upload.mockImplementationOnce(async (bytes, _type, hooks) => {
      expect(bytes).toBe(video);
      await hooks!.onState(uploadState(1), {
        signal: new AbortController().signal
      });
      return { url: `https://arweave.net/${tx}`, transaction_id: tx };
    });
    await f.recovery.publishFile(
      'animation',
      video,
      'video/mp4',
      'existing-s3-url'
    );
    expect(JSON.stringify(f.persisted.at(-1)).length).toBeLessThan(5000);
    expect(f.recovery.state.files.animation!.sha256).toBe(
      createHash('sha256').update(video).digest('hex')
    );
  });

  it('resumes the exact metadata bytes even when regenerated metadata changes across a month boundary', async () => {
    const f = fixture();
    upload.mockRejectedValueOnce(new Error('receipt commit interrupted'));
    await expect(
      f.recovery.publishFile(
        'metadata',
        Buffer.from('{"month":"2026/11"}'),
        'application/json',
        'claim-metadata'
      )
    ).rejects.toThrow();
    const next = fixture(f.persisted.at(-1));
    upload.mockResolvedValueOnce({
      url: `https://arweave.net/${tx}`,
      transaction_id: tx
    });
    await next.recovery.publishFile(
      'metadata',
      Buffer.from('{"month":"2026/12"}'),
      'application/json',
      'claim-metadata'
    );
    expect(upload.mock.calls[1][0].toString()).toBe('{"month":"2026/11"}');
  });

  it('retains ownership while a cancelled checkpoint write is still in flight', async () => {
    const f = fixture();
    let settle!: () => void;
    const write = new Promise<void>((resolve) => {
      settle = resolve;
    });
    f.persist.mockImplementation(async (state) => {
      if (state.files.animation?.upload) await write;
    });
    upload.mockImplementationOnce(async (_bytes, _type, hooks) => {
      void hooks!.onState(uploadState(), { signal: f.controller.signal });
      await Promise.resolve();
      throw new ClaimUploadYieldError('handoff');
    });
    await expect(
      f.recovery.publishFile(
        'animation',
        Buffer.from('video'),
        'video/mp4',
        'source'
      )
    ).rejects.toThrow('handoff');
    let drained = false;
    const drain = f.recovery.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    settle();
    await drain;
    expect(drained).toBe(true);
  });

  it('charges a killed attempt without progress and rejects an exhausted recovery budget', async () => {
    const state = restoreClaimUploadState(null, inputHash);
    state.attemptActive = true;
    const f = fixture(state);
    await f.recovery.begin();
    expect(f.recovery.state.failures).toBe(1);
    f.recovery.state.failures = 10;
    await expect(f.recovery.begin()).rejects.toThrow('budget exhausted');
  });

  it('rejects malformed persisted state instead of signing a replacement', () => {
    expect(() => restoreClaimUploadState('{bad json', inputHash)).toThrow(
      'Invalid persisted'
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it('initializes a complete fresh recovery envelope when an admin request has no checkpoint', async () => {
    const f = fixture(null);
    await f.recovery.begin();
    expect(f.persisted[0]).toMatchObject({
      version: 1,
      failures: 0,
      attempts: 1,
      inputHash,
      files: {},
      attemptActive: true
    });
  });

  it('discards old signed artifacts only for an explicit new request with changed inputs', () => {
    const state = restoreClaimUploadState(null, inputHash);
    state.newRequest = true;
    state.files.metadata = {
      source: 'claim-metadata',
      sha256: inputHash,
      bytes: 2,
      contentType: 'application/json',
      metadataBytes: Buffer.from('{}').toString('base64'),
      upload: { ...uploadState(1), data_base64: '' }
    };
    const changed = restoreClaimUploadState(state, 'c'.repeat(64));
    expect(changed.inputHash).toBe('c'.repeat(64));
    expect(changed.files).toEqual({});
    expect(changed.newRequest).not.toBe(true);
    expect(state.files.metadata.upload!.transaction.id).toBe(tx);
    const unchanged = restoreClaimUploadState(state, inputHash);
    expect(unchanged.files.metadata!.upload!.transaction.id).toBe(tx);
    expect(unchanged.newRequest).toBe(false);
    expect(() => restoreClaimUploadState(unchanged, 'c'.repeat(64))).toThrow(
      'Invalid persisted'
    );
  });
});
