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
