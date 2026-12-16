import { concat, keccak256, TypedDataEncoder } from 'ethers';
import { MARKET_SEAPORT } from '@/marketplace/seaport.registry';
import { SeaportOrderComponents } from '@/marketplace/provider.types';
import { SEAPORT_ORDER_TYPES } from '@/marketplace/seaport.schema';

export const SEAPORT_DOMAIN = {
  name: 'Seaport' as const,
  version: '1.6' as const,
  chainId: 1 as const,
  verifyingContract: MARKET_SEAPORT
};

// Building an encoder walks and hashes every type string, so build it once.
let encoder: TypedDataEncoder | null = null;
let domainSeparator: string | null = null;

// One order is hashed several times in a row while it is parsed, described and
// validated; remembering the last few hashes keeps that to one hash per order.
const RECENT_HASHES_LIMIT = 256;
const recentHashes = new Map<string, string>();

function orderEncoder(): TypedDataEncoder {
  encoder ??= TypedDataEncoder.from(SEAPORT_ORDER_TYPES);
  return encoder;
}

/** The EIP-712 struct hash of signed Seaport order components (the order hash). */
export function seaportOrderHash(components: SeaportOrderComponents): string {
  const key = JSON.stringify(components);
  const known = recentHashes.get(key);
  if (known !== undefined) return known;
  const hash = orderEncoder().hashStruct('OrderComponents', components);
  if (recentHashes.size >= RECENT_HASHES_LIMIT) {
    const oldest = recentHashes.keys().next().value;
    if (oldest !== undefined) recentHashes.delete(oldest);
  }
  recentHashes.set(key, hash);
  return hash;
}

/** The EIP-712 digest a maker signs for an order hash on Seaport 1.6, chain 1. */
export function seaportOrderDigest(orderHash: string): string {
  domainSeparator ??= TypedDataEncoder.hashDomain(SEAPORT_DOMAIN);
  return keccak256(concat(['0x1901', domainSeparator, orderHash]));
}
