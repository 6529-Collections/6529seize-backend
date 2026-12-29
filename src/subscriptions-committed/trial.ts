import { projectCommittedTerm } from './allocations';
import { createHash, randomUUID } from 'node:crypto';
import type { ApiCommittedSubscriptionConfirm } from '@/api/generated/models/ApiCommittedSubscriptionConfirm';
import type { ApiCommittedSubscriptionPreview } from '@/api/generated/models/ApiCommittedSubscriptionPreview';
import {
  ApiCommittedSubscriptionQuote,
  ApiCommittedSubscriptionQuotePlanEnum as Plan,
  ApiCommittedSubscriptionQuoteStatusEnum as Status
} from '@/api/generated/models/ApiCommittedSubscriptionQuote';
import type { ApiCommittedSubscriptionReceipt } from '@/api/generated/models/ApiCommittedSubscriptionReceipt';
import type { PreviewCommittedSubscriptionQuery } from '@/api/generated/routes/operations';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { exactEthToWei } from '@/subscription-coverage/subscription-coverage-money';
import { committedRange, commitmentCutoff, hasPriority } from './schedule';
import type { TrialState, TrialStore } from './trial-store';

const TRIAL_CREDIT = exactEthToWei('50');
const PRICE = exactEthToWei('0.06529');
const DAY_MS = 86_400_000;
const QUOTE_MS = 600_000;
const QUOTE_VERSION = 'staging-trial-2';

function stale(): never {
  throw new CustomApiCompliantException(409, 'Refresh the commitment preview.');
}

function newState(now: number): TrialState {
  return { revision: randomUUID(), expiresAtMs: now + DAY_MS };
}

function status(state: TrialState, total: bigint) {
  if (state.commitment) return Status.AlreadyCommitted;
  return total > TRIAL_CREDIT ? Status.InsufficientBalance : Status.Available;
}

function trialQuote(
  wallet: string,
  state: TrialState | null,
  selection: PreviewCommittedSubscriptionQuery,
  issued: number
): ApiCommittedSubscriptionQuote {
  const { cards, seasons, season_number, quantity } = selection;
  const plan = state ? Plan.Committed : Plan.Flexible;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
    throw new BadRequestException('Choose 1 to 999 copies per card.');
  }
  const range = committedRange(issued, selection);
  const dates = range.mint_dates;
  const lastMint = dates.at(-1);
  if (!lastMint) throw new Error('No mint dates in trial term.');
  const cutoff = commitmentCutoff(dates[0]);
  const total = BigInt(dates.length * quantity) * PRICE;
  const terms = {
    plan,
    cards,
    seasons,
    season_number,
    ...range,
    priority: plan === Plan.Committed && hasPriority(dates.length),
    quantity,
    card_count: dates.length,
    first_mint_at: dates[0],
    last_mint_at: lastMint,
    cutoff_at: new Date(cutoff).toISOString(),
    expires_at: new Date(
      Math.min(state?.expiresAtMs ?? cutoff, cutoff, issued + QUOTE_MS)
    ).toISOString(),
    price_wei: PRICE.toString(),
    total_wei: total.toString(),
    status: state ? status(state, total) : Status.PreviewOnly
  };
  // Recompute on confirmation. A different wallet, schedule, selection, revision
  // or terms version must require a fresh review, even after reset or eviction.
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([QUOTE_VERSION, wallet, state?.revision, issued, terms])
    )
    .digest('hex');
  const quote_id =
    issued.toString(16).padStart(12, '0') + fingerprint.slice(0, 52);
  return { quote_id, ...terms };
}

function retry(
  state: TrialState | null,
  body: ApiCommittedSubscriptionConfirm
): ApiCommittedSubscriptionReceipt {
  const receipt = state?.commitment;
  if (
    !receipt ||
    state.idempotencyKey !== body.idempotency_key ||
    receipt.quote.quote_id !== body.quote_id ||
    receipt.quote.quantity !== body.quantity ||
    receipt.quote.seasons !== body.seasons ||
    receipt.quote.cards !== body.cards ||
    receipt.quote.season_number !== body.season_number
  )
    stale();
  return receipt;
}

/** Synthetic credit only. Nothing here writes the production subscription ledger. */
export class SubscriptionTrial {
  constructor(
    private readonly store: TrialStore,
    private readonly clock: () => number = Date.now
  ) {}

  private async read(wallet: string) {
    const state = await this.store.get(wallet);
    if (state && state.expiresAtMs <= this.clock()) return null;
    if (
      state?.commitment &&
      (state.commitment.wallet !== wallet ||
        state.commitment.quote.plan === Plan.Flexible)
    )
      stale();
    return state;
  }

  public async preview(
    wallet: string,
    selection: PreviewCommittedSubscriptionQuery
  ): Promise<ApiCommittedSubscriptionPreview> {
    if (selection.plan === 'FLEXIBLE') {
      // Price comparison only. Do not initialize, query or expose a wallet's trial ledger.
      return {
        wallet,
        simulation: true,
        available_wei: TRIAL_CREDIT.toString(),
        quote: trialQuote(wallet, null, selection, this.clock())
      };
    }
    if (selection.plan !== undefined && selection.plan !== 'COMMITTED')
      throw new BadRequestException('Invalid subscription plan.');
    let state = await this.read(wallet);
    if (!state) {
      const seed = newState(this.clock());
      state = (await this.store.compareAndSet(
        wallet,
        null,
        seed,
        seed.expiresAtMs
      ))
        ? seed
        : await this.read(wallet);
    }
    const now = this.clock();
    if (!state || state.expiresAtMs <= now) stale();
    return {
      wallet,
      simulation: true,
      available_wei: state.commitment?.remaining_wei ?? TRIAL_CREDIT.toString(),
      quote: trialQuote(wallet, state, selection, now),
      commitment: state.commitment
    };
  }

  public async confirm(
    wallet: string,
    body: ApiCommittedSubscriptionConfirm
  ): Promise<ApiCommittedSubscriptionReceipt> {
    if (body.accept_terms !== true)
      throw new BadRequestException('Review and accept the trial terms.');
    const state = await this.read(wallet);
    if (!state) stale();
    if (state.commitment) return retry(state, body);
    const now = this.clock();
    const issued = Number.parseInt(body.quote_id.slice(0, 12), 16);
    if (
      !Number.isSafeInteger(issued) ||
      issued > now ||
      now - issued >= QUOTE_MS
    )
      stale();
    const quote = trialQuote(
      wallet,
      state,
      {
        cards: body.cards,
        seasons: body.seasons,
        season_number: body.season_number,
        quantity: body.quantity
      },
      issued
    );
    const validUntil = Date.parse(quote.expires_at);
    if (
      validUntil <= now ||
      quote.quote_id !== body.quote_id ||
      quote.status !== Status.Available
    )
      stale();
    const next = newState(now);
    const commitment: ApiCommittedSubscriptionReceipt = {
      id: randomUUID(),
      wallet,
      simulation: true,
      quote,
      confirmed_at: new Date(now).toISOString(),
      expires_at: new Date(next.expiresAtMs).toISOString(),
      remaining_wei: (TRIAL_CREDIT - BigInt(quote.total_wei)).toString()
    };
    const term = projectCommittedTerm(commitment);
    if (
      BigInt(term.prepaid_wei) + BigInt(term.remaining_wei) !==
      TRIAL_CREDIT
    ) {
      throw new Error('Trial credit does not reconcile.');
    }
    const written = await this.store.compareAndSet(
      wallet,
      state.revision,
      { ...next, commitment, idempotencyKey: body.idempotency_key },
      validUntil
    );
    return written ? commitment : retry(await this.read(wallet), body);
  }

  public async reset(wallet: string, commitmentId: string) {
    const state = await this.read(wallet);
    if (!commitmentId || state?.commitment?.id !== commitmentId) stale();
    const written = await this.store.compareAndSet(
      wallet,
      state.revision,
      newState(this.clock()),
      state.expiresAtMs
    );
    if (!written) stale();
    return { reset: true };
  }
}
