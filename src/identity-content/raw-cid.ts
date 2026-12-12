import { cidHex, cidPath } from '@/chain-gateway/chain-gateway.client';
import { cmsCidFromBytes, isCmsCid } from '@/profile-cms/chain/profile-cms-cid';

/*
 * Identity content (profile documents, pictures, banners) is named by
 * CIDv1, codec raw (0x55), multihash sha2-256: 36 bytes, `01 55 12 20`
 * and the sha256 of the bytes. Such a CID names one IPFS block whose
 * bytes are exactly the content, so one sha256 checks it.
 */

/** One IPFS block: Kubo refuses to exchange a bigger one with peers. */
export const MAX_BLOCK_BYTES = 1_048_576;

/** A profile document is at most 512 KiB. */
export const MAX_PROFILE_DOC_BYTES = 524_288;

/** An image (picture or banner) is at most one block. */
export const MAX_IMAGE_BYTES = MAX_BLOCK_BYTES;

/** The CID of these exact bytes, as base32 text (`bafkrei...`). */
export function rawCidOf(bytes: Uint8Array): string {
  return cmsCidFromBytes(Buffer.from(bytes));
}

/** Whether text is a raw sha2-256 CIDv1 in canonical base32 text. */
export function isRawCid(text: string): boolean {
  return isCmsCid(text);
}

/**
 * A raw sha2-256 CID as canonical base32 text, from base32 text or `0x`
 * hex (as the chain writes it); null for anything else (another codec or
 * hash, another base, a CIDv0).
 */
export function rawCidText(value: string): string | null {
  const text = value.trim();
  if (isRawCid(text)) return text;
  if (!/^0x01551220[0-9a-f]{64}$/i.test(text)) return null;
  const base32 = cidPath(cidHex(text));
  return isRawCid(base32) ? base32 : null;
}

/** Whether these bytes are the ones the CID names. */
export function bytesMatchRawCid(cid: string, bytes: Uint8Array): boolean {
  return rawCidText(cid) !== null && rawCidOf(bytes) === rawCidText(cid);
}
