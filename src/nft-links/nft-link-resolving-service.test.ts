import { NftLinkResolvingService } from '@/nft-links/nft-link-resolving.service';
import { NftLinkResolver } from '@/nft-links/nft-link-resolver';
import {
  NftLinksDb,
  NftLinkResolutionLockLostError
} from '@/nft-links/nft-links.db';
import { SQS } from '@/sqs';
import { nftLinkMediaPreviewService } from '@/nft-links/nft-link-media-preview.service';
import { withNftLinkResolutionBudget } from '@/nft-links/resolution-budget';
import { validateLinkUrl } from '@/nft-links/nft-link-resolver.validator';
import { NormalizedNftCard } from '@/nft-links/types';
import {
  nextNftPageRetryState,
  nftPageRetryScope,
  RequiredNftPageNotFoundError
} from './nft-link-page-retry';
import { env } from '@/env';
import { nftRefreshObserver } from '@/nftLinkRefresherLoop/refresh-outcome';
import type { NftRefreshObserver } from '@/nft-links/nft-refresh-observer';
import { HttpError } from './lib/http';
import { FoundationMediaUnavailableError } from '@/nft-links/foundation-media-unavailable';
import {
  readNftPageRetryState,
  isNftLinkRefreshDue
} from './nft-link-page-retry';

jest.mock('@/logging', () => ({
  Logger: {
    get: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      errorWithDiagnostic: jest.fn(),
      debug: jest.fn()
    })
  }
}));

jest.mock('@/nft-links/nft-link-api.mapper', () => ({
  mapNftLinkEntityToApiLink: () => ({ canonical_id: 'test' })
}));

const url =
  'https://opensea.io/assets/ethereum/0x1111111111111111111111111111111111111111/1';
const card: NormalizedNftCard = {
  identifier: validateLinkUrl(url),
  asset: { media: { kind: 'image', imageUrl: 'https://example.com/nft.png' } },
  market: { saleType: 'UNKNOWN' },
  links: { viewUrl: url }
};

function setup(observer?: NftRefreshObserver) {
  const resolver = { resolve: jest.fn().mockResolvedValue(card) };
  const db = {
    lockForProcessing: jest.fn().mockResolvedValue({
      canonical_id: card.identifier.canonicalId,
      is_locked_since: 123,
      last_tried_to_update: 0,
      last_successfully_updated: null,
      failed_since: null
    }),
    updateWithSuccess: jest.fn().mockResolvedValue(undefined),
    updateWithFailure: jest.fn().mockResolvedValue(undefined),
    findByCanonicalId: jest.fn().mockResolvedValue(null),
    findByCanonicalIds: jest.fn().mockResolvedValue([]),
    insertPendingOrDoNothing: jest.fn().mockResolvedValue(undefined)
  };
  const notificationDb = {
    ...db,
    findByCanonicalIdForNotification: db.findByCanonicalId
  };
  const notifier = {
    notifyAboutNftLinkUpdate: jest.fn().mockResolvedValue(undefined)
  };
  const queue = { send: jest.fn().mockResolvedValue(undefined) };
  const service = new NftLinkResolvingService(
    resolver as unknown as NftLinkResolver,
    notificationDb as unknown as NftLinksDb,
    notifier,
    queue as unknown as SQS,
    observer
  );
  return { resolver, db, notifier, service, queue };
}

describe('NFT link refresh retries and persistence', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OPS_ENVIRONMENT: 'prod'
    });
    jest.useFakeTimers();
    jest
      .spyOn(nftLinkMediaPreviewService, 'onResolvedCard')
      .mockResolvedValue(undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('counts a refresh that succeeds after a retry exactly once and does not notify for retry attempts', async () => {
    const observer = {
      completed: jest.fn(),
      isExpectedFailure: nftRefreshObserver.isExpectedFailure
    };
    const { resolver, service } = setup(observer);
    resolver.resolve.mockRejectedValueOnce(
      new HttpError(503, url, 'provider unavailable', url)
    );
    const run = service.attemptResolve(url, {});
    await jest.advanceTimersByTimeAsync(10_000);
    await run;
    expect(observer.completed).toHaveBeenCalledTimes(1);
    expect(observer.completed.mock.calls[0][2]).toEqual({ success: true });
    expect((service as any).logger.errorWithDiagnostic).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'records Foundation media unavailability once and preserves cached state (%s)',
    async (cached) => {
      const page = validateLinkUrl(
        cached
          ? 'https://foundation.app/mint/eth/0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f/1'
          : 'https://foundation.app/mint/eth/0x79be6e08fa6f72f7ca8e25a4f752f96ee3ec4fe3/4'
      );
      const observer = {
        completed: jest.fn(),
        isExpectedFailure: nftRefreshObserver.isExpectedFailure
      };
      const { resolver, db, service, notifier } = setup(observer);
      const row = {
        canonical_id: page.canonicalId,
        is_locked_since: 123,
        last_tried_to_update: 0,
        failed_since: null,
        last_successfully_updated: cached ? 100 : null,
        full_data: cached ? card : null,
        media_uri: cached ? 'https://example.com/original.jpg' : null,
        media_preview_status: cached ? 'READY' : null,
        media_preview_card_url: cached ? 'https://example.com/card.webp' : null
      };
      const before = { ...row };
      db.lockForProcessing.mockResolvedValue(row);
      resolver.resolve.mockRejectedValue(
        new FoundationMediaUnavailableError(page.canonicalId)
      );
      await service.attemptResolve(page.originalUrl, {});
      expect(resolver.resolve).toHaveBeenCalledTimes(1);
      expect(db.updateWithSuccess).not.toHaveBeenCalled();
      expect(db.updateWithFailure).toHaveBeenCalledTimes(1);
      expect(row).toEqual(before);
      expect(nftLinkMediaPreviewService.onResolvedCard).not.toHaveBeenCalled();
      expect(notifier.notifyAboutNftLinkUpdate).not.toHaveBeenCalled();
      expect(observer.completed).toHaveBeenCalledTimes(1);
      expect(
        (service as any).logger.errorWithDiagnostic
      ).not.toHaveBeenCalled();
      const failure = db.updateWithFailure.mock.calls[0][0];
      expect(failure).toMatchObject({
        canonicalId: page.canonicalId,
        lockStamp: 123,
        message: 'MEDIA_UNAVAILABLE',
        retryState: { code: 'FOUNDATION_MEDIA_UNAVAILABLE', streak: 1 }
      });
      const failedRow = {
        ...row,
        failed_since: failure.attemptedAt,
        last_tried_to_update: failure.attemptedAt,
        refresh_retry_state: failure.retryState
      };
      expect(
        readNftPageRetryState(
          failedRow,
          nftPageRetryScope(page),
          'FOUNDATION_MEDIA_UNAVAILABLE'
        )
      ).toEqual(failure.retryState);
      expect(
        isNftLinkRefreshDue(
          failedRow,
          page,
          failure.attemptedAt + 130_000,
          120_000
        )
      ).toBe(false);
      expect(
        isNftLinkRefreshDue(
          failedRow,
          page,
          failure.retryState.notBefore,
          120_000
        )
      ).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  it('keeps Foundation missing-media outcomes quiet for synchronous callers too', async () => {
    const page = validateLinkUrl(
      'https://foundation.app/mint/eth/0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f/1'
    );
    const { resolver, service } = setup();
    resolver.resolve.mockRejectedValue(
      new FoundationMediaUnavailableError(page.canonicalId)
    );
    await service.attemptResolve(page.originalUrl, {});
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect((service as any).logger.errorWithDiagnostic).not.toHaveBeenCalled();
  });

  it('retains cached Foundation descriptive fields when fresh media has no title', async () => {
    const page = validateLinkUrl(
      'https://foundation.app/mint/eth/0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f/1'
    );
    const { resolver, db, service } = setup();
    const fresh = { ...card, identifier: page };
    db.lockForProcessing.mockResolvedValue({
      canonical_id: page.canonicalId,
      is_locked_since: 123,
      full_data: {
        ...fresh,
        asset: {
          ...fresh.asset,
          title: 'Born Again #1',
          description: 'Cached description'
        }
      }
    });
    resolver.resolve.mockResolvedValue(fresh);
    await service.attemptResolve(page.originalUrl, {});
    expect(db.updateWithSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        asset: expect.objectContaining({
          title: 'Born Again #1',
          description: 'Cached description',
          media: fresh.asset.media
        })
      }),
      123,
      {}
    );
  });

  it.each([{}, { asset: null }])(
    'recovers a malformed cached Foundation card without discarding fresh media: %j',
    async (fullData) => {
      const page = validateLinkUrl(
        'https://foundation.app/mint/eth/0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f/1'
      );
      const { resolver, db, service } = setup();
      const fresh = { ...card, identifier: page };
      db.lockForProcessing.mockResolvedValue({
        canonical_id: page.canonicalId,
        is_locked_since: 123,
        full_data: fullData
      });
      resolver.resolve.mockResolvedValue(fresh);
      await service.attemptResolve(page.originalUrl, {});
      expect(resolver.resolve).toHaveBeenCalledTimes(1);
      expect(db.updateWithSuccess).toHaveBeenCalledWith(fresh, 123, {});
      expect(db.updateWithFailure).not.toHaveBeenCalled();
    }
  );

  it.each([
    { cachedToken: '1', freshToken: '0', preserve: false },
    { cachedToken: '0', freshToken: '1', preserve: false },
    { cachedToken: '0', freshToken: '0', preserve: true },
    { cachedToken: '1', freshToken: '1', preserve: true },
    { cachedToken: undefined, freshToken: '1', preserve: true },
    { cachedToken: '1', freshToken: undefined, preserve: true }
  ])(
    'preserves contract-only Foundation descriptions only for compatible token identity: %j',
    async ({ cachedToken, freshToken, preserve }) => {
      const page = validateLinkUrl(
        'https://foundation.app/mint/eth/0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f'
      );
      const { resolver, db, service } = setup();
      const fresh = {
        ...card,
        identifier: page,
        asset: { ...card.asset, tokenId: freshToken }
      };
      const descriptions = {
        title: 'Cached token title',
        description: 'Cached token description',
        creator: { name: 'Cached creator' },
        collection: { name: 'Cached collection' }
      };
      db.lockForProcessing.mockResolvedValue({
        canonical_id: page.canonicalId,
        is_locked_since: 123,
        full_data: {
          ...fresh,
          asset: { ...fresh.asset, ...descriptions, tokenId: cachedToken }
        }
      });
      resolver.resolve.mockResolvedValue(fresh);
      await service.attemptResolve(page.originalUrl, {});
      expect(db.updateWithSuccess).toHaveBeenCalledTimes(1);
      const saved = db.updateWithSuccess.mock.calls[0][0];
      expect(saved.asset).toEqual(
        preserve ? { ...fresh.asset, ...descriptions } : fresh.asset
      );
      expect(db.updateWithFailure).not.toHaveBeenCalled();
    }
  );

  it.each([
    new Error('RPC unavailable'),
    new HttpError(503, 'https://example.com/token.json', 'gateway unavailable'),
    new HttpError(404, 'https://example.com/token.json', 'gateway missing')
  ])(
    'retains Foundation retries and operational errors for upstream failures: %s',
    async (failure) => {
      const page = validateLinkUrl(
        'https://foundation.app/mint/eth/0x79be6e08fa6f72f7ca8e25a4f752f96ee3ec4fe3/4'
      );
      const { resolver, db, service } = setup();
      resolver.resolve.mockRejectedValue(failure);
      const operation = service.attemptResolve(page.originalUrl, {});
      await jest.advanceTimersByTimeAsync(40_000);
      await operation;
      expect(resolver.resolve).toHaveBeenCalledTimes(5);
      expect(db.updateWithFailure).toHaveBeenCalledWith(
        expect.objectContaining({ retryState: null }),
        {}
      );
      expect((service as any).logger.errorWithDiagnostic).toHaveBeenCalled();
    }
  );

  it('allows Foundation metadata to recover after a transient gateway failure', async () => {
    const page = validateLinkUrl(
      'https://foundation.app/mint/eth/0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f/1'
    );
    const { resolver, db, service } = setup();
    resolver.resolve
      .mockRejectedValueOnce(
        new HttpError(
          503,
          'https://example.com/token.json',
          'gateway unavailable'
        )
      )
      .mockResolvedValue({ ...card, identifier: page });
    const operation = service.attemptResolve(page.originalUrl, {});
    await jest.advanceTimersByTimeAsync(10_000);
    await operation;
    expect(resolver.resolve).toHaveBeenCalledTimes(2);
    expect(db.updateWithSuccess).toHaveBeenCalledTimes(1);
    expect(db.updateWithFailure).not.toHaveBeenCalled();
  });

  it('keeps expected missing pages quiet, preserves unexpected failures, and ignores skipped deliveries', async () => {
    const observer = {
      completed: jest.fn(),
      isExpectedFailure: nftRefreshObserver.isExpectedFailure
    };
    const { resolver, service, db } = setup(observer);
    const page = validateLinkUrl(
      'https://transient.xyz/mint/synthetic-fixture'
    );
    resolver.resolve.mockRejectedValue(
      new RequiredNftPageNotFoundError(nftPageRetryScope(page))
    );
    await service.attemptResolve(page.originalUrl, {});
    expect(observer.completed).toHaveBeenCalledTimes(1);
    expect((service as any).logger.errorWithDiagnostic).not.toHaveBeenCalled();
    db.lockForProcessing.mockResolvedValue(null);
    await service.attemptResolve(page.originalUrl, {});
    expect(observer.completed).toHaveBeenCalledTimes(1);
    db.lockForProcessing.mockResolvedValue({ is_locked_since: 123 });
    resolver.resolve.mockRejectedValue(new Error('unexpected defect'));
    const run = service.attemptResolve(url, {});
    await jest.advanceTimersByTimeAsync(40_000);
    await run;
    expect(observer.completed).toHaveBeenCalledTimes(2);
    expect((service as any).logger.errorWithDiagnostic).toHaveBeenCalledTimes(
      1
    );
  });

  it('does not record a completed outcome when persistence fails', async () => {
    const observer = {
      completed: jest.fn(),
      isExpectedFailure: nftRefreshObserver.isExpectedFailure
    };
    const { resolver, service, db } = setup(observer);
    resolver.resolve.mockRejectedValue(new Error('provider defect'));
    db.updateWithFailure.mockRejectedValue(new Error('database unavailable'));
    const run = service.attemptResolve(url, {}).catch((error) => error);
    await jest.advanceTimersByTimeAsync(40_000);
    expect(await run).toEqual(new Error('database unavailable'));
    expect(observer.completed).not.toHaveBeenCalled();
  });

  it('records failure once instead of persisting an adapter result returned after the deadline', async () => {
    const { resolver, db, service } = setup();
    resolver.resolve.mockImplementation(async () => {
      jest.setSystemTime(Date.now() + 1000);
      return card;
    });
    await withNftLinkResolutionBudget(500, () =>
      service.attemptResolve(url, {})
    );
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(db.updateWithSuccess).not.toHaveBeenCalled();
    expect(db.updateWithFailure).toHaveBeenCalledWith(
      {
        canonicalId: card.identifier.canonicalId,
        message: 'TIMEOUT',
        lockStamp: 123,
        attemptedAt: expect.any(Number),
        retryState: null
      },
      {}
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops retrying when the remaining budget cannot cover the backoff and another RPC', async () => {
    const { resolver, db, service } = setup();
    resolver.resolve.mockRejectedValue(new Error('slow RPC'));
    await withNftLinkResolutionBudget(12_000, () =>
      service.attemptResolve(url, {})
    );
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(db.updateWithFailure).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('preserves the provider failure when the retry budget ends before the wait', async () => {
    const { resolver, db, service } = setup();
    const providerFailure = new HttpError(429, url, 'rate limited', url);
    resolver.resolve.mockRejectedValue(providerFailure);

    await withNftLinkResolutionBudget(12_000, () =>
      service.attemptResolve(url, {})
    );

    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(db.updateWithFailure).toHaveBeenCalledWith(
      // Only a fixed category is stored; upstream text stays in logs.
      expect.objectContaining({ message: 'FETCH_FAILED' }),
      {}
    );
    expect((service as any).logger.errorWithDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        httpStatus: 429,
        recovery: expect.objectContaining({ state: 'exhausted', attempt: 1 })
      }),
      expect.any(String),
      providerFailure
    );
  });

  it.each([
    new Error('provider unavailable'),
    new Error('execution reverted'),
    new HttpError(429, url, 'rate limited', url),
    new HttpError(503, url, 'provider unavailable', url),
    new HttpError(
      404,
      'https://example.com/asset.json',
      'asset missing',
      'https://example.com/asset.json'
    )
  ])(
    'preserves five attempts and four waits for other failures without a worker budget: %s',
    async (failure) => {
      const { resolver, db, service } = setup();
      resolver.resolve.mockRejectedValue(failure);
      const operation = service.attemptResolve(url, {});
      await jest.advanceTimersByTimeAsync(40_000);
      await operation;
      expect(resolver.resolve).toHaveBeenCalledTimes(5);
      expect(db.updateWithFailure).toHaveBeenCalledTimes(1);
      expect(db.updateWithFailure).toHaveBeenCalledWith(
        expect.objectContaining({ retryState: null }),
        {}
      );
      const alerts = (service as any).logger.errorWithDiagnostic.mock.calls;
      expect(alerts).toHaveLength(5);
      expect(alerts[0][0].recovery).toEqual({
        state: 'pending',
        attempt: 1,
        maxAttempts: 5
      });
      expect(alerts[4][0].recovery).toEqual({
        state: 'exhausted',
        attempt: 5,
        maxAttempts: 5
      });
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  it('persists one required-page failure per eligible run without immediate retries or cache replacement', async () => {
    const { resolver, db, service, notifier } = setup();
    const page = validateLinkUrl(
      'https://transient.xyz/mint/synthetic-fixture'
    );
    resolver.resolve.mockRejectedValue(
      new RequiredNftPageNotFoundError(nftPageRetryScope(page))
    );
    await service.attemptResolve(page.originalUrl, {});
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(db.updateWithFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        canonicalId: page.canonicalId,
        lockStamp: 123,
        retryState: expect.objectContaining({
          streak: 1,
          scopeHash: nftPageRetryScope(page),
          attemptedAt: Date.now()
        })
      }),
      {}
    );
    expect(db.updateWithSuccess).not.toHaveBeenCalled();
    expect(notifier.notifyAboutNftLinkUpdate).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    expect((service as any).logger.errorWithDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        httpStatus: 404,
        recovery: expect.objectContaining({ state: 'unknown', attempt: 1 })
      }),
      expect.any(String),
      expect.anything()
    );
  });

  it('propagates a failed failure-write for queue retry, and never acknowledges lost ownership as success', async () => {
    const { resolver, db, service } = setup();
    const page = validateLinkUrl(
      'https://transient.xyz/mint/synthetic-fixture'
    );
    resolver.resolve.mockRejectedValue(
      new RequiredNftPageNotFoundError(nftPageRetryScope(page))
    );
    const failure = new Error('synthetic persistence failure');
    db.updateWithFailure.mockRejectedValue(failure);
    await expect(service.attemptResolve(page.originalUrl, {})).rejects.toBe(
      failure
    );
    resolver.resolve.mockResolvedValue(card);
    db.updateWithSuccess.mockRejectedValue(
      new NftLinkResolutionLockLostError()
    );
    db.updateWithFailure.mockClear();
    await expect(service.attemptResolve(url, {})).rejects.toBeInstanceOf(
      NftLinkResolutionLockLostError
    );
    expect(db.updateWithFailure).not.toHaveBeenCalled();
  });

  it('does no provider work when the transactional eligibility/lock check skips a queued duplicate', async () => {
    const { db, service, resolver } = setup();
    db.lockForProcessing.mockResolvedValue(null);
    await service.attemptResolve(url, {});
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it('uses persisted policy for both API reads and batched refreshes, and retains demand-driven recovery', async () => {
    const { service, db, queue } = setup();
    const page = validateLinkUrl(
      'https://transient.xyz/mint/synthetic-fixture'
    );
    const attemptedAt = Date.now() - 130_000;
    const retry = nextNftPageRetryState(
      {
        last_tried_to_update: 0,
        failed_since: null,
        last_successfully_updated: null
      },
      nftPageRetryScope(page),
      attemptedAt,
      1
    );
    const row = {
      canonical_id: page.canonicalId,
      last_tried_to_update: attemptedAt,
      failed_since: attemptedAt,
      last_successfully_updated: null,
      refresh_retry_state: retry
    };
    db.findByCanonicalId.mockResolvedValue(row);
    db.findByCanonicalIds.mockResolvedValue([row]);
    const original = env.getStringOrNull.bind(env);
    jest
      .spyOn(env, 'getStringOrNull')
      .mockImplementation((key) =>
        key === 'NFT_LINK_REFRESH_SQS_QUEUE' ? 'synthetic-queue' : original(key)
      );
    const aliases = [
      page.originalUrl,
      page.originalUrl + '?utm_source=fixture'
    ];
    await service.getLinkData(page.originalUrl, {});
    await service.refreshStaleTrackingForUrls(aliases, {});
    await service.ensureTrackingForUrls(aliases, {});
    expect(queue.send).not.toHaveBeenCalled();
    jest.setSystemTime(retry.notBefore);
    await service.getLinkData(page.originalUrl, {});
    await service.refreshStaleTrackingForUrls(aliases, {});
    await service.ensureTrackingForUrls(aliases, {});
    expect(queue.send).toHaveBeenCalledTimes(2);
  });

  it('keeps persisted success when preview enqueue is cancelled', async () => {
    const { db, resolver, service } = setup();
    jest.mocked(nftLinkMediaPreviewService.onResolvedCard).mockImplementation(
      (_card, _ctx, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener(
            'abort',
            () => reject(new Error('cancelled')),
            { once: true }
          );
        })
    );
    const operation = withNftLinkResolutionBudget(100, () =>
      service.attemptResolve(url, {})
    );
    await jest.advanceTimersByTimeAsync(100);
    await operation;
    expect(db.updateWithSuccess).toHaveBeenCalledTimes(1);
    expect(db.updateWithFailure).not.toHaveBeenCalled();
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('notifies immediately with the primary metadata without a replica catch-up wait', async () => {
    const { db, notifier, service } = setup();
    db.findByCanonicalId.mockResolvedValue({ canonical_id: 'test' });
    const operation = withNftLinkResolutionBudget(90_000, () =>
      service.attemptResolve(url, {})
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(notifier.notifyAboutNftLinkUpdate).toHaveBeenCalledTimes(1);
    await operation;
    expect(db.updateWithSuccess).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps persisted success when the notification data read stalls, and ignores its late result', async () => {
    const { db, resolver, notifier, service } = setup();
    let completeRead: ((value: object) => void) | undefined;
    db.findByCanonicalId.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeRead = resolve;
        })
    );
    const operation = withNftLinkResolutionBudget(90_000, () =>
      service.attemptResolve(url, {})
    );
    await jest.advanceTimersByTimeAsync(5000);
    await operation;
    completeRead!({ canonical_id: 'test' });
    await jest.advanceTimersByTimeAsync(0);
    expect(notifier.notifyAboutNftLinkUpdate).not.toHaveBeenCalled();
    expect(db.updateWithSuccess).toHaveBeenCalledTimes(1);
    expect(db.updateWithFailure).not.toHaveBeenCalled();
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
