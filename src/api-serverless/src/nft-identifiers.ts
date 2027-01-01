/** An Ethereum address: `0x` and 40 hexadecimal digits, in any casing. */
export const ETH_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** Decimal (up to 78 digits) or `0x` hex (up to 64 digits) token ids. */
export const TOKEN_ID_PATTERN = /^(\d{1,78}|0x[0-9a-fA-F]{1,64})$/;

const MAX_UINT256 = (BigInt(1) << BigInt(256)) - BigInt(1);

/**
 * A token id's canonical form: its uint256 value in decimal without
 * leading zeros, so "1", "01" and "0x1" are the same token. Null for
 * anything TOKEN_ID_PATTERN refuses or above the uint256 maximum.
 */
export function canonicalTokenId(tokenId: string): string | null {
  if (!TOKEN_ID_PATTERN.test(tokenId)) {
    return null;
  }
  const value = BigInt(tokenId);
  return value <= MAX_UINT256 ? value.toString() : null;
}
