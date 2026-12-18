import { MarketValidationError } from '@/marketplace/provider.types';

export const MIN_OFFER_SECONDS = 3600;
const SIGNING_AND_TRANSIT_SECONDS = 60;

export function offerExpiryTooSoon() {
  return new MarketValidationError(
    'OFFER_EXPIRY_TOO_SOON',
    'Choose an offer expiry at least one hour from now.'
  );
}

// OpenSea checks the exact order duration and time remaining at receipt separately.
// Only the latter has a one-minute signing and transit allowance.
export function assertOfferExpiry(expiry: number, start: number) {
  const now = Math.floor(Date.now() / 1000);
  if (
    expiry - start < MIN_OFFER_SECONDS ||
    expiry - now < MIN_OFFER_SECONDS - SIGNING_AND_TRANSIT_SECONDS
  )
    throw offerExpiryTooSoon();
}
