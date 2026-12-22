import { routePublicNetworkToFixtures } from '@/tests/fixtures/public-network-fixture';
import { SingleHopFixture } from '@/tests/fixtures/single-hop-response';
import fetch from '@/http/request-once';
import {
  ArweaveFileUploader,
  ArweaveUploadHooks,
  ArweaveUploadState
} from '@/arweave';
import { ProfileCmsUploadsDb } from '@/profile-cms/profile-cms-uploads.db';
import {
  CMS_MAX_STORAGE_BYTES,
  cmsBytesHash,
  ProfileCmsPublicationStorage
} from './profile-cms-publication-storage';
import { CmsPackageV1 } from './protocol/v1';

const bytes = Buffer.from('{"content":"durable"}');
const receipt: CmsPackageV1['storage'][number] = {
  provider: 'arweave',
  uri: `ar://${'a'.repeat(43)}`,
  content_hash: cmsBytesHash(bytes),
  canonical: true,
  recorded_at: '2026-09-10T00:00:00.000Z'
};

describe('CMS durable storage', () => {
  let restoreNetwork: () => void;
  beforeEach(() => {
    restoreNetwork = routePublicNetworkToFixtures();
  });
  const originalKey = process.env.ARWEAVE_KEY;
  afterEach(() => {
    restoreNetwork();
    if (originalKey === undefined) delete process.env.ARWEAVE_KEY;
    else process.env.ARWEAVE_KEY = originalKey;
  });

  it('retains the lease while a cancelled initial checkpoint can still finish', async () => {
    process.env.ARWEAVE_KEY = 'configured-for-test';
    let finishWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    let started!: () => void;
    const checkpointStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const controller = new AbortController();
    const reason = new Error('upload deadline');
    let rejectUpload!: (error: Error) => void;
    let checkpointResult: Promise<unknown> | undefined;
    const uploads = {
      reserve: jest.fn().mockResolvedValue({ id: 'id', token: 'lease' }),
      saveState: jest.fn(async () => {
        started();
        await pendingWrite;
      }),
      complete: jest.fn(),
      release: jest.fn()
    };
    const uploader = {
      uploadFileWithTransactionId: jest.fn(
        async (_bytes: Buffer, _type: string, hooks: ArweaveUploadHooks) => {
          checkpointResult = hooks
            .onState(
              {
                chunkIndex: 0,
                transaction: { id: 'a'.repeat(43) },
                data_base64: bytes.toString('base64'),
                txPosted: false,
                lastRequestTimeEnd: 0,
                lastResponseStatus: 0,
                lastResponseError: ''
              },
              { signal: controller.signal }
            )
            .catch((error) => error);
          return new Promise<never>((_resolve, reject) => {
            rejectUpload = reject;
          });
        }
      )
    };
    const storage = new ProfileCmsPublicationStorage(
      uploads as unknown as ProfileCmsUploadsDb,
      uploader as unknown as ArweaveFileUploader
    );
    const outcome = storage
      .upload(
        {
          operationKey: 'cancelled-checkpoint',
          profileId: 'profile',
          packageDbId: 'draft',
          bytes
        },
        {}
      )
      .catch((error) => error);
    await checkpointStarted;
    controller.abort(reason);
    rejectUpload(reason);
    expect((await outcome).getStatusCode()).toBe(502);
    expect(uploads.release).not.toHaveBeenCalled();
    finishWrite();
    expect(await checkpointResult).toBe(reason);
    expect(uploads.complete).not.toHaveBeenCalled();
  });

  it('retrieves bounded bytes from an allowlisted gateway and checks their actual hash', async () => {
    const download = jest
      .fn()
      .mockImplementation(async () => new SingleHopFixture(bytes));
    const storage = new ProfileCmsPublicationStorage(
      undefined,
      undefined,
      download as unknown as typeof fetch
    );
    await expect(storage.verify(receipt)).resolves.toEqual(bytes);
    expect(download).toHaveBeenCalledWith(
      `https://arweave.net/raw/${'a'.repeat(43)}`,
      expect.objectContaining({
        redirect: 'manual',
        timeout: 8000,
        size: CMS_MAX_STORAGE_BYTES,
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('rejects unavailable bytes without accepting a declared receipt as proof', async () => {
    const download = jest
      .fn()
      .mockResolvedValue(new SingleHopFixture('', { status: 404 }));
    const storage = new ProfileCmsPublicationStorage(
      undefined,
      undefined,
      download as unknown as typeof fetch
    );
    await expect(storage.verify(receipt)).rejects.toMatchObject({
      code: 'cms_storage_pending'
    });
  });

  it('recovers pending HTTP 202 through another gateway without accepting pending bytes', async () => {
    const pending = new SingleHopFixture('pending', { status: 202 });
    const download = jest
      .fn()
      .mockResolvedValueOnce(pending)
      .mockImplementation(async () => new SingleHopFixture(bytes));
    const storage = new ProfileCmsPublicationStorage(
      undefined,
      undefined,
      download as unknown as typeof fetch
    );
    await expect(storage.verify(receipt)).resolves.toEqual(bytes);
    expect(download).toHaveBeenCalledTimes(2);
    expect(pending.body.readableDidRead).toBe(false);
  });

  it('rejects hash mismatches and unsupported URLs before following redirects or arbitrary hosts', async () => {
    const download = jest
      .fn()
      .mockImplementation(async () => new SingleHopFixture('different'));
    const storage = new ProfileCmsPublicationStorage(
      undefined,
      undefined,
      download as unknown as typeof fetch
    );
    await expect(storage.verify(receipt)).rejects.toMatchObject({
      code: 'cms_storage_hash_mismatch'
    });
    download.mockClear();
    await expect(
      storage.verify({
        ...receipt,
        uri: 'http://169.254.169.254/latest/meta-data'
      })
    ).rejects.toThrow('root IPFS or Arweave');
    expect(download).not.toHaveBeenCalled();
  });

  it('aborts a stalled gateway at the wall-clock deadline', async () => {
    jest.useFakeTimers();
    try {
      const download = jest.fn(
        (_url: string, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) =>
            options.signal.addEventListener('abort', () =>
              reject(new Error('aborted'))
            )
          )
      );
      const storage = new ProfileCmsPublicationStorage(
        undefined,
        undefined,
        download as unknown as typeof fetch
      );
      const result = expect(storage.verify(receipt)).rejects.toMatchObject({
        code: 'cms_storage_pending'
      });
      await jest.advanceTimersByTimeAsync(8000);
      await result;
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops at a storage byte-policy rejection while preserving the API error contract', async () => {
    const download = jest.fn().mockImplementation(
      async () =>
        new SingleHopFixture('', {
          headers: { 'content-length': String(CMS_MAX_STORAGE_BYTES + 1) }
        })
    );
    const storage = new ProfileCmsPublicationStorage(
      undefined,
      undefined,
      download as unknown as typeof fetch
    );
    await expect(storage.verify(receipt)).rejects.toMatchObject({
      code: 'cms_storage_pending'
    });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized native identifiers before making a gateway request', async () => {
    const download = jest.fn();
    const storage = new ProfileCmsPublicationStorage(
      undefined,
      undefined,
      download as unknown as typeof fetch
    );
    await expect(
      storage.verify({ ...receipt, uri: 'ipfs://b' + 'a'.repeat(257) })
    ).rejects.toThrow('root IPFS or Arweave');
    expect(download).not.toHaveBeenCalled();
  });

  it('returns a durable reservation receipt on retries without paying for another upload', async () => {
    process.env.ARWEAVE_KEY = 'configured-for-test';
    const uploads = {
      reserve: jest.fn().mockResolvedValue({ id: 'id', receipt }),
      complete: jest.fn(),
      release: jest.fn()
    };
    const uploader = { uploadFileWithTransactionId: jest.fn() };
    const storage = new ProfileCmsPublicationStorage(
      uploads as unknown as ProfileCmsUploadsDb,
      uploader as unknown as ArweaveFileUploader
    );
    await expect(
      storage.upload(
        {
          operationKey: 'draft:body:hash',
          profileId: 'profile',
          packageDbId: 'draft',
          bytes
        },
        {}
      )
    ).resolves.toEqual(receipt);
    expect(uploader.uploadFileWithTransactionId).not.toHaveBeenCalled();
  });

  it('rejects oversized uploads before quota reservation or network activity', async () => {
    const uploads = { reserve: jest.fn() };
    const storage = new ProfileCmsPublicationStorage(
      uploads as unknown as ProfileCmsUploadsDb
    );
    await expect(
      storage.upload(
        {
          operationKey: 'oversize',
          profileId: 'profile',
          packageDbId: 'draft',
          bytes: Buffer.alloc(CMS_MAX_STORAGE_BYTES + 1)
        },
        {}
      )
    ).rejects.toThrow('2 MiB');
    expect(uploads.reserve).not.toHaveBeenCalled();
  });

  it('resumes the same signed transaction and original manifest bytes after a receipt commit failure', async () => {
    process.env.ARWEAVE_KEY = 'configured-for-test';
    let savedState: ArweaveUploadState | undefined;
    let transactionsCreated = 0;
    const uploads = {
      reserve: jest.fn(async () => ({
        id: 'id',
        token: 'new-lease',
        uploadState: savedState
      })),
      saveState: jest.fn(async (_reservation, state: ArweaveUploadState) => {
        savedState = state;
      }),
      complete: jest
        .fn()
        .mockRejectedValueOnce(new Error('database unavailable after submit'))
        .mockResolvedValue(undefined),
      release: jest.fn()
    };
    const submittedIds: string[] = [];
    const uploader = {
      uploadFileWithTransactionId: jest.fn(
        async (body: Buffer, _type: string, hooks: ArweaveUploadHooks) => {
          const state = hooks.savedState ?? {
            chunkIndex: 0,
            transaction: { id: String(++transactionsCreated).repeat(43) },
            lastRequestTimeEnd: 0,
            lastResponseError: '',
            lastResponseStatus: 0,
            txPosted: false,
            data_base64: body.toString('base64')
          };
          await hooks.onState(state, { signal: new AbortController().signal });
          submittedIds.push(state.transaction.id);
          await hooks.onState(
            { ...state, txPosted: true },
            { signal: new AbortController().signal }
          );
          return { transaction_id: state.transaction.id, url: '' };
        }
      )
    };
    const storage = new ProfileCmsPublicationStorage(
      uploads as unknown as ProfileCmsUploadsDb,
      uploader as unknown as ArweaveFileUploader
    );
    const params = {
      operationKey: 'signed-manifest',
      profileId: 'profile',
      packageDbId: 'draft',
      bytes
    };
    await expect(storage.upload(params, {})).rejects.toThrow(
      'Failed to upload'
    );
    expect(uploads.release).not.toHaveBeenCalled();
    // The next request can reconstruct unsigned timestamps differently. The
    // stored transaction, including its original bytes, remains authoritative.
    const resumed = await storage.upload(
      { ...params, bytes: Buffer.from('new request timestamp') },
      {}
    );
    expect(transactionsCreated).toBe(1);
    expect(submittedIds).toEqual(['1'.repeat(43), '1'.repeat(43)]);
    expect(resumed).toMatchObject({
      uri: `ar://${'1'.repeat(43)}`,
      content_hash: cmsBytesHash(bytes)
    });
    expect(uploads.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'id' }),
      resumed,
      {}
    );
  });

  it('releases an unused lease when the initial signed transaction cannot be persisted', async () => {
    process.env.ARWEAVE_KEY = 'configured-for-test';
    const uploads = {
      reserve: jest.fn().mockResolvedValue({ id: 'id', token: 'lease' }),
      saveState: jest.fn().mockRejectedValue(new Error('database unavailable')),
      release: jest.fn()
    };
    const submit = jest.fn();
    const uploader = {
      uploadFileWithTransactionId: jest.fn(
        async (_body: Buffer, _type: string, hooks: ArweaveUploadHooks) => {
          await hooks.onState(
            {
              chunkIndex: 0,
              transaction: { id: 'a'.repeat(43) },
              lastRequestTimeEnd: 0,
              lastResponseError: '',
              lastResponseStatus: 0,
              txPosted: false,
              data_base64: bytes.toString('base64')
            },
            { signal: new AbortController().signal }
          );
          submit();
          return { transaction_id: 'a'.repeat(43), url: '' };
        }
      )
    };
    const storage = new ProfileCmsPublicationStorage(
      uploads as unknown as ProfileCmsUploadsDb,
      uploader as unknown as ArweaveFileUploader
    );
    await expect(
      storage.upload(
        {
          operationKey: 'body',
          profileId: 'profile',
          packageDbId: 'draft',
          bytes
        },
        {}
      )
    ).rejects.toThrow('Failed to upload');
    expect(submit).not.toHaveBeenCalled();
    expect(uploads.release).toHaveBeenCalledWith(
      { id: 'id', token: 'lease' },
      {}
    );
  });
});
