import {
  preparationKey,
  allocateSubscriptions,
  shadowPrior
} from '@/drop-forge/drop-forge.subscription-queue';
import type {
  PreparationResults,
  PhasePreparationResult
} from '@/drop-forge/drop-forge.preparation.repository';
import { clearNetworkMuseumAllocation } from '@/drop-forge/drop-forge.museum-preparation';
import { RequestContext } from '@/request.context';
import { resetDistributionPreparation } from '@/drop-forge/drop-forge.preparation.repository';
import { Request } from 'express';
import { Logger } from '@/logging';
import { discardResponseBody } from '@/api/http-response';
import { DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES } from '@/airdrop-phases';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  DISTRIBUTION_TABLE,
  DROP_FORGE_PREPARATIONS_TABLE,
  MEMES_CONTRACT,
  MINTING_MERKLE_PROOFS_TABLE,
  MINTING_MERKLE_ROOTS_TABLE,
  SUBSCRIPTIONS_NFTS_FINAL_TABLE,
  USE_CASE_MINTING
} from '@/constants';
import { getDistributionAdminWallets } from '@/api/seize-settings';
import { fetchProcessedDelegations } from '../../../delegationsLoop/db.delegations';
import {
  BadRequestException,
  CustomApiCompliantException
} from '../../../exceptions';
import { ConnectionWrapper, sqlExecutor } from '../../../sql-executor';
import { afterCommitAwaited } from '@/db/after-commit';
import { equalIgnoreCase } from '../../../strings';
import { mergeDuplicateWallets } from '@/api/api-wallet-helpers';
import { getAuthenticatedWalletOrNull } from '../auth/auth';
import { NFTFinalSubscription } from '../generated/models/NFTFinalSubscription';
import {
  fetchAllNftFinalSubscriptionsForContractAndToken,
  fetchAllPublicFinalSubscriptionsForContractAndToken
} from './api.subscriptions.db';
import {
  IdentityWriteMode,
  subscriptionsIdentitySwitch
} from '@/subscriptions-identity/identity/identity-switch';
import {
  IDENTITY_SUBSCRIPTION_TABLES,
  LEGACY_SUBSCRIPTION_TABLES,
  SubscriptionTables
} from '@/subscriptions-identity/identity/subscription-tables';
import {
  compareKeyed,
  saveFailedReport,
  saveReport
} from '@/subscriptions-identity/writers/identity-reports';
import {
  journal,
  JournalBefore,
  journalBefore
} from '@/subscriptions-identity/timeline/journal';
import { DbQueryOptions } from '@/db-query.options';

const shadowLogger = Logger.get('SUBSCRIPTIONS_ALLOWLIST_SHADOW');

export interface AllowlistResponse {
  allowlist_id: string;
  phase_id?: string;
  valid: boolean;
  statusText?: string;
}

interface ALOperationsResponse {
  code: string;
}

interface ALResultsResponse {
  id: string;
  wallet: string;
  phaseId: string;
  allowlistId: string;
  phaseComponentId: string;
  amount: number;
}

interface ResultsResponse {
  wallet: string;
  amount: number;
}

export function authenticateSubscriptionsAdmin(
  req: Request<any, any, any, any, any>
) {
  const wallet = getAuthenticatedWalletOrNull(req);
  const isAdmin =
    wallet &&
    getDistributionAdminWallets().some((a) => equalIgnoreCase(a, wallet));
  return isAdmin;
}

type EmmaRequestMode = 'manual' | 'background';

export async function validateDistribution(
  auth: string,
  allowlistId: string,
  phaseId?: string,
  mode: EmmaRequestMode = 'manual'
): Promise<AllowlistResponse> {
  const operations = await fetchDistributionOperations(auth, allowlistId, mode);
  const hasRanDelegationMapping = operations.some(
    (o) => o.code === 'MAP_RESULTS_TO_DELEGATED_WALLETS'
  );
  return {
    allowlist_id: allowlistId,
    phase_id: phaseId,
    valid: !hasRanDelegationMapping,
    statusText: hasRanDelegationMapping
      ? 'This plan has used Delegation mapping. Cannot process!'
      : undefined
  };
}

export function fetchDistributionOperations(
  auth: string,
  allowlistId: string,
  mode: EmmaRequestMode = 'manual'
): Promise<ALOperationsResponse[]> {
  return fetchEmma(
    `/allowlists/${encodeURIComponent(allowlistId)}/operations`,
    auth,
    mode
  );
}

export function fetchDistributionPhases(
  auth: string,
  allowlistId: string,
  mode: EmmaRequestMode = 'manual'
): Promise<{ id: string; name: string }[]> {
  return fetchEmma(
    `/allowlists/${encodeURIComponent(allowlistId)}/phases`,
    auth,
    mode
  );
}

export async function fetchPhaseName(
  auth: string,
  allowlistId: string,
  phaseId: string,
  mode: EmmaRequestMode = 'manual'
): Promise<string> {
  const phase = await fetchEmma<{ name: string }>(
    `/allowlists/${encodeURIComponent(allowlistId)}/phases/${encodeURIComponent(phaseId)}`,
    auth,
    mode
  );
  return phase.name;
}

export function fetchPhaseResults(
  auth: string,
  allowlistId: string,
  phaseId: string,
  mode: EmmaRequestMode = 'manual'
): Promise<ALResultsResponse[]> {
  return fetchEmma(
    `/allowlists/${encodeURIComponent(allowlistId)}/results/phases/${encodeURIComponent(phaseId)}`,
    auth,
    mode
  );
}

const EMMA_BACKGROUND_RESPONSE_BYTES = 32 * 1024 * 1024;

async function readEmmaBackgroundJson(response: Response): Promise<unknown> {
  if (!response.body) {
    throw new SyntaxError('EMMA response body is empty');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      bytes += chunk.value.byteLength;
      if (bytes > EMMA_BACKGROUND_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('EMMA response exceeds the 32 MiB background limit');
      }
      chunks.push(chunk.value);
      chunk = await reader.read();
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

async function fetchEmma<T>(
  path: string,
  auth: string,
  mode: EmmaRequestMode
): Promise<T> {
  const background = mode === 'background';
  const controller = background ? new AbortController() : undefined;
  const timeout = controller
    ? setTimeout(() => controller.abort(), 20_000)
    : undefined;
  try {
    const url = `${process.env.ALLOWLIST_API_ENDPOINT}${path}`;
    const response = await fetch(url, {
      redirect: 'error',
      ...(controller && { signal: controller.signal }),
      headers: {
        accept: 'application/json',
        Authorization: auth
      }
    });
    // The body gets a fresh timeout once the headers have arrived.
    timeout?.refresh();
    if (background && (response.status === 401 || response.status === 403)) {
      await discardResponseBody(response);
      throw new CustomApiCompliantException(
        response.status,
        'EMMA access expired or was denied'
      );
    }
    const json: unknown = background
      ? await readEmmaBackgroundJson(response)
      : await response.json();
    if (response.status !== 200) {
      const message =
        json && typeof json === 'object' && 'message' in json
          ? json.message
          : undefined;
      throw new CustomApiCompliantException(
        response.status,
        typeof message === 'string' ? message : response.statusText
      );
    }
    return json as T;
  } finally {
    clearTimeout(timeout);
  }
}

function buildSubscriptionMaps(filteredSubscriptions: NFTFinalSubscription[]): {
  subscriptionRanks: Map<string, number>;
  subscriptionMap: Map<string, NFTFinalSubscription>;
} {
  const subscriptionRanks = new Map<string, number>();
  const subscriptionMap = new Map<string, NFTFinalSubscription>();

  for (let i = 0; i < filteredSubscriptions.length; i++) {
    const sub = filteredSubscriptions[i];
    subscriptionRanks.set(sub.consolidation_key, i + 1);
    const subWallets = sub.consolidation_key.split('-');
    for (const wallet of subWallets) {
      const walletKey = wallet.toLowerCase();
      if (!subscriptionMap.has(walletKey)) {
        subscriptionMap.set(walletKey, sub);
      }
    }
  }

  return { subscriptionRanks, subscriptionMap };
}

/**
 * Writes a phase pull's phase, size and positions to the final rows, by id,
 * in each target table. The identity rows' write and its journal entry go
 * in one transaction: the caller's, when it passes a connection (the
 * distribution preparation's), else one of its own.
 */
async function writePhases(
  card: { readonly contract: string; readonly tokenId: number },
  phaseName: string,
  phaseSubscriptions: number,
  ranked: ReadonlyArray<{ readonly id?: number; readonly rank?: number }>,
  targets: readonly string[],
  ctx: RequestContext = {}
): Promise<void> {
  if (ranked.length === 0) {
    return;
  }
  const updateParams: Record<string, unknown> = {
    phaseName,
    phaseSubscriptions
  };
  ranked.forEach((row, i) => {
    updateParams[`rank_${i}`] = row.rank;
    updateParams[`id_${i}`] = row.id;
  });
  const ids = ranked.map((_, i) => `:id_${i}`).join(', ');
  const journaled = targets.includes(IDENTITY_SUBSCRIPTION_TABLES.final);
  // Every target, and the identity rows' journal entry, in one transaction:
  // after the switch the rollback copy never misses a phase.
  const write = async (connection: ConnectionWrapper<any>) => {
    const options = { wrappedConnection: connection };
    const before = journaled
      ? await journalBefore(
          {
            rows: [
              {
                table: 'final',
                keys: [{ contract: card.contract, token_id: card.tokenId }]
              }
            ]
          },
          options
        )
      : undefined;
    for (const target of targets) {
      await sqlExecutor.execute(
        `UPDATE ${target}
          SET
            phase = :phaseName,
            phase_subscriptions = :phaseSubscriptions,
            phase_position = CASE id
              ${ranked.map((_, i) => `WHEN :id_${i} THEN :rank_${i}`).join(' ')}
            END
          WHERE id IN (${ids})`,
        updateParams,
        options
      );
    }
    if (before) {
      await journal(
        {
          kind: 'phase',
          inputs: {
            contract: card.contract,
            token_id: card.tokenId,
            phase: phaseName
          },
          before
        },
        options
      );
    }
  };
  if (ctx.connection) {
    await write(ctx.connection);
  } else {
    await sqlExecutor.executeNativeQueriesInTransaction(write);
  }
}

async function buildAirdropsAndUpdateSubscriptions(
  card: { readonly contract: string; readonly tokenId: number },
  filteredSubscriptions: NFTFinalSubscription[],
  subscriptionRanks: Map<string, number>,
  phaseName: string,
  targets: readonly string[],
  ctx: RequestContext = {}
): Promise<ResultsResponse[]> {
  const phaseSubscriptions = filteredSubscriptions.length;
  const airdrops: ResultsResponse[] = filteredSubscriptions.map((sub) => ({
    wallet: sub.airdrop_address,
    amount: sub.subscribed_count
  }));

  await writePhases(
    card,
    phaseName,
    phaseSubscriptions,
    filteredSubscriptions.map((sub) => ({
      id: sub.id,
      rank: subscriptionRanks.get(sub.consolidation_key)
    })),
    targets,
    ctx
  );

  return airdrops;
}

function buildAllowlists(
  results: ALResultsResponse[],
  subscriptionMap: Map<string, NFTFinalSubscription>,
  walletMintingDelegations: Array<{
    from_address: string;
    to_address: string;
  }>
): ResultsResponse[] {
  const allowlists: ResultsResponse[] = [];
  const mintingMap = new Map(
    walletMintingDelegations.map((d) => [
      d.from_address.toLowerCase(),
      d.to_address.toLowerCase()
    ])
  );
  const mapToMintingAddress = (wallet: string) =>
    mintingMap.get(wallet) ?? wallet;

  const usedSubscriptions = new Set<string>();
  for (const result of results) {
    const walletAddress = result.wallet.toLowerCase();
    const subscription = subscriptionMap.get(walletAddress);

    if (
      subscription &&
      !usedSubscriptions.has(subscription.consolidation_key)
    ) {
      usedSubscriptions.add(subscription.consolidation_key);
      if (result.amount > 1) {
        allowlists.push({
          wallet: mapToMintingAddress(walletAddress),
          amount: result.amount - 1
        });
      }
    } else {
      allowlists.push({
        wallet: mapToMintingAddress(walletAddress),
        amount: result.amount
      });
    }
  }

  return allowlists;
}

interface SplitResult {
  airdrops: ResultsResponse[];
  airdrops_unconsolidated: ResultsResponse[];
  allowlists: ResultsResponse[];
}

/**
 * Which final rows a phase pull splits, and which tables it writes:
 * before the identity switch the legacy rows (and, in shadow, the identity
 * rows again, split on their own and compared); after it the identity rows,
 * with the same phase written by id to both tables (each final row has one
 * id in both).
 */
async function phaseTargets(): Promise<{
  readonly mode: IdentityWriteMode;
  readonly source: SubscriptionTables;
  readonly targets: string[];
}> {
  const mode = await subscriptionsIdentitySwitch.writeModeOrFail();
  return mode === 'TRUTH'
    ? {
        mode,
        source: IDENTITY_SUBSCRIPTION_TABLES,
        targets: [
          IDENTITY_SUBSCRIPTION_TABLES.final,
          LEGACY_SUBSCRIPTION_TABLES.final
        ]
      }
    : {
        mode,
        source: LEGACY_SUBSCRIPTION_TABLES,
        targets: [LEGACY_SUBSCRIPTION_TABLES.final]
      };
}

async function reportPhase(
  mode: IdentityWriteMode,
  contract: string,
  tokenId: number,
  phaseName: string,
  legacy: ResultsResponse[],
  identity: ResultsResponse[]
): Promise<void> {
  const asMap = (rows: ResultsResponse[]) =>
    new Map(rows.map((r) => [r.wallet.toLowerCase(), `x${r.amount}`]));
  const diffs = compareKeyed(asMap(legacy), asMap(identity));
  await saveReport({
    kind: 'PHASE',
    mode,
    contract,
    tokenId,
    verdict: diffs.length === 0 ? 'MATCH' : 'DIFF',
    legacyRows: legacy.length,
    identityRows: identity.length,
    diffs,
    notes: [`phase ${phaseName}`],
    unexplained: diffs.length
  });
}

/**
 * In shadow, splits the identity rows on their own and compares them with
 * the legacy pull, and reports.
 * The callers run it once the caller's transaction has committed
 * (afterCommitAwaited), never when it rolls back, so the shadow can't fail
 * or roll back the legacy pull; it still finishes, or records its failure,
 * before the caller returns. The split runs in a transaction of its own on
 * the primary, holding the card's Drop Forge preparation row as the pulls
 * and the reset do, so it reads the identity rows as the last pull or reset
 * left them, and the next one waits for it.
 */
async function shadowSplit(
  contract: string,
  tokenId: number,
  phaseName: string,
  legacy: ResultsResponse[],
  split: (ctx: RequestContext) => Promise<ResultsResponse[]>
): Promise<void> {
  try {
    const identity = await sqlExecutor.executeNativeQueriesInTransaction(
      async (connection) => {
        await sqlExecutor.execute(
          `SELECT id FROM ${DROP_FORGE_PREPARATIONS_TABLE} WHERE id = :id FOR UPDATE`,
          { id: preparationKey(contract, tokenId) },
          { wrappedConnection: connection }
        );
        return split({ connection });
      }
    );
    await reportPhase('SHADOW', contract, tokenId, phaseName, legacy, identity);
  } catch (error) {
    // The shadow never stops the legacy pull; the gate sees the failure.
    shadowLogger.error(`[SHADOW PHASE SPLIT FAILED] [${phaseName}]`, error);
    await saveFailedReport('PHASE', { contract, tokenId }, error).catch(
      (reportError) =>
        shadowLogger.error('[FAILED REPORT NOT SAVED]', reportError)
    );
  }
}

export async function prepareSubscriptionQueue(
  contract: string,
  tokenId: number,
  phase: string,
  gross: ResultsResponse[],
  previous: PreparationResults,
  ctx: RequestContext
): Promise<PhasePreparationResult> {
  if (!ctx.connection)
    throw new Error('Subscription queues require the preparation transaction');
  const { mode, source, targets } = await phaseTargets();
  const delegations =
    phase === 'Public'
      ? []
      : await fetchProcessedDelegations(
          MEMES_CONTRACT,
          USE_CASE_MINTING,
          undefined,
          tokenId,
          ctx
        );
  // The cache receives this phase after the split. Shadow must see only the
  // prior phases even though its comparison runs after commit.
  const prior = { ...previous };
  const split = async (
    tables: SubscriptionTables,
    writes: string[],
    tx: RequestContext,
    shadow = false
  ) => {
    const rows = await fetchAllNftFinalSubscriptionsForContractAndToken(
      contract,
      tokenId,
      tables,
      tx
    );
    const { queue, deliveries, direct, first } = allocateSubscriptions(
      rows,
      phase,
      gross,
      shadow ? shadowPrior(rows, prior) : prior,
      delegations
    );
    if (mode === 'SHADOW' && !shadow && phase !== 'Public')
      queue.shadowGross = gross.map(({ wallet, amount }) => ({
        wallet,
        amount
      }));
    await writePhases(
      { contract, tokenId },
      phase,
      deliveries.length,
      first,
      writes,
      tx
    );
    return {
      phase,
      queue,
      airdrops: mergeDuplicateWallets(deliveries),
      airdrops_unconsolidated: deliveries,
      allowlists: mergeDuplicateWallets(direct)
    };
  };
  const result = await split(source, targets, ctx);
  if (mode === 'SHADOW') {
    await afterCommitAwaited(ctx.connection, () =>
      shadowSplit(
        contract,
        tokenId,
        phase,
        result.airdrops,
        async (tx) =>
          (
            await split(
              IDENTITY_SUBSCRIPTION_TABLES,
              [IDENTITY_SUBSCRIPTION_TABLES.final],
              tx,
              true
            )
          ).airdrops
      )
    );
  }
  return result;
}

export async function splitAllowlistResults(
  contract: string,
  tokenId: number,
  phaseName: string,
  results: ALResultsResponse[],
  ctx: RequestContext = {}
): Promise<SplitResult> {
  const { mode, source, targets } = await phaseTargets();
  const result = await splitAllowlistResultsOn(
    contract,
    tokenId,
    phaseName,
    results,
    source,
    targets,
    ctx
  );
  if (mode === 'SHADOW') {
    await afterCommitAwaited(ctx.connection, () =>
      shadowSplit(
        contract,
        tokenId,
        phaseName,
        result.airdrops,
        async (splitCtx) =>
          (
            await splitAllowlistResultsOn(
              contract,
              tokenId,
              phaseName,
              results,
              IDENTITY_SUBSCRIPTION_TABLES,
              [IDENTITY_SUBSCRIPTION_TABLES.final],
              splitCtx
            )
          ).airdrops
      )
    );
  }
  return result;
}

async function splitAllowlistResultsOn(
  contract: string,
  tokenId: number,
  phaseName: string,
  results: ALResultsResponse[],
  source: SubscriptionTables,
  targets: readonly string[],
  ctx: RequestContext = {}
): Promise<SplitResult> {
  const wallets = results.map((r) => r.wallet.toLowerCase());
  const listHasDuplicates = new Set(wallets).size !== wallets.length;
  if (listHasDuplicates) {
    throw new BadRequestException('List has duplicates. Cannot process!');
  }

  const [subscriptions, walletMintingDelegations] = await Promise.all([
    fetchAllNftFinalSubscriptionsForContractAndToken(
      contract,
      tokenId,
      source,
      ctx
    ),
    fetchProcessedDelegations(
      MEMES_CONTRACT,
      USE_CASE_MINTING,
      undefined,
      equalIgnoreCase(contract, MEMES_CONTRACT) ? tokenId : null,
      ctx
    )
  ]);

  const filteredSubscriptions = filterSubscriptions(wallets, subscriptions);
  const { subscriptionRanks, subscriptionMap } = buildSubscriptionMaps(
    filteredSubscriptions
  );
  const airdrops = await buildAirdropsAndUpdateSubscriptions(
    { contract, tokenId },
    filteredSubscriptions,
    subscriptionRanks,
    phaseName,
    targets,
    ctx
  );
  const allowlists = buildAllowlists(
    results,
    subscriptionMap,
    walletMintingDelegations
  );

  const mergedAirdrops = mergeDuplicateWallets(airdrops);
  const mergedAllowlists = mergeDuplicateWallets(allowlists);

  return {
    airdrops: mergedAirdrops,
    airdrops_unconsolidated: airdrops,
    allowlists: mergedAllowlists
  };
}

export async function getPublicSubscriptions(
  contract: string,
  tokenId: number,
  ctx: RequestContext = {}
): Promise<{
  airdrops: ResultsResponse[];
}> {
  const { mode, source, targets } = await phaseTargets();
  const result = await getPublicSubscriptionsOn(
    contract,
    tokenId,
    source,
    targets,
    ctx
  );
  if (mode === 'SHADOW') {
    await afterCommitAwaited(ctx.connection, () =>
      shadowSplit(
        contract,
        tokenId,
        'Public',
        result.airdrops,
        async (splitCtx) =>
          (
            await getPublicSubscriptionsOn(
              contract,
              tokenId,
              IDENTITY_SUBSCRIPTION_TABLES,
              [IDENTITY_SUBSCRIPTION_TABLES.final],
              splitCtx
            )
          ).airdrops
      )
    );
  }
  return result;
}

async function getPublicSubscriptionsOn(
  contract: string,
  tokenId: number,
  source: SubscriptionTables,
  targets: readonly string[],
  ctx: RequestContext = {}
): Promise<{
  airdrops: ResultsResponse[];
}> {
  const publicSubscriptions =
    await fetchAllPublicFinalSubscriptionsForContractAndToken(
      contract,
      tokenId,
      source,
      ctx
    );

  const subscriptionRanks = new Map<string, number>();
  for (let i = 0; i < publicSubscriptions.length; i++) {
    subscriptionRanks.set(publicSubscriptions[i].consolidation_key, i + 1);
  }

  const phaseSubscriptions = publicSubscriptions.length;

  const airdrops: ResultsResponse[] = publicSubscriptions.map((sub) => ({
    wallet: sub.airdrop_address,
    amount: 1
  }));
  await writePhases(
    { contract, tokenId },
    'Public',
    phaseSubscriptions,
    publicSubscriptions.map((sub) => ({
      id: sub.id,
      rank: subscriptionRanks.get(sub.consolidation_key)
    })),
    targets,
    ctx
  );

  const mergedAirDrops = mergeDuplicateWallets(airdrops);

  return { airdrops: mergedAirDrops };
}

function filterSubscriptions(
  wallets: string[],
  subscriptions: NFTFinalSubscription[]
): NFTFinalSubscription[] {
  const walletSet = new Set(wallets);
  return subscriptions.filter((s) => {
    const subWallets = s.consolidation_key.split('-');
    return !s.phase && subWallets.some((sw) => walletSet.has(sw));
  });
}

/** The card's identity final rows before a reset, for its journal entry. */
function phaseResetBefore(
  contract: string,
  tokenId: number,
  options: DbQueryOptions
): Promise<JournalBefore> {
  return journalBefore(
    { rows: [{ table: 'final', keys: [{ contract, token_id: tokenId }] }] },
    options
  );
}

/** Journals a reset of the card's phases on the identity rows. */
async function journalPhaseReset(
  contract: string,
  tokenId: number,
  before: JournalBefore,
  options: DbQueryOptions
): Promise<void> {
  await journal(
    {
      kind: 'phase',
      inputs: { contract, token_id: tokenId, phase: null, reset: true },
      before
    },
    options
  );
}

/**
 * In shadow, resets the card's identity final rows on their own, after the
 * legacy reset has committed: a failure here never undoes the legacy reset.
 * It holds the card's Drop Forge preparation row, as the pulls and their
 * shadow splits do, so a pull can't land between its read and its write.
 */
async function shadowResetIdentityRows(
  contract: string,
  tokenId: number
): Promise<void> {
  try {
    await sqlExecutor.executeNativeQueriesInTransaction(
      async (wrappedConnection) => {
        await sqlExecutor.execute(
          `SELECT id FROM ${DROP_FORGE_PREPARATIONS_TABLE} WHERE id = :id FOR UPDATE`,
          { id: preparationKey(contract, tokenId) },
          { wrappedConnection }
        );
        const resetBefore = await phaseResetBefore(contract, tokenId, {
          wrappedConnection
        });
        await sqlExecutor.execute(
          `UPDATE ${IDENTITY_SUBSCRIPTION_TABLES.final}
            SET phase = NULL, phase_subscriptions = -1, phase_position = -1
            WHERE contract = :contract AND token_id = :tokenId`,
          { contract, tokenId },
          { wrappedConnection }
        );
        await journalPhaseReset(contract, tokenId, resetBefore, {
          wrappedConnection
        });
      }
    );
  } catch (error) {
    // The legacy reset stands; the gate sees the failure, as for a split.
    shadowLogger.error('[SHADOW ALLOWLIST RESET FAILED]', error);
    await saveFailedReport('PHASE', { contract, tokenId }, error).catch(
      (reportError) =>
        shadowLogger.error('[FAILED REPORT NOT SAVED]', reportError)
    );
  }
}

/**
 * Clears a card's distribution: the subscriptions' phase columns, its
 * distribution rows (automatic airdrops stay), merkle roots and proofs, and
 * normalized rows, on the caller's connection. Run it inside Drop Forge's
 * reset, as resetAllowlist and the logged reset route do, so its checks
 * come first.
 *
 * After the subscriptions switch both final tables are reset here, and the
 * identity rows' reset is journaled, in the caller's transaction. In shadow
 * the legacy table is reset here, and the identity table once the caller's
 * transaction has committed (afterCommitAwaited), never after it rolls back.
 */
export async function resetAllowlistRows(
  contract: string,
  tokenId: number,
  ctx: RequestContext
): Promise<void> {
  const wrappedConnection = ctx.connection;
  if (!wrappedConnection) {
    // The rows go together or not at all.
    return sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      resetAllowlistRows(contract, tokenId, { ...ctx, connection })
    );
  }
  await clearNetworkMuseumAllocation(contract, tokenId, ctx);
  const contractLower = contract.toLowerCase();
  const mode = await subscriptionsIdentitySwitch.writeModeOrFail();
  const finals =
    mode === 'TRUTH'
      ? [SUBSCRIPTIONS_NFTS_FINAL_TABLE, IDENTITY_SUBSCRIPTION_TABLES.final]
      : [SUBSCRIPTIONS_NFTS_FINAL_TABLE];
  const resetBefore =
    mode === 'TRUTH'
      ? await phaseResetBefore(contract, tokenId, { wrappedConnection })
      : null;
  for (const final of finals) {
    await sqlExecutor.execute(
      `UPDATE ${final}
        SET phase = NULL, phase_subscriptions = -1, phase_position = -1
        WHERE contract = :contract AND token_id = :tokenId`,
      { contract, tokenId },
      { wrappedConnection }
    );
  }
  if (resetBefore) {
    await journalPhaseReset(contract, tokenId, resetBefore, {
      wrappedConnection
    });
  }

  await sqlExecutor.execute(
    `DELETE FROM ${DISTRIBUTION_TABLE}
       WHERE contract = :contract
         AND card_id = :tokenId
         AND phase NOT IN (:automaticAirdropPhases)`,
    {
      contract: contractLower,
      tokenId,
      automaticAirdropPhases: [...DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES]
    },
    { wrappedConnection }
  );

  await sqlExecutor.execute(
    `DELETE FROM ${MINTING_MERKLE_PROOFS_TABLE}
       WHERE merkle_root IN (
         SELECT merkle_root
         FROM ${MINTING_MERKLE_ROOTS_TABLE}
         WHERE contract = :contract
           AND card_id = :tokenId
       )`,
    {
      contract: contractLower,
      tokenId
    },
    { wrappedConnection }
  );

  await sqlExecutor.execute(
    `DELETE FROM ${MINTING_MERKLE_ROOTS_TABLE}
       WHERE contract = :contract
         AND card_id = :tokenId`,
    {
      contract: contractLower,
      tokenId
    },
    { wrappedConnection }
  );

  await sqlExecutor.execute(
    `DELETE FROM ${DISTRIBUTION_NORMALIZED_TABLE} WHERE contract = :contract AND card_id = :tokenId`,
    {
      contract: contractLower,
      tokenId
    },
    { wrappedConnection }
  );

  if (mode === 'SHADOW') {
    await afterCommitAwaited(wrappedConnection, () =>
      shadowResetIdentityRows(contract, tokenId)
    );
  }
}

export async function resetAllowlist(contract: string, tokenId: number) {
  await resetDistributionPreparation(contract, tokenId, (ctx) =>
    resetAllowlistRows(contract, tokenId, ctx)
  );
}
