import type { ApiCommittedSubscriptionReceipt } from '@/api/generated/models/ApiCommittedSubscriptionReceipt';

export interface TrialState {
  readonly revision: string;
  readonly expiresAtMs: number;
  readonly commitment?: ApiCommittedSubscriptionReceipt;
  readonly idempotencyKey?: string;
}

export interface TrialStore {
  get(wallet: string): Promise<TrialState | null>;
  /** Atomically check revision and exclusive expiry against the store's clock. */
  compareAndSet(
    wallet: string,
    expectedRevision: string | null,
    next: TrialState,
    validUntilMs: number
  ): Promise<boolean>;
}
