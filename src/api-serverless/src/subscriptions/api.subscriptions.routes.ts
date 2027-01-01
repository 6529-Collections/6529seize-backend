import { createHash } from 'node:crypto';
import { usesSubscriptionQueues } from '@/drop-forge/drop-forge.subscription-queue';
import { canonicalMemePhaseName } from '@/drop-forge/drop-forge.emma-phases';
import { prepareSubscriptionQueue } from './api.subscriptions.allowlist';
import { Request, Response } from 'express';
import * as Joi from 'joi';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  UnauthorisedException
} from '@/exceptions';
import { getNft } from '@/nftsLoop/db.nfts';
import { numbers } from '@/numbers';
import { evictRedisCacheForPathWithTimeout } from '@/redis';
import { invalidateUpcomingSubscriptionCaches } from '@/subscriptionsDaily/subscription-cache';
import { equalIgnoreCase } from '@/strings';
import { Timer } from '@/time';
import { Logger } from '@/logging';
import { asyncRouter } from '@/api/async.router';
import { getWalletOrThrow, needsAuthenticatedUser } from '@/api/auth/auth';
import { populateDistribution } from '@/api/distributions/api.distributions.service';
import { cacheRequest } from '@/api/request-cache';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { requireSubscriptionsAdmin } from '@/api/subscriptions/require-subscriptions-admin';
import {
  subscriptionCountRequestSchema,
  subscriptionToggleRequestSchema
} from '@/api/subscriptions/subscription-request-validation';
import {
  authenticateSubscriptionsAdmin,
  fetchPhaseName,
  fetchPhaseResults,
  getPublicSubscriptions,
  resetAllowlistRows,
  splitAllowlistResults,
  validateDistribution
} from '@/api/subscriptions/api.subscriptions.allowlist';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { latestTdhBlock } from '@/mint-log/mint-log-inputs';
import {
  loggedPreparationReset,
  loggedPreparationWrite
} from '@/mint-log/mint-log-preparation';
import { fetchConsolidationAddresses } from '@/api/subscriptions/api.subscriptions.db';
import { SIGNED_RECORDS_HEADER } from '@/signed-records/record-event';
import { isPrincipalId } from '@/subscriptions-identity/identity/identity-directory';
import type { SubscriptionChange } from '@/subscriptions-identity/records/subscription-records';
import { subscriptionChangeWriter } from '@/subscriptions-identity/records/subscription-writes';

const allowlistLogger = Logger.get('SUBSCRIPTIONS_ALLOWLIST');
const CACHE_EVICTION_TIMEOUT_MS = 1_500;

async function evictCacheWithContextLogging(
  context: string,
  cacheEviction: {
    label: string;
    path: string;
  }
) {
  const evictionResult = await evictRedisCacheForPathWithTimeout({
    path: cacheEviction.path,
    timeoutMs: CACHE_EVICTION_TIMEOUT_MS
  });

  if (evictionResult.success) {
    allowlistLogger.info(
      `[CACHE_EVICT_DONE] ${context} [cache ${cacheEviction.label}] [elapsed_ms ${
        evictionResult.elapsed_ms
      }]`
    );
  } else {
    allowlistLogger.warn(
      `[CACHE_EVICT_FAILED] ${context} [cache ${cacheEviction.label}] [elapsed_ms ${
        evictionResult.elapsed_ms
      }]`,
      'error' in evictionResult ? evictionResult.error : undefined
    );
  }
}

async function invalidateMintingClaimsPhaseCache(
  contract: string,
  tokenId: number
) {
  const cacheEvictions = [
    {
      label: 'minting-claims',
      path: `/api/minting-claims/${contract}/${tokenId}/`
    },
    {
      label: 'distribution-overview',
      path: `/api/distributions/${contract}/${tokenId}/overview`
    }
  ];

  await Promise.allSettled(
    cacheEvictions.map((cacheEviction) =>
      evictCacheWithContextLogging(
        `[contract ${contract}] [token_id ${tokenId}]`,
        cacheEviction
      )
    )
  );
}

async function invalidateSubscriptionCache(consolidationKey: string) {
  await invalidateUpcomingSubscriptionCaches([consolidationKey]);
}

const router = asyncRouter();

export default router;

router.post(
  `/:consolidation_key/subscription-mode`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        consolidation_key: string;
      },
      any,
      {
        automatic: boolean;
      },
      any,
      any
    >,
    res: Response
  ) {
    const consolidationKey = req.params.consolidation_key.toLowerCase();

    const walletInKey = await writeAccessOf(req, consolidationKey);
    const requestPayload = getValidatedByJoiOrThrow(
      req.body,
      Joi.object({
        automatic: Joi.boolean().required()
      })
    );
    const response = await writeSubscriptionChange(
      req,
      consolidationKey,
      walletInKey,
      {
        type: 'subs.mode',
        automatic: requestPayload.automatic
      }
    );
    await invalidateSubscriptionCache(consolidationKey);
    res.status(201).send(response);
  }
);

router.post(
  `/:consolidation_key/subscribe-all-editions`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        consolidation_key: string;
      },
      any,
      {
        subscribe_all_editions: boolean;
      },
      any,
      any
    >,
    res: Response
  ) {
    const consolidationKey = req.params.consolidation_key.toLowerCase();

    const walletInKey = await writeAccessOf(req, consolidationKey);
    const requestPayload = getValidatedByJoiOrThrow(
      req.body,
      Joi.object({
        subscribe_all_editions: Joi.boolean().required()
      })
    );
    const response = await writeSubscriptionChange(
      req,
      consolidationKey,
      walletInKey,
      {
        type: 'subs.all-editions',
        all: requestPayload.subscribe_all_editions
      }
    );
    await invalidateSubscriptionCache(consolidationKey);
    res.status(201).send(response);
  }
);

/**
 * A person's change, after the route's own checks: today's write, or the
 * signed record in the `x-6529-signed-records` header, by the switch state
 * (subscription-writes.ts).
 */
function writeSubscriptionChange(
  req: Request<any, any, any, any, any>,
  consolidationKey: string,
  walletInKey: boolean,
  change: SubscriptionChange
) {
  return subscriptionChangeWriter.write({
    routeKey: consolidationKey,
    wallet: getWalletOrThrow(req),
    walletInKey,
    signedRecords: req.get(SIGNED_RECORDS_HEADER),
    change
  });
}

/**
 * Whether the signed-in wallet is one of the key's wallets. A principal id
 * (after the switch an identity's own key) goes on to the change writer,
 * which checks the wallet's identity against it; any other key the wallet
 * is not in gets 403, as before.
 */
async function writeAccessOf(
  req: Request<any, any, any, any, any>,
  consolidationKey: string
): Promise<boolean> {
  if (await isAuthenticatedForConsolidationKey(req, consolidationKey)) {
    return true;
  }
  if (isPrincipalId(consolidationKey)) {
    return false;
  }
  throw new ForbiddenException(
    `User can only change subscription mode for their own consolidation`
  );
}

async function isAuthenticatedForConsolidationKey(
  req: Request,
  consolidationKey: string
) {
  const authenticatedWallet = getWalletOrThrow(req);
  const consolidationWallets =
    await fetchConsolidationAddresses(consolidationKey);
  return (
    consolidationWallets.some((wallet) =>
      equalIgnoreCase(wallet, authenticatedWallet)
    ) || equalIgnoreCase(consolidationKey, authenticatedWallet)
  );
}

router.post(
  `/:consolidation_key/subscription`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        consolidation_key: string;
      },
      any,
      {
        contract: string;
        token_id: number;
        subscribed: boolean;
      },
      any,
      any
    >,
    res: Response
  ) {
    const consolidationKey = req.params.consolidation_key.toLowerCase();
    const walletInKey = await writeAccessOf(req, consolidationKey);
    const requestPayload = getValidatedByJoiOrThrow(
      req.body,
      subscriptionToggleRequestSchema
    );
    const nft = await getNft(requestPayload.contract, requestPayload.token_id);
    if (nft) {
      throw new BadRequestException('NFT already released');
    }
    const response = await writeSubscriptionChange(
      req,
      consolidationKey,
      walletInKey,
      {
        type: 'subs.card',
        contract: requestPayload.contract,
        tokenId: requestPayload.token_id,
        subscribed: requestPayload.subscribed
      }
    );
    await invalidateSubscriptionCache(consolidationKey);
    res.status(201).send(response);
  }
);

router.post(
  `/:consolidation_key/subscription-count`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        consolidation_key: string;
      },
      any,
      {
        contract: string;
        token_id: number;
        count: number;
      },
      any,
      any
    >,
    res: Response
  ) {
    const consolidationKey = req.params.consolidation_key.toLowerCase();
    const walletInKey = await writeAccessOf(req, consolidationKey);
    const requestPayload = getValidatedByJoiOrThrow(
      req.body,
      subscriptionCountRequestSchema
    );
    const nft = await getNft(requestPayload.contract, requestPayload.token_id);
    if (nft) {
      throw new BadRequestException('NFT already released');
    }
    const response = await writeSubscriptionChange(
      req,
      consolidationKey,
      walletInKey,
      {
        type: 'subs.count',
        contract: requestPayload.contract,
        tokenId: requestPayload.token_id,
        count: requestPayload.count
      }
    );
    await invalidateSubscriptionCache(consolidationKey);
    res.status(201).send(response);
  }
);

// This internal Subscription Admin endpoint is intentionally omitted from
// the public OpenAPI spec (openapi.yaml).
router.get(
  `/allowlists/:contract/:token_id/:allowlist_id/:phase_id`,
  needsAuthenticatedUser(),
  // Authorize before cacheRequest(): cache hits are served before the handler.
  requireSubscriptionsAdmin(
    'Only Subscription Admins can download allowlists',
    UnauthorisedException
  ),
  cacheRequest(),
  async function (
    req: Request<
      {
        contract: string;
        token_id: string;
        allowlist_id: string;
        phase_id: string;
      },
      any,
      any,
      any
    >,
    res: Response<any>
  ) {
    const auth = req.headers.authorization ?? '';
    const contract = req.params.contract;
    const tokenIdStr = req.params.token_id;
    const allowlistId = req.params.allowlist_id;
    const phaseId = req.params.phase_id;
    const allowlistTimer = new Timer(
      `subscriptions-allowlist:${contract}:${tokenIdStr}:${allowlistId}:${phaseId}`
    );

    allowlistLogger.info(
      `[GET_START] [contract ${contract}] [token_id ${tokenIdStr}] [allowlist_id ${allowlistId}] [phase_id ${phaseId}]`
    );

    const tokenId = numbers.parseIntOrNull(tokenIdStr);
    if (tokenId === null) {
      return res.status(400).send({
        valid: false,
        statusText: 'Invalid token ID'
      });
    }

    allowlistTimer.start('validateDistribution');
    const validate = await validateDistribution(auth, allowlistId, phaseId);
    allowlistTimer.stop('validateDistribution');
    allowlistLogger.info(
      `[GET_VALIDATE_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [phase_id ${phaseId}] [${allowlistTimer.getReport()}]`
    );
    if (!validate.valid) {
      return res.status(400).send(validate);
    }

    const queued = usesSubscriptionQueues(contract, tokenId);
    const key = JSON.stringify([allowlistId, phaseId]);
    if (phaseId === 'public') {
      allowlistTimer.start('getPublicSubscriptions');
      const results = await loggedPreparationWrite({
        spec: adminWriteSpec({
          req,
          kind: 'dist.public',
          route: MINT_ADMIN_ROUTES.distPhase,
          card: mintCard(contract, tokenId),
          authority: MINT_AUTHORITY.distributionAdmins,
          body: null
        }),
        contract,
        claim: tokenId,
        write: async (ctx, cache) => {
          if (!queued) return getPublicSubscriptions(contract, tokenId, ctx);
          const entry =
            cache[key] ??
            (await prepareSubscriptionQueue(
              contract,
              tokenId,
              'Public',
              [],
              cache,
              ctx
            ));
          if (!entry.queue || entry.phase !== 'Public')
            throw new CustomApiCompliantException(
              409,
              'Reset legacy preparation first'
            );
          if (!cache[key])
            await populateDistribution(contract, tokenId, 'Public', entry, ctx);
          cache[key] = entry;
          return { airdrops: entry.airdrops };
        },
        ctx: { timer: allowlistTimer },
        start: 'MANUAL'
      });
      allowlistTimer.stop('getPublicSubscriptions');
      allowlistLogger.info(
        `[GET_PUBLIC_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [phase_id ${phaseId}] [${allowlistTimer.getReport()}]`
      );
      return res.json(results);
    } else {
      allowlistTimer.start('fetchPhaseResultsAndName');
      const [phaseResults, phaseName] = await Promise.all([
        fetchPhaseResults(auth, allowlistId, phaseId),
        fetchPhaseName(auth, allowlistId, phaseId)
      ]);
      allowlistTimer.stop('fetchPhaseResultsAndName');
      allowlistLogger.info(
        `[GET_PHASE_FETCH_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [phase_id ${phaseId}] [phase_name ${phaseName}] [results_count ${
          phaseResults.length
        }] [${allowlistTimer.getReport()}]`
      );

      // One logged write: the split sets the subscriptions' phase columns
      // and the distribution rows and merkle tree follow from it.
      const results = await loggedPreparationWrite({
        spec: adminWriteSpec({
          req,
          kind: 'dist.phase',
          route: MINT_ADMIN_ROUTES.distPhase,
          card: mintCard(contract, tokenId),
          authority: MINT_AUTHORITY.distributionAdmins,
          body: null,
          inputs: async (connection) => ({
            allowlist_id: allowlistId,
            phase_id: phaseId,
            phase_name: phaseName,
            tdh_block: await latestTdhBlock(connection),
            allowlist_results: phaseResults.map((result) => [
              result.wallet.toLowerCase(),
              result.amount
            ])
          })
        }),
        contract,
        claim: tokenId,
        write: async (ctx, cache) => {
          if (queued) {
            const phase = canonicalMemePhaseName(phaseName);
            if (!phase)
              throw new BadRequestException('Expected a numbered EMMA phase');
            const sourceHash = createHash('sha256')
              .update(
                JSON.stringify([
                  phase,
                  phaseResults.map((r) => [r.wallet.toLowerCase(), r.amount])
                ])
              )
              .digest('hex');
            const cached = cache[key];
            if (cached && (!cached.queue || cached.source_hash !== sourceHash))
              throw new CustomApiCompliantException(
                409,
                'Phase inputs changed. Reset before processing.'
              );
            const entry =
              cached ??
              (await prepareSubscriptionQueue(
                contract,
                tokenId,
                phase,
                phaseResults,
                cache,
                ctx
              ));
            if (!cached) {
              await populateDistribution(contract, tokenId, phase, entry, ctx);
              cache[key] = { ...entry, source_hash: sourceHash };
            }
            const { airdrops, airdrops_unconsolidated, allowlists } = entry;
            return { airdrops, airdrops_unconsolidated, allowlists };
          }
          const allocations = await splitAllowlistResults(
            contract,
            tokenId,
            phaseName,
            phaseResults,
            ctx
          );
          await populateDistribution(
            contract,
            tokenId,
            phaseName,
            allocations,
            ctx
          );
          return allocations;
        },
        ctx: { timer: allowlistTimer },
        start: 'MANUAL'
      });

      allowlistTimer.start('invalidateMintingClaimsPhaseCache');
      await invalidateMintingClaimsPhaseCache(contract, tokenId);
      allowlistTimer.stop('invalidateMintingClaimsPhaseCache');
      allowlistLogger.info(
        `[GET_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [phase_id ${phaseId}] [phase_name ${phaseName}] [${allowlistTimer.getReport()}]`
      );
      return res.json(results);
    }
  }
);

// This internal Subscription Admin endpoint is intentionally omitted from
// the public OpenAPI spec (openapi.yaml).
router.post(
  `/allowlists/:contract/:token_id/:allowlist_id/reset`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        contract: string;
        token_id: string;
        allowlist_id: string;
      },
      any,
      any,
      any
    >,
    res: Response<any>
  ) {
    const auth = req.headers.authorization ?? '';
    const contract = req.params.contract;
    const tokenIdStr = req.params.token_id;
    const allowlistId = req.params.allowlist_id;
    const resetTimer = new Timer(
      `subscriptions-allowlist-reset:${contract}:${tokenIdStr}:${allowlistId}`
    );

    allowlistLogger.info(
      `[RESET_START] [contract ${contract}] [token_id ${tokenIdStr}] [allowlist_id ${allowlistId}]`
    );

    const tokenId = numbers.parseIntOrNull(tokenIdStr);
    if (tokenId === null) {
      return res.status(400).send({
        valid: false,
        statusText: 'Invalid token ID'
      });
    }

    const authenticated = authenticateSubscriptionsAdmin(req);
    if (!authenticated) {
      throw new UnauthorisedException(
        'Only Subscription Admins can reset allowlists'
      );
    }

    resetTimer.start('validateDistribution');
    const validate = await validateDistribution(auth, allowlistId);
    resetTimer.stop('validateDistribution');
    allowlistLogger.info(
      `[RESET_VALIDATE_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [${resetTimer.getReport()}]`
    );
    if (!validate.valid) {
      return res.status(400).send(validate);
    }

    resetTimer.start('resetAllowlist');
    await loggedPreparationReset({
      spec: adminWriteSpec({
        req,
        kind: 'dist.reset',
        route: MINT_ADMIN_ROUTES.distReset,
        card: mintCard(contract, tokenId),
        authority: MINT_AUTHORITY.distributionAdmins,
        body: req.body
      }),
      contract,
      claim: tokenId,
      reset: (ctx) => resetAllowlistRows(contract, tokenId, ctx)
    });
    await evictCacheWithContextLogging(
      `[contract ${contract}] [token_id ${tokenId}]`,
      {
        label: 'subscription-lists',
        path: `/api/subscriptions/allowlists/${contract}/${tokenId}/`
      }
    );
    resetTimer.stop('resetAllowlist');
    allowlistLogger.info(
      `[RESET_ALLOWLIST_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [${resetTimer.getReport()}]`
    );

    resetTimer.start('invalidateMintingClaimsPhaseCache');
    await invalidateMintingClaimsPhaseCache(contract, tokenId);
    resetTimer.stop('invalidateMintingClaimsPhaseCache');
    allowlistLogger.info(
      `[RESET_DONE] [contract ${contract}] [token_id ${tokenId}] [allowlist_id ${allowlistId}] [${resetTimer.getReport()}]`
    );

    return res.json({
      success: true,
      statusText: 'Reset successful'
    });
  }
);
