export const MINIMUM_SUBSCRIPTION_ELIGIBILITY = 1;
export const SUBSCRIPTION_OVER_ELIGIBILITY = 'OVER_ELIGIBILITY';

export function subscriptionOverEligibilityMessage(
  tokenId: number,
  eligibility: number
): string {
  return `Eligibility count for Meme #${tokenId} is ${eligibility}. You cannot increase the subscription count beyond this limit.`;
}

export function normalizeSubscriptionEligibility(memeSets: unknown): number {
  const parsedMemeSets =
    typeof memeSets === 'number' || typeof memeSets === 'string'
      ? Number(memeSets)
      : Number.NaN;
  if (!Number.isSafeInteger(parsedMemeSets)) {
    return MINIMUM_SUBSCRIPTION_ELIGIBILITY;
  }
  return Math.max(MINIMUM_SUBSCRIPTION_ELIGIBILITY, parsedMemeSets);
}

export const SUBSCRIPTION_OPENING_CARDS = 3;

export interface SubscriptionRolloverForecast {
  readonly firstTokenId: number;
  readonly lastTokenId: number;
  /** Zero only for the preview while the preceding season’s final mint is outstanding. */
  readonly nextCardPosition: number;
  readonly previousSeasonEligibility: number;
  readonly previousSeasonEstimated?: boolean;
  readonly currentSeasonEligibility: number | null;
}

export interface SubscriptionEligibilityForecast {
  readonly nextEligibility: number;
  readonly rollover?: SubscriptionRolloverForecast;
}

export function getRolloverCardEligibility(
  tokenId: number,
  rollover: SubscriptionRolloverForecast | undefined
) {
  if (!rollover || tokenId < rollover.firstTokenId) return undefined;
  const position = tokenId - rollover.firstTokenId + 1;
  if (position <= SUBSCRIPTION_OPENING_CARDS) {
    return {
      count: rollover.previousSeasonEligibility,
      estimated:
        rollover.nextCardPosition === 0 || !!rollover.previousSeasonEstimated
    };
  }
  if (
    rollover.nextCardPosition <= SUBSCRIPTION_OPENING_CARDS &&
    tokenId <= rollover.lastTokenId
  ) {
    return { count: rollover.currentSeasonEligibility, estimated: true };
  }
  return undefined;
}

export function getSubscriptionCardCounts(
  tokenId: number,
  { nextEligibility, rollover }: SubscriptionEligibilityForecast
) {
  const defaultCount =
    getRolloverCardEligibility(tokenId, rollover)?.count ?? nextEligibility;
  return {
    defaultCount,
    // A projection can grow before cutoff. Keep the existing request range
    // and also allow a request for editions the target card already projects.
    requestLimit: Math.max(nextEligibility, defaultCount)
  };
}
