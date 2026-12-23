import { createHash } from 'node:crypto';
import { CollectingAsset } from '@/collecting/collecting.types';
import { CurrentMarketDepthOrder } from '@/market-depth/market-depth.types';
import {
  describeIndexedMarketListing,
  indexedListingCheckInputs
} from '@/marketplace/provider.opensea';
import {
  MarketDiscoveredOrder,
  MarketValidationError
} from '@/marketplace/provider.types';
import {
  MARKET_ASSET_STANDARDS,
  MARKET_ZERO_ADDRESS
} from '@/marketplace/seaport.registry';

/*
 * The signed-order check of an indexed TDH listing, and the key its result is
 * remembered under. GET /collect/tdh-listings keeps these results in Redis for
 * as long as the code that produced them is unchanged: the API build
 * fingerprints this module and everything it imports
 * (scripts/tdh-listing-check-fingerprint.cjs).
 *
 * So whatever decides a check's result must be reachable from here, and what
 * a check does not need must stay out: every extra import is one more file
 * whose change discards the remembered checks on the next deploy.
 */

/** A signed order's terms, or null when the order cannot be offered. */
export type ListingCheck = MarketDiscoveredOrder | null;

const listingCheckFields = new WeakMap<CurrentMarketDepthOrder, string>();

/**
 * Every input of a signed-order check: a changed row is checked afresh. Only
 * the signed order is taken from the stored provider response, whose other
 * fields can differ on every refresh of the books.
 */
export function listingCheckField(indexed: CurrentMarketDepthOrder): string {
  const known = listingCheckFields.get(indexed);
  if (known !== undefined) return known;
  const field = [
    indexed.order_id.toLowerCase(),
    indexed.contract.toLowerCase(),
    indexed.token_id ?? '',
    indexed.remaining_quantity,
    createHash('sha256')
      .update(JSON.stringify(indexedListingCheckInputs(indexed.source_data)))
      .digest('hex')
  ].join(':');
  listingCheckFields.set(indexed, field);
  return field;
}

/** The stored signed order's terms for this asset, when it can be offered. */
export function signedListing(
  indexed: CurrentMarketDepthOrder,
  asset: CollectingAsset
): ListingCheck {
  const standard = MARKET_ASSET_STANDARDS[asset.contract.toLowerCase()];
  if (!standard) return null;
  try {
    const order = describeIndexedMarketListing(
      indexed.source_data,
      {
        contract: asset.contract.toLowerCase(),
        tokenId: asset.token_id,
        standard
      },
      indexed.remaining_quantity
    );
    if (
      order.identity.orderHash.toLowerCase() !==
        indexed.order_id.toLowerCase() ||
      order.currency !== MARKET_ZERO_ADDRESS ||
      BigInt(order.totalWei) <= BigInt(0)
    )
      return null;
    return order;
  } catch (error) {
    if (!(error instanceof MarketValidationError)) throw error;
    return null;
  }
}
