import { createHash } from 'node:crypto';
import { Logger } from '@/logging';
import { BadRequestException } from '@/exceptions';
import { keccak256 } from 'ethers';
import { MerkleTree } from 'merkletreejs';

const logger = Logger.get('nextgen.merkle-proof');

/**
 * Allowlist trees reused across proof requests, least recently used first.
 * Bounded by count, not size: each entry holds a tree's leaves and layers
 * (about two 32-byte buffers per leaf), for as long as the process lives.
 */
export const MAX_CACHED_MERKLE_TREES = 32;
const merkleTreeCache = new Map<string, MerkleTree>();

function hashToBuffer(data: Buffer): Buffer {
  const hex = keccak256(new Uint8Array(data));
  return Buffer.from(hex.slice(2), 'hex');
}

function parseAndValidateMerkleTree(merkle_tree: string): Buffer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(merkle_tree);
  } catch (err) {
    logger.warn('Invalid merkle_tree: parse failed', {
      inputLength: merkle_tree?.length,
      err
    });
    throw new BadRequestException(`Invalid merkle_tree: JSON parse failed`);
  }
  if (
    parsed == null ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { leaves?: unknown }).leaves)
  ) {
    logger.warn('Invalid merkle_tree: missing or invalid leaves array', {
      inputLength: merkle_tree?.length
    });
    throw new BadRequestException(
      'Invalid merkle_tree: expected object with leaves array'
    );
  }
  const leaves = (parsed as { leaves: { data?: number[] }[] }).leaves;
  const buffers: Buffer[] = [];
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i];
    const data = leaf?.data;
    if (data == null || !Array.isArray(data)) {
      throw new BadRequestException(
        `Invalid merkle_tree: leaf at index ${i} has no valid data`
      );
    }
    try {
      buffers.push(Buffer.from(data));
    } catch (err) {
      logger.warn('Invalid merkle_tree: leaf data to Buffer failed', {
        index: i,
        err
      });
      throw new BadRequestException(
        `Invalid merkle_tree: leaf at index ${i} could not be converted to Buffer`
      );
    }
  }
  return buffers;
}

/**
 * The tree for a stored merkle_tree value. A merkle root names one stored
 * tree, so a small cache keyed by the value's digest serves repeated proof
 * requests for the same root without parsing and hashing it again; any
 * other stored value gets its own entry.
 */
function getMerkleTree(merkle_tree: string): MerkleTree {
  const key = createHash('sha256').update(merkle_tree).digest('hex');
  const cached = merkleTreeCache.get(key);
  if (cached) {
    merkleTreeCache.delete(key);
    merkleTreeCache.set(key, cached);
    return cached;
  }
  const leaves = parseAndValidateMerkleTree(merkle_tree);
  const merkleTree = new MerkleTree(leaves, hashToBuffer, { sortPairs: true });
  merkleTreeCache.set(key, merkleTree);
  if (merkleTreeCache.size > MAX_CACHED_MERKLE_TREES) {
    const oldest = merkleTreeCache.keys().next().value;
    if (oldest !== undefined) {
      merkleTreeCache.delete(oldest);
    }
  }
  return merkleTree;
}

export function clearMerkleTreeCacheForTests() {
  merkleTreeCache.clear();
}

export function getProof(merkle_tree: string, keccak: string): string[] {
  const merkleTree = getMerkleTree(merkle_tree);
  const normalizedKeccak = keccak.replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(normalizedKeccak)) {
    throw new BadRequestException(
      `Invalid keccak: expected 32-byte hex string`
    );
  }
  const leafBuffer = Buffer.from(normalizedKeccak, 'hex');
  const proof = merkleTree.getProof(leafBuffer);
  return proof.map((p: { data: Buffer }) => '0x' + p.data.toString('hex'));
}
