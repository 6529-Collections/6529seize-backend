import { createPublicKey } from 'node:crypto';
import {
  computeAddress,
  hexlify,
  recoverAddress,
  Signature,
  toBeHex
} from 'ethers';

// What a secp256k1 key held in AWS KMS (ECC_SECG_P256K1) signs: a 32-byte
// digest, returned as an ASN.1 DER ECDSA signature without a recovery id.
// These helpers turn it into an Ethereum signature: low s, and the v that
// recovers the key's own address.

const CURVE_ORDER = BigInt(
  '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);

/** Builds the error a caller throws for a signature it refuses. */
export type KmsSignatureError = (message: string) => Error;

const plainError: KmsSignatureError = (message) => new Error(message);

/**
 * r and s of a KMS DER signature, as 32-byte hex, with s folded into the
 * lower half of the curve order (EIP-2).
 */
export function decodeKmsSignature(
  der: Uint8Array,
  fail: KmsSignatureError = plainError
): { r: string; s: string } {
  const bytes = Buffer.from(der);
  if (bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2 || bytes[2] !== 2)
    throw fail('Invalid KMS signature');
  const rLength = bytes[3];
  const sOffset = 4 + rLength;
  const sLength = bytes[sOffset + 1];
  if (bytes[sOffset] !== 2 || sOffset + 2 + sLength !== bytes.length)
    throw fail('Invalid KMS signature');
  const parseInteger = (offset: number, length: number) => {
    if (length < 1 || length > 33 || (bytes[offset] & 0x80) !== 0)
      throw fail('Invalid KMS signature integer');
    const value = BigInt(hexlify(bytes.subarray(offset, offset + length)));
    if (value <= BigInt(0) || value >= CURVE_ORDER)
      throw fail('KMS signature integer out of range');
    return value;
  };
  const r = parseInteger(4, rLength);
  let s = parseInteger(sOffset + 2, sLength);
  if (s > CURVE_ORDER / BigInt(2)) s = CURVE_ORDER - s;
  return { r: toBeHex(r, 32), s: toBeHex(s, 32) };
}

/**
 * The uncompressed secp256k1 public key (0x04, x, y) of a KMS public key
 * (SPKI DER), or null when it is no secp256k1 key.
 */
export function secp256k1PublicKeyOfSpki(spki: Uint8Array): string | null {
  try {
    const jwk = createPublicKey({
      key: Buffer.from(spki),
      format: 'der',
      type: 'spki'
    }).export({ format: 'jwk' });
    if (jwk.kty !== 'EC' || jwk.crv !== 'secp256k1' || !jwk.x || !jwk.y) {
      return null;
    }
    return hexlify(
      Buffer.concat([
        Buffer.from([4]),
        Buffer.from(jwk.x, 'base64url'),
        Buffer.from(jwk.y, 'base64url')
      ])
    );
  } catch {
    return null;
  }
}

/**
 * The Ethereum address (lower case) of a KMS secp256k1 public key (SPKI
 * DER): the last 20 bytes of the keccak256 of its uncompressed key. Null
 * when it is no secp256k1 key.
 */
export function ethereumAddressOfSpki(spki: Uint8Array): string | null {
  const publicKey = secp256k1PublicKeyOfSpki(spki);
  return publicKey ? computeAddress(publicKey).toLowerCase() : null;
}

/**
 * The Ethereum signature of a KMS DER signature over `digest`: low s, and
 * the v whose recovery is `address`. Null when neither v recovers it (the
 * key is not the address's, or the digest is not what was signed).
 */
export function recoverKmsSignature(
  der: Uint8Array,
  digest: string,
  address: string,
  fail: KmsSignatureError = plainError
): Signature | null {
  const { r, s } = decodeKmsSignature(der, fail);
  for (const yParity of [0, 1] as const) {
    const signature = Signature.from({ r, s, yParity });
    if (
      recoverAddress(digest, signature).toLowerCase() === address.toLowerCase()
    ) {
      return signature;
    }
  }
  return null;
}
