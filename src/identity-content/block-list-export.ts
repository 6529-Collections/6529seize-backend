import { createHash } from 'node:crypto';
import { cidHex } from '@/chain-gateway/chain-gateway.client';
import { rawCidText } from '@/identity-content/raw-cid';

/*
 * The block list as nodes read it: a strict subset of the IPFS compact
 * denylist format, version 1 (IPIP-383, a `.deny` file):
 *
 *   version: 1
 *   name: <name>
 *   sequence: <whole number>
 *   ---
 *   //<double hash>        (or /ipfs/<CID> in the raw form)
 *
 * UTF-8 without a BOM, LF line ends. One rule per blocked content, sorted,
 * each once. Nothing else is written: no reasons, notes or who blocked it,
 * no comments and no unblock (`!`) lines. A CID taken off the list is
 * simply left out of the next list, which replaces the last one whole.
 */

/** The largest list a node reads. */
export const BLOCK_LIST_MAX_BYTES = 8 * 1024 * 1024;

/** The most rules a node reads. */
export const BLOCK_LIST_MAX_RULES = 1024 * 1024;

/**
 * How a rule names the content:
 * - `double_hash`: IPIP-383 `//`, which blocks without naming it. The
 *   content's multihash (sha2-256) in base58btc (its `Qm...` form) is
 *   hashed with sha256, and that hash is written as a sha2-256 multihash
 *   in base58btc.
 * - `raw`: `/ipfs/<raw CID>`, which names it.
 */
export type BlockListForm = 'double_hash' | 'raw';

export interface BlockListHeader {
  /** Letters, digits, spaces, dots, dashes and underscores; 1 to 100. */
  readonly name: string;
  /** Grows with each list published; a whole number. */
  readonly sequence: number;
}

export interface BlockListFile {
  readonly bytes: Buffer;
  readonly rules: number;
  /** The file's sha256, 64 lowercase hex digits. */
  readonly sha256: string;
}

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Bitcoin base58, as multibase `z` writes it without its prefix. */
export function base58btc(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (let b = 0; b < bytes.length; b++) {
    let carry = bytes[b];
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] * 256;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let text = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) text += '1';
  for (let i = digits.length - 1; i >= 0; i--)
    text += BASE58_ALPHABET[digits[i]];
  return text;
}

const SHA2_256_PREFIX = Buffer.from([0x12, 0x20]);

function sha2_256Multihash(digest: Buffer): Buffer {
  return Buffer.concat([SHA2_256_PREFIX, digest]);
}

/** The rule that blocks the content a raw sha2-256 CID names. */
export function blockListRule(cid: string, form: BlockListForm): string {
  const raw = rawCidText(cid);
  if (raw === null) {
    throw new Error(`not a raw sha2-256 CID: ${cid.slice(0, 100)}`);
  }
  if (form === 'raw') return `/ipfs/${raw}`;
  const digest = Buffer.from(cidHex(raw).slice('0x01551220'.length), 'hex');
  const named = base58btc(sha2_256Multihash(digest));
  const hash = createHash('sha256').update(named, 'ascii').digest();
  return `//${base58btc(sha2_256Multihash(hash))}`;
}

/**
 * UTF-16 code-unit order, as a sort with no compare function gives: the same
 * on every machine, where a locale order is not.
 */
export function byCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,98}[A-Za-z0-9._-])?$/;

/**
 * The list file for the blocked CIDs. Only each row's `cid` is read, so
 * nothing else of a block row can reach the file.
 */
export function exportBlockList(
  rows: Iterable<{ readonly cid: string }>,
  header: BlockListHeader,
  form: BlockListForm = 'double_hash'
): BlockListFile {
  if (!NAME.test(header.name)) {
    throw new Error('the list name must be 1 to 100 plain characters');
  }
  if (!Number.isSafeInteger(header.sequence) || header.sequence < 0) {
    throw new Error('the sequence must be a whole number');
  }
  const rules = new Set<string>();
  for (const row of Array.from(rows)) rules.add(blockListRule(row.cid, form));
  if (rules.size > BLOCK_LIST_MAX_RULES) {
    throw new Error(`${rules.size} rules, more than ${BLOCK_LIST_MAX_RULES}`);
  }
  const lines = [
    'version: 1',
    `name: ${header.name}`,
    `sequence: ${header.sequence}`,
    '---',
    ...Array.from(rules).sort(byCodeUnits)
  ];
  const bytes = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  if (bytes.length > BLOCK_LIST_MAX_BYTES) {
    throw new Error(`${bytes.length} bytes, more than ${BLOCK_LIST_MAX_BYTES}`);
  }
  return {
    bytes,
    rules: rules.size,
    sha256: createHash('sha256').update(bytes).digest('hex')
  };
}

/** A block list file read back, for runs that pin by hand. */
export interface BlockListReader {
  readonly rules: number;
  /** Whether the list blocks the content a raw sha2-256 CID names. */
  isBlocked(cid: string): boolean;
}

/**
 * Reads a list in the form exportBlockList writes: a header with
 * `version: 1` up to a `---` line, then `/ipfs/<raw CID>` and
 * `//<double hash>` rules, comments and blank lines. It fails closed: an
 * empty file, a missing `version: 1` or `---` line, or any other line (an
 * unblock, another CID form, a path) stops the read, so that a lost or
 * cut file never reads as a list that blocks nothing.
 */
export function readBlockList(text: string): BlockListReader {
  if (text.charCodeAt(0) === 0xfeff) {
    throw new Error('the block list starts with a byte order mark');
  }
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  const end = lines.indexOf('---');
  if (end < 0) {
    throw new Error('the block list has no `---` line after its header');
  }
  const versions = lines
    .slice(0, end)
    .filter((line) => /^version\s*:/.test(line))
    .map((line) => line.slice(line.indexOf(':') + 1).trim());
  if (versions.length !== 1 || versions[0] !== '1') {
    throw new Error('the block list header needs one `version: 1` line');
  }
  const raw = new Set<string>();
  const hashed = new Set<string>();
  for (let n = end + 1; n < lines.length; n++) {
    const line = lines[n].trim();
    if (!line || line.startsWith('#')) continue;
    const rule = line.split(/\s+/)[0];
    const cid = rule.startsWith('/ipfs/')
      ? rawCidText(rule.slice('/ipfs/'.length).replace(/\/\*$/, ''))
      : null;
    if (cid !== null) {
      raw.add(cid);
    } else if (/^\/\/Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(rule)) {
      hashed.add(rule);
    } else {
      throw new Error(`block list line ${n + 1}: not a rule this run reads`);
    }
  }
  return {
    rules: raw.size + hashed.size,
    isBlocked(cid: string): boolean {
      const text = rawCidText(cid);
      if (text === null) return false;
      return raw.has(text) || hashed.has(blockListRule(text, 'double_hash'));
    }
  };
}
