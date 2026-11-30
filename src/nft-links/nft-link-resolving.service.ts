import {
  nftLinkResolver,
  NftLinkResolver
} from '@/nft-links/nft-link-resolver';
import {
  nftLinksDb,
  NftLinksDb,
  NftLinkResolutionLockLostError
} from '@/nft-links/nft-links.db';
import { Logger } from '@/logging';
import {
  wsListenersNotifier,
  WsListenersNotifier
} from '@/api/ws/ws-listeners-notifier';
import { validateLinkUrl } from '@/nft-links/nft-link-resolver.validator';
import { CanonicalLink, NormalizedNftCard } from '@/nft-links/types';
import { Time } from '@/time';
import { env } from '@/env';
import { RequestContext } from '@/request.context';
import { sqs, SQS } from '@/sqs';
import { NftLinkEntity } from '@/entities/INftLink';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { ApiNftLinkData } from '@/api/generated/models/ApiNftLinkData';
import { mapNftLinkEntityToApiLink } from '@/nft-links/nft-link-api.mapper';
import {
  mediaLinkUpdateDecision,
  recordMediaLinkUpdateDecision
} from '@/nft-links/nft-link-update-change';
import { nftLinkMediaPreviewService } from '@/nft-links/nft-link-media-preview.service';
import {
  getNftLinkResolutionBudget,
  nftLinkNotificationRead,
  NftLinkResolutionDeadlineError,
  nftLinkResolutionStage
} from '@/nft-links/resolution-budget';
import {
  isNftLinkRefreshDue,
  nextNftPageRetryState,
  nftPageRetryScope,
  RequiredNftPageNotFoundError
} from './nft-link-page-retry';
import { HttpError } from './lib/http';
import { categorizeNftLinkError } from '@/nft-links/nft-link-error-category';
import type { NftRefreshObserver } from '@/nft-links/nft-refresh-observer';
import type { OperationalDiagnostic } from '@/operational-errors';
import { isFoundationMediaUnavailable } from '@/nft-links/foundation-media-unavailable';

function nftResource(canonical: CanonicalLink): string | undefined {
  const identifiers = canonical.identifiers;
  if (identifiers.kind !== 'TOKEN') return undefined;
  if (!/^[A-Za-z0-9_.-]+$/.test(identifiers.chain)) return undefined;
  if (!/^0x[a-fA-F0-9]{40}$/.test(identifiers.contract)) return undefined;
  if (!/^\d{1,78}$/.test(identifiers.tokenId)) return undefined;
  return `${identifiers.chain}:${identifiers.contract}:${identifiers.tokenId}`;
}
function refreshStatus(error: unknown): number | undefined {
  if (error instanceof RequiredNftPageNotFoundError) return 404;
  if (error instanceof HttpError) return error.status;
  return undefined;
}
function refreshCategory(
  status: number | undefined,
  error: unknown
): OperationalDiagnostic['category'] {
  if (status === 429) return 'THROTTLED';
  if (status === 401 || status === 403) return 'ACCESS_DENIED';
  if (status) return 'HTTP_ERROR';
  if (error instanceof NftLinkResolutionDeadlineError) return 'TIMEOUT';
  return 'UNKNOWN';
}
function refreshDiagnostic(
  canonical: CanonicalLink,
  error: unknown
): OperationalDiagnostic {
  const httpStatus = refreshStatus(error);
  const diagnostic: OperationalDiagnostic = {
    category: refreshCategory(httpStatus, error),
    operation: 'NFT_REFRESH'
  };
  diagnostic.resource = nftResource(canonical);
  if (canonical.platform === 'TRANSIENT' || canonical.platform === 'MANIFOLD')
    diagnostic.provider = canonical.platform;
  if (httpStatus) diagnostic.httpStatus = httpStatus;
  return diagnostic;
}
function stopsImmediateRetry(
  error: unknown,
  canonical: CanonicalLink,
  attempt: number,
  maxAttempts: number
): boolean {
  if (error instanceof NftLinkResolutionDeadlineError) return true;
  if (attempt === maxAttempts) return true;
  if (isFoundationMediaUnavailable(error, canonical)) return true;
  return (
    error instanceof RequiredNftPageNotFoundError &&
    error.scopeHash === nftPageRetryScope(canonical)
  );
}
function persistedPageRetry(
  entity: NftLinkEntity,
  canonical: CanonicalLink,
  error: unknown,
  attemptedAt: number
): ReturnType<typeof nextNftPageRetryState> | null {
  if (isFoundationMediaUnavailable(error, canonical)) {
    return nextNftPageRetryState(
      entity,
      nftPageRetryScope(canonical),
      attemptedAt,
      undefined,
      'FOUNDATION_MEDIA_UNAVAILABLE'
    );
  }
  if (!(error instanceof RequiredNftPageNotFoundError)) return null;
  if (error.scopeHash !== nftPageRetryScope(canonical)) return null;
  return nextNftPageRetryState(entity, error.scopeHash, attemptedAt);
}

function preserveFoundationAsset(
  card: NormalizedNftCard,
  entity: NftLinkEntity
): NormalizedNftCard {
  const cached = entity.full_data?.asset;
  if (card.identifier.platform !== 'FOUNDATION' || !cached) return card;
  if (
    cached.tokenId &&
    card.asset.tokenId &&
    cached.tokenId !== card.asset.tokenId
  ) {
    return card;
  }
  return {
    ...card,
    asset: {
      ...card.asset,
      title: card.asset.title ?? cached.title,
      description: card.asset.description ?? cached.description,
      creator: card.asset.creator ?? cached.creator,
      collection: card.asset.collection ?? cached.collection
    }
  };
}

export class NftLinkResolvingService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly nftLinkResolver: NftLinkResolver,
    private readonly nftLinksDb: NftLinksDb,
    private readonly wsListenersNotifier: Pick<
      WsListenersNotifier,
      'notifyAboutNftLinkUpdate'
    >,
    private readonly sqs: SQS,
    private readonly refreshObserver?: NftRefreshObserver
  ) {}

  public async getLinkData(
    url: string,
    ctx: RequestContext
  ): Promise<ApiNftLinkData | null> {
    const canonical = validateLinkUrl(url);
    const canonicalId = canonical.canonicalId;
    const cachedData = await this.nftLinksDb.findByCanonicalId(
      canonicalId,
      ctx
    );
    let reasonForCacheRefresh;
    if (cachedData) {
      reasonForCacheRefresh = isNftLinkRefreshDue(
        cachedData,
        canonical,
        Time.currentMillis(),
        this.getUpdateMinInterval().toMillis()
      );
    } else {
      const identifiers = canonical.identifiers as any;
      await this.nftLinksDb.insertPendingOrDoNothing(
        {
          platform: canonical.platform,
          canonical_id: canonical.canonicalId,
          contract: identifiers.contract ?? null,
          chain: identifiers.chain ?? null,
          token: identifiers.tokenId ?? null,
          custom_id:
            identifiers.instanceSlug ??
            identifiers.instanceId ??
            identifiers.appId ??
            identifiers.customId ??
            null
        },
        ctx
      );
      reasonForCacheRefresh = true;
    }
    if (reasonForCacheRefresh) {
      const queueUrl = env.getStringOrNull(`NFT_LINK_REFRESH_SQS_QUEUE`);
      if (queueUrl) {
        if (!cachedData) {
          await giveReadReplicaTimeToCatchUp();
        }
        await this.sqs.send({
          message: { rawUrl: canonical.originalUrl },
          queue: queueUrl
        });
      } else {
        await this.attemptResolve(canonical.originalUrl, ctx);
      }
    }
    const entity = await this.nftLinksDb.findByCanonicalId(canonicalId, ctx);
    if (entity) {
      return this.entityToApiLink(entity);
    }
    return null;
  }

  public async ensureTrackingForUrls(urls: string[], ctx: RequestContext) {
    await this.trackUrls(urls, ctx, false);
  }

  public async refreshStaleTrackingForUrls(
    urls: string[],
    ctx: RequestContext
  ) {
    await this.trackUrls(urls, ctx, true);
  }

  public async attemptResolve(url: string, ctx: RequestContext) {
    const lockTTL = Time.millis(
      env.getIntOrNull('NFT_LINK_RESOLVER_LOCK_TTL') ??
        Time.minutes(2).toMillis()
    );
    const updateMinInterval = this.getUpdateMinInterval();

    this.logger.info(`Attempting to resolve ${url}`);
    let canonicalLink: CanonicalLink;
    try {
      canonicalLink = validateLinkUrl(url);
    } catch (e) {
      this.logger.error(
        `${url} didn't pass first level validation and should have never reached here`
      );
      return;
    }
    const entity = await nftLinkResolutionStage('lock', () =>
      this.nftLinksDb.lockForProcessing(
        { canonical: canonicalLink, lockTTL, updateMinInterval },
        ctx
      )
    );
    if (!entity) {
      this.logger.info(`Didn't find ready to process entity for url ${url}`);
      return;
    }
    const card = await this.resolveAndPersist(url, canonicalLink, entity, ctx);
    if (!card) return;
    try {
      await nftLinkResolutionStage('preview_enqueue', () =>
        nftLinkMediaPreviewService.onResolvedCard(
          card,
          ctx,
          getNftLinkResolutionBudget()?.signal
        )
      );
    } catch (previewErr) {
      this.logger.error(
        `Failed to enqueue/process NFT link media preview for ${url}`,
        previewErr
      );
    }
    this.logger.info(`Data for ${url} updated`);

    // Notification is best-effort and should not affect persisted resolution.
    try {
      const dataAfterUpdate = await nftLinkResolutionStage(
        'notification_data',
        () =>
          nftLinkNotificationRead(() =>
            getNftLinkResolutionBudget()
              ? this.nftLinksDb.findByCanonicalIdForNotification(
                  canonicalLink.canonicalId,
                  ctx
                )
              : this.nftLinksDb.findByCanonicalId(
                  canonicalLink.canonicalId,
                  ctx
                )
          )
      );
      if (dataAfterUpdate) {
        const data = this.entityToApiLink(dataAfterUpdate);
        // Every socket gets this frame, so send it only when what clients
        // see changed since the row this refresh locked.
        const decision = mediaLinkUpdateDecision(
          this.entityToApiLink(entity),
          data,
          Time.currentMillis(),
          Number(entity.is_locked_since)
        );
        recordMediaLinkUpdateDecision(decision);
        if (decision === 'unchanged') {
          // Staging (#2111): the refresh transaction already captured the
          // capable clients' frame in the outbox; keep waking it as before
          // and skip only the legacy direct broadcast.
          await nftLinkResolutionStage('notify', () =>
            this.wsListenersNotifier.notifyAboutNftLinkUpdate(data, ctx, {
              legacyBroadcast: false
            })
          );
          return;
        }
        // The worker reads the primary and sends the complete cached payload.
        if (!getNftLinkResolutionBudget()) {
          await giveReadReplicaTimeToCatchUp();
        }
        await nftLinkResolutionStage('notify', () =>
          this.wsListenersNotifier.notifyAboutNftLinkUpdate(data, ctx)
        );
      }
    } catch (notifyErr) {
      this.logger.error(`Failed to send WS notification for ${url}`, notifyErr);
    }
  }

  private async resolveAndPersist(
    url: string,
    canonical: CanonicalLink,
    entity: NftLinkEntity,
    ctx: RequestContext
  ): Promise<NormalizedNftCard | null> {
    const maxAttempts = 5;
    const retryDelay = Time.seconds(10);
    const budget = getNftLinkResolutionBudget();
    const lockStamp = entity.is_locked_since;
    if (lockStamp == null) throw new NftLinkResolutionLockLostError();
    let lastError: unknown;
    let lastAttempt = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        budget?.check();
        const card = preserveFoundationAsset(
          await nftLinkResolutionStage(`resolve_attempt_${attempt}`, () =>
            this.nftLinkResolver.resolve(url, ctx)
          ),
          entity
        );
        // Adapters may swallow individual RPC errors. Never persist a partial
        // result produced after cancellation as a successful refresh.
        budget?.check();
        await nftLinkResolutionStage('persist_success', () =>
          this.nftLinksDb.updateWithSuccess(card, lockStamp, ctx)
        );
        this.refreshObserver?.completed(canonical, entity, { success: true });
        return card;
      } catch (error) {
        if (error instanceof NftLinkResolutionLockLostError) throw error;
        lastError = error;
        lastAttempt = attempt;
        if (stopsImmediateRetry(error, canonical, attempt, maxAttempts)) break;
      }
      try {
        await nftLinkResolutionStage('retry_wait', () =>
          budget
            ? budget.waitToRetry(retryDelay.toMillis())
            : retryDelay.sleep()
        );
        const reportRetry = this.refreshObserver
          ? this.logger.warn.bind(this.logger)
          : this.logger.errorWithDiagnostic.bind(this.logger);
        reportRetry(
          {
            ...refreshDiagnostic(canonical, lastError),
            recovery: { state: 'pending', attempt, maxAttempts }
          },
          `Attempt #${attempt} of ${maxAttempts}. Failed to update url ${url}`,
          lastError
        );
      } catch (error) {
        lastError ??= error;
        break;
      }
    }
    // Preserve cached data and release the processing lock, just as for an
    // exhausted retry count. A later refresh can try again.
    const attemptedAt = Time.currentMillis();
    const retryState = persistedPageRetry(
      entity,
      canonical,
      lastError,
      attemptedAt
    );
    await nftLinkResolutionStage('persist_failure', () =>
      this.nftLinksDb.updateWithFailure(
        {
          canonicalId: canonical.canonicalId,
          lockStamp,
          attemptedAt,
          retryState,
          // A fixed category only; the upstream error text stays in logs.
          message: categorizeNftLinkError(lastError)
        },
        ctx
      )
    );
    // A required-page 404 records a demand-driven eligibility time, not a
    // scheduled retry. Other failures have exhausted this worker's attempts.
    this.refreshObserver?.completed(canonical, entity, {
      success: false,
      error: lastError
    });
    if (
      isFoundationMediaUnavailable(lastError, canonical) ||
      this.refreshObserver?.isExpectedFailure(lastError, canonical)
    ) {
      this.logger.warn({
        event: 'nft_refresh_failed',
        ...refreshDiagnostic(canonical, lastError)
      });
      return null;
    }
    this.logger.errorWithDiagnostic(
      {
        ...refreshDiagnostic(canonical, lastError),
        recovery: {
          state: retryState ? 'unknown' : 'exhausted',
          attempt: lastAttempt,
          ...(retryState
            ? { nextEligibleAt: new Date(retryState.notBefore).toISOString() }
            : { maxAttempts })
        }
      },
      `NFT refresh failed for ${url}`,
      lastError
    );
    return null;
  }
  private getUpdateMinInterval() {
    return Time.millis(
      env.getIntOrNull('NFT_LINK_RESOLVER_MIN_UPDATE_INTERVAL') ??
        Time.minutes(2).toMillis()
    );
  }

  private async trackUrls(
    urls: string[],
    ctx: RequestContext,
    refreshIfStale: boolean
  ) {
    const uniqueCanonicals = urls.reduce((acc, url) => {
      try {
        const canonical = validateLinkUrl(url);
        if (!acc.has(canonical.canonicalId)) {
          acc.set(canonical.canonicalId, canonical);
        }
      } catch (e) {
        // Best effort by design. Invalid or unsupported URLs are skipped.
      }
      return acc;
    }, new Map<string, CanonicalLink>());
    if (!uniqueCanonicals.size) {
      return;
    }

    const existingLinks = await this.nftLinksDb.findByCanonicalIds(
      Array.from(uniqueCanonicals.keys()),
      ctx
    );
    const existingByCanonicalId = new Map(
      existingLinks.map((it) => [it.canonical_id, it] as const)
    );

    const queueTargets: string[] = [];
    const missingCanonicals: CanonicalLink[] = [];
    for (const canonical of Array.from(uniqueCanonicals.values())) {
      const existing = existingByCanonicalId.get(canonical.canonicalId);
      if (!existing) {
        missingCanonicals.push(canonical);
        queueTargets.push(canonical.originalUrl);
        continue;
      }
      if (
        refreshIfStale &&
        isNftLinkRefreshDue(
          existing,
          canonical,
          Time.currentMillis(),
          this.getUpdateMinInterval().toMillis()
        )
      ) {
        queueTargets.push(canonical.originalUrl);
      }
    }
    if (missingCanonicals.length) {
      await Promise.all(
        missingCanonicals.map((canonical) => {
          const identifiers = canonical.identifiers as any;
          return this.nftLinksDb.insertPendingOrDoNothing(
            {
              platform: canonical.platform,
              canonical_id: canonical.canonicalId,
              contract: identifiers.contract ?? null,
              chain: identifiers.chain ?? null,
              token: identifiers.tokenId ?? null,
              custom_id:
                identifiers.instanceSlug ??
                identifiers.instanceId ??
                identifiers.appId ??
                identifiers.customId ??
                null
            },
            ctx
          );
        })
      );
    }

    if (!queueTargets.length) {
      return;
    }
    const queueUrl = env.getStringOrNull(`NFT_LINK_REFRESH_SQS_QUEUE`);
    if (queueUrl) {
      await Promise.all(
        queueTargets.map((rawUrl) =>
          this.sqs.send({
            message: { rawUrl },
            queue: queueUrl
          })
        )
      );
      return;
    }
    await Promise.all(
      queueTargets.map((rawUrl) => this.attemptResolve(rawUrl, ctx))
    );
  }

  private entityToApiLink(entity: NftLinkEntity): ApiNftLinkData {
    return mapNftLinkEntityToApiLink(entity);
  }
}

export const nftLinkResolvingService = new NftLinkResolvingService(
  nftLinkResolver,
  nftLinksDb,
  wsListenersNotifier,
  sqs
);
