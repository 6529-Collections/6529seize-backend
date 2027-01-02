import { consolidateActivity } from '../aggregatedActivityLoop/aggregated_activity';
import { identitiesService } from '../api-serverless/src/identities/identities.service';
import { fetchAllConsolidatedTdh } from '../db';
import { discoverEnsConsolidations, discoverEnsDelegations } from '../ens';
import {
  AggregatedActivity,
  AggregatedActivityMemes,
  ConsolidatedAggregatedActivity,
  ConsolidatedAggregatedActivityMemes
} from '../entities/IAggregatedActivity';
import { Consolidation, Delegation } from '../entities/IDelegation';
import { NextGenTokenTDH } from '../entities/INextGen';
import { ConsolidatedNFTOwner, NFTOwner } from '../entities/INFTOwner';
import {
  ConsolidatedOwnerBalances,
  ConsolidatedOwnerBalancesMemes,
  OwnerBalances,
  OwnerBalancesMemes
} from '../entities/IOwnerBalances';
import { MemesSeason } from '../entities/ISeason';
import {
  ConsolidatedTDH,
  ConsolidatedTDHEditions,
  ConsolidatedTDHMemes,
  HistoricConsolidatedTDH,
  NftTDH,
  TDH,
  TDHBlock,
  TDHEditions,
  TDHMemes
} from '../entities/ITDH';
import { Logger } from '../logging';
import { consolidateNftOwners } from '../nftOwnersLoop/nft_owners';
import { consolidateOwnerBalances } from '../ownersBalancesLoop/owners_balances';
import { doInDbContext } from '../secrets';
import * as sentryContext from '../sentry.context';
import { consolidateSubscriptions } from '../subscriptionsDaily/subscriptions';
import { updateTDH } from '../tdhLoop/tdh';
import { consolidateAndPersistTDH } from '../tdhLoop/tdh_consolidation';
import { Time } from '../time';
import { getAffectedWalletsForAddresses } from './reconsolidation';
import { readReconsolidationAction } from './reconsolidation-action';
import { DelegationsLoopHealth } from './delegations-loop-health';
import { collectGarbageAfter } from './heap-release';
import { appFeatures } from '../app-features';
import { isIdentityOnChain } from '../identity-freeze/identity-freeze';
import { dailyTdhDb } from '@/identity-chain-mirror/daily-tdh.db';
import { identityChainMirror } from '../identity-chain-mirror/identity-chain-mirror.service';
import { chainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { identityContentDb } from '@/identity-content/identity-content.db';
import { IdentityContentWatcher } from '@/identity-content/identity-content-watcher';
import { IpfsAddPinner } from '@/identity-content/ipfs-add-pinner';
import {
  resumePendingIdentityTdhSync,
  startIdentitySyncBudget
} from '../identity-tdh-sync';

const logger = Logger.get('DELEGATIONS_LOOP');

/**
 * Whether this invocation reconsolidated wallets, or resumed an identities
 * sync (the nightly full walk among them), so its end collects the run's
 * garbage (a sandbox runs one invocation at a time).
 */
let reconsolidated = false;
let identitiesSynced = false;

/** The Lambda context's clock, where the loop runs with one. */
interface LoopContext {
  getRemainingTimeInMillis?: () => number;
}

export const handler = sentryContext.wrapLambdaHandler(
  async (event: unknown, context?: LoopContext) => {
    const timeLeft = (): number =>
      typeof context?.getRemainingTimeInMillis === 'function'
        ? context.getRemainingTimeInMillis()
        : Number.POSITIVE_INFINITY;
    const requestedWallets = readReconsolidationAction(event);
    reconsolidated = false;
    identitiesSynced = false;
    try {
      return await doInDbContext(
        async () => {
          // Every identities sync in this invocation shares one time budget.
          startIdentitySyncBudget();
          if (requestedWallets) {
            // Read here, not before doInDbContext: the switch-on settings
            // come from the secret it loads.
            if (isIdentityOnChain()) {
              return refuseReconsolidation(requestedWallets);
            }
            const health = DelegationsLoopHealth.start(true);
            try {
              const result = await reconsolidateRequestedWallets(
                requestedWallets,
                health
              );
              health.completed();
              return result;
            } catch (error) {
              health.failed();
              throw error;
            }
          }

          const health = DelegationsLoopHealth.start(false);
          // ENS names for the delegation and consolidation addresses first;
          // then finish any identities sync left pending (a tdhLoop full
          // write, a deferred full walk, a spent budget), within what is
          // left of the invocation's sync budget.
          if (isIdentityOnChain() && timeLeft() > 360_000) {
            await refreshDailyTdh(timeLeft);
            // A commit cannot be interrupted safely. Check the actual time
            // remaining before starting another writer.
            if (timeLeft() < IDENTITY_END_RESERVE_MS) {
              logger.warn(
                '[IDENTITY STEPS DEFERRED] Insufficient time after TDH publication'
              );
              health.completed();
              return;
            }
          }
          const earlierSteps = thenResumePendingIdentitySync(handleENS);
          if (!isIdentityMirrorOn()) {
            await earlierSteps;
            await watchIdentityContent(timeLeft);
            health.completed();
            return;
          }
          // From switch-on the identities come from the chain: the mirror
          // runs even when an earlier step failed, and that failure still
          // fails the run afterwards.
          const earlierFailure = await earlierSteps.then(
            () => null,
            (error: unknown) => ({ error })
          );
          try {
            await mirrorChainIdentities(timeLeft);
          } catch (error) {
            if (earlierFailure) {
              logger.error(`[IDENTITY CHAIN MIRROR FAILED] ${error}`);
            } else {
              throw error;
            }
          }
          await watchIdentityContent(timeLeft);
          if (earlierFailure) throw earlierFailure.error;
          health.completed();
        },
        {
          logger,
          entities: [
            Delegation,
            Consolidation,
            TDH,
            ConsolidatedTDH,
            HistoricConsolidatedTDH,
            NextGenTokenTDH,
            TDHMemes,
            ConsolidatedTDHMemes,
            MemesSeason,
            NFTOwner,
            ConsolidatedNFTOwner,
            OwnerBalances,
            OwnerBalancesMemes,
            ConsolidatedOwnerBalances,
            ConsolidatedOwnerBalancesMemes,
            AggregatedActivity,
            ConsolidatedAggregatedActivity,
            AggregatedActivityMemes,
            ConsolidatedAggregatedActivityMemes,
            NftTDH,
            TDHBlock,
            TDHEditions,
            ConsolidatedTDHEditions
          ]
        }
      );
    } finally {
      if (reconsolidated) collectGarbageAfter('RECONSOLIDATION');
      else if (identitiesSynced) collectGarbageAfter('IDENTITIES SYNC');
    }
  }
);

/**
 * Runs the work, then the pending identities sync, also when the work
 * fails. The work's error wins: a resume failure after it is only logged.
 */
async function thenResumePendingIdentitySync(
  work: () => Promise<void>
): Promise<void> {
  try {
    await work();
  } catch (error) {
    try {
      identitiesSynced = await resumePendingIdentityTdhSync();
    } catch (resumeError) {
      logger.error(
        `[IDENTITIES SYNC RESUME FAILED AFTER A FAILED RUN] ${resumeError}`
      );
    }
    throw error;
  }
  identitiesSynced = await resumePendingIdentityTdhSync();
}

/**
 * The identity mirror runs once identities are on the chain (switch-on:
 * IDENTITY_SWITCH_ON_AT, or FEATURE_IDENTITY_ON_CHAIN) and its flag,
 * FEATURE_IDENTITY_CHAIN_MIRROR, is on. So the flag can be set ahead of
 * switch-on: before it the mirror waits; from it, the mirror writes the
 * identity tables.
 */
function isIdentityMirrorOn(): boolean {
  return appFeatures.isIdentityChainMirrorEnabled() && isIdentityOnChain();
}

/** The run's share of time for the identity mirror (a run is 15 minutes). */
const IDENTITY_MIRROR_BUDGET_MS = Time.minutes(6).toMillis();
/** The profile site followers' share, after the mirror and the re-keying. */
const IDENTITY_FOLLOWERS_BUDGET_MS = Time.minutes(4).toMillis();
/** Kept back from the Lambda's remaining time: re-keying, then the end. */
const IDENTITY_REKEY_RESERVE_MS = Time.minutes(3).toMillis();
const IDENTITY_END_RESERVE_MS = Time.minutes(1).toMillis();
/** Below this, a step isn't started. */
const IDENTITY_MIN_STEP_MS = Time.seconds(30).toMillis();
/** At most this many regrouped wallets are re-keyed a run; the rest wait. */
const IDENTITY_REGROUPS_PER_RUN = 5_000;
/**
 * What re-keying a wallet is taken to cost (TDH, owners, balances, activity
 * and subscriptions together), to size the batch to the time left.
 */
const IDENTITY_REKEY_MS_PER_WALLET = 50;

// A delayed list must neither block identity updates nor wait for a successful mirror run.
async function refreshDailyTdh(timeLeft: () => number) {
  const deadline = Date.now() + 90_000;
  const canContinue = () => timeLeft() > 180_000 && Date.now() < deadline;
  if (!canContinue()) {
    logger.warn('[CHAIN TDH REFRESH DEFERRED] Insufficient time');
    return;
  }
  try {
    const published = await dailyTdhDb.refresh(undefined, canContinue);
    if (published) logger.info(`[PUBLISHED CHAIN TDH DAY ${published}]`);
  } catch (error) {
    logger.error(
      `[CHAIN TDH REFRESH FAILED] [${refreshFailure(error)}] Keeping the previous snapshot and retrying next pass`
    );
  }
}

// Do not log gateway URLs, SQL or request contents.
function refreshFailure(error: unknown) {
  if (!(error instanceof Error)) return 'unknown';
  if (error.message.includes('budget exhausted')) return 'budget';
  if (error.message.startsWith('Incomplete chain TDH')) return 'invalid lists';
  if (
    error.message.startsWith('Conflicting') ||
    error.message.startsWith('Chain TDH cannot')
  )
    return 'snapshot conflict';
  return 'sqlState' in error ? 'database' : 'gateway or publication';
}

/**
 * From switch-on, 6529.io's identity tables follow the 6529 chain
 * (FEATURE_IDENTITY_CHAIN_MIRROR). Runs after the earlier steps (also
 * when one failed); a mirror failure still fails the run, so it is seen.
 * Each step's time comes from what the Lambda has left: the mirror, the
 * re-keying of the wallets it regrouped (queued in its own transactions,
 * so a run cut short re-keys them next time; as many as the time left
 * allows), then the profile site followers.
 */
async function mirrorChainIdentities(timeLeft: () => number) {
  if (!isIdentityMirrorOn()) {
    return;
  }
  const mirrorBudget = Math.min(
    IDENTITY_MIRROR_BUDGET_MS,
    timeLeft() - IDENTITY_REKEY_RESERVE_MS - IDENTITY_END_RESERVE_MS
  );
  const report =
    mirrorBudget >= IDENTITY_MIN_STEP_MS
      ? await identityChainMirror.run({ budgetMs: mirrorBudget })
      : null;
  if (report) {
    logger.info(`[IDENTITY CHAIN MIRROR] ${JSON.stringify(report)}`);
  } else {
    logger.warn(
      '[IDENTITY CHAIN MIRROR WAITS FOR THE NEXT RUN] [NO TIME LEFT]'
    );
  }
  try {
    await rekeyRegroupedWallets(timeLeft);
  } catch (error) {
    if (!report?.error) throw error;
    // Both are logged; the mirror's error is the run's.
    logger.error(`[REGROUPED WALLETS NOT RE-KEYED] ${error}`);
  }
  if (report?.error) {
    // Re-keyed what it regrouped before it stopped; the run still fails.
    throw new Error(`Identity chain mirror: ${report.error}`);
  }
  // Last, after the re-keying: the profile site index follows the chain,
  // when the run has time left for it.
  const followersBudget = Math.min(
    IDENTITY_FOLLOWERS_BUDGET_MS,
    timeLeft() - IDENTITY_END_RESERVE_MS
  );
  if (followersBudget < IDENTITY_MIN_STEP_MS) {
    logger.info(
      '[PROFILE SITE FOLLOWERS WAIT FOR THE NEXT RUN] [NO TIME LEFT]'
    );
  } else {
    const problems = await identityChainMirror.followProfileSites(
      undefined,
      followersBudget
    );
    if (problems.length) {
      logger.error(`[PROFILE SITE FOLLOWERS] ${JSON.stringify(problems)}`);
    }
  }
  // A stuck rating events follower fails the run (an alarm), after the
  // profile site followers had their turn.
  if (report?.ratingEventsStuck) {
    throw new Error(`Identity chain mirror: ${report.ratingEventsStuck}`);
  }
}

/** The content watcher's share of a run, after the identity steps. */
const IDENTITY_CONTENT_BUDGET_MS = Time.minutes(2).toMillis();

/**
 * Keeps the profile documents the chain names pinned on 6529's IPFS node
 * (FEATURE_IDENTITY_CONTENT_PINNING), with what time the run has left.
 * Without IPFS_API_ENDPOINT it records what the chain names and pins
 * nothing. Its failure is logged and never fails the run: the next run
 * goes on from where it stopped.
 */
async function watchIdentityContent(timeLeft: () => number) {
  if (!appFeatures.isIdentityContentPinningEnabled()) return;
  const budgetMs = Math.min(
    IDENTITY_CONTENT_BUDGET_MS,
    timeLeft() - IDENTITY_END_RESERVE_MS
  );
  if (budgetMs < IDENTITY_MIN_STEP_MS) {
    logger.info('[IDENTITY CONTENT WAITS FOR THE NEXT RUN] [NO TIME LEFT]');
    return;
  }
  const endpoint = process.env.IPFS_API_ENDPOINT;
  try {
    const report = await new IdentityContentWatcher({
      db: identityContentDb,
      gateway: chainGatewayClient,
      pinner: endpoint ? new IpfsAddPinner({ endpoint }) : null
    }).run({ budgetMs });
    logger.info(`[IDENTITY CONTENT] ${JSON.stringify(report)}`);
  } catch (error) {
    logger.error(`[IDENTITY CONTENT WATCHER FAILED] ${error}`);
  }
}

/**
 * A join or removal on the chain changes consolidation keys: re-key TDH,
 * owners, balances, activity and subscriptions for the wallets the mirror
 * queued, then take them off.
 */
async function rekeyRegroupedWallets(timeLeft: () => number) {
  const budget = timeLeft() - IDENTITY_END_RESERVE_MS;
  // A batch a run took up and didn't finish (cut off): half of it next.
  const unfinished = await identityChainMirror.unfinishedRegroups();
  const batch = Math.min(
    IDENTITY_REGROUPS_PER_RUN,
    Math.floor(budget / IDENTITY_REKEY_MS_PER_WALLET),
    unfinished ? Math.max(1, Math.floor(unfinished / 2)) : Infinity
  );
  if (batch < 1) {
    logger.warn('[REGROUPED WALLETS WAIT FOR THE NEXT RUN] [NO TIME LEFT]');
    return;
  }
  const before = Date.now();
  const wallets = await identityChainMirror.pendingRegroups(batch);
  if (!wallets.length) return;
  await identityChainMirror.regroupsStarted(wallets);
  const health = DelegationsLoopHealth.start(true);
  try {
    const affected = await getAffectedWalletsForAddresses(
      wallets,
      await fetchAllConsolidatedTdh()
    );
    await reconsolidateAffectedWallets(affected, health);
    await identityChainMirror.regroupsDone(wallets, before);
    health.completed();
  } catch (error) {
    health.failed();
    throw error;
  }
}

async function handleENS() {
  await discoverEnsDelegations();
  await discoverEnsConsolidations();
}

/**
 * From switch-on, identities, their wallets and their primary addresses come
 * from the 6529 chain. A requested reconsolidation would set the affected
 * wallets' primary addresses by 6529.io's own rule, which can disagree with
 * the chain's, so the whole action is refused: it writes nothing and says so
 * in the log.
 */
function refuseReconsolidation(wallets: string[]) {
  const result = {
    action: 'reconsolidate',
    status: 'refused',
    reason: 'identities are on the chain',
    requested_wallets: wallets
  };
  logger.warn(
    `[RECONSOLIDATE REFUSED] [IDENTITIES ARE ON THE CHAIN] [${wallets.length} WALLETS NOT RECONSOLIDATED]`,
    result
  );
  return result;
}

async function reconsolidateRequestedWallets(
  wallets: string[],
  health: DelegationsLoopHealth
) {
  const currentConsolidations = await fetchAllConsolidatedTdh();
  const affectedWallets = await getAffectedWalletsForAddresses(
    wallets,
    currentConsolidations
  );
  logger.info({
    action: 'reconsolidate',
    phase: 'START',
    requested_wallets: wallets,
    affected_wallets: Array.from(affectedWallets)
  });
  const block = await reconsolidateAffectedWallets(affectedWallets, health);
  await identitiesService.updatePrimaryAddresses(affectedWallets);
  const result = {
    action: 'reconsolidate',
    status: 'completed',
    requested_wallets: wallets,
    affected_wallets: Array.from(affectedWallets),
    block
  };
  logger.info(result);
  return result;
}

async function reconsolidateAffectedWallets(
  affectedWallets: Set<string>,
  health: DelegationsLoopHealth
) {
  if (affectedWallets.size > 0) {
    reconsolidated = true;
    logger.info(
      `[RECONSOLIDATING FOR ${affectedWallets.size} DISTINCT WALLETS]`
    );

    const lastTDHCalc = Time.latestUtcMidnight().toDate();
    const walletsArray = Array.from(affectedWallets);

    const { block, blockTimestamp } = await updateTDH(
      lastTDHCalc,
      walletsArray
    );
    health.committedStage();
    // Keep the pre-update snapshot for old-membership discovery, but use a
    // fresh snapshot to choose the exact rows replaced during persistence.
    const replacementConsolidations = await fetchAllConsolidatedTdh();
    await consolidateAndPersistTDH(block, blockTimestamp, {
      mode: 'PARTIAL',
      wallets: walletsArray,
      currentConsolidatedTdh: replacementConsolidations
    });
    health.committedStage();
    await consolidateNftOwners(affectedWallets);
    health.committedStage();
    await consolidateOwnerBalances(affectedWallets);
    health.committedStage();
    await consolidateActivity(affectedWallets);
    health.committedStage();
    await consolidateSubscriptions(affectedWallets);
    health.committedStage();
    return block;
  } else {
    logger.info(`[NO WALLETS TO RECONSOLIDATE]`);
  }
}
