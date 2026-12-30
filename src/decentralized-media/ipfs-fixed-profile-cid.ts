import { createHash } from 'node:crypto';

/**
 * The IPFS CID of a file under one fixed import profile: CIDv1, sha2-256, raw
 * leaves, 262,144-byte chunks and the balanced UnixFS layout with at most 174
 * links per node, written in lowercase base32. It is what
 *
 *   ipfs add --cid-version=1 --raw-leaves --chunker=size-262144 FILE
 *
 * prints with kubo's default import settings. A file of at most one chunk is
 * a single raw block (`bafkrei...`); a larger file's root is a dag-pb UnixFS
 * node (`bafybei...`).
 *
 * The 6529 Stream contracts accept an `ipfs://` address only in this form, so
 * that anyone can recompute a file's address from its bytes. The reference is
 * `tools/content/cid.py` in the 6529-stream repository; the test vectors here
 * are that repository's golden vectors.
 */
export const IPFS_FIXED_PROFILE_CHUNK_BYTES = 262_144;
export const IPFS_FIXED_PROFILE_MAX_LINKS = 174;

const CODEC_RAW = 0x55;
const CODEC_DAG_PB = 0x70;
const MULTIHASH_SHA2_256 = 0x12;
const SHA2_256_BYTES = 32;
const UNIXFS_TYPE_FILE = 2;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** A block of the DAG as its parent links it. */
type DagNode = {
  /** Binary CIDv1. */
  readonly cid: Buffer;
  /** The block's size plus its links' Tsize. */
  readonly tsize: number;
  /** The file bytes under it. */
  readonly filesize: number;
};

/** Unsigned LEB128, as protobuf and multiformats write it. */
function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  do {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? byte + 128 : byte);
  } while (rest > 0);
  return Buffer.from(out);
}

/** RFC 4648 base32, lowercase, without padding. */
function base32(data: Buffer): string {
  let bits = 0;
  let buffer = 0;
  let out = '';
  for (let index = 0; index < data.length; index++) {
    buffer = (buffer << 8) | data[index];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

function lengthDelimitedField(fieldNumber: number, value: Buffer): Buffer {
  return Buffer.concat([
    varint(fieldNumber * 8 + 2),
    varint(value.length),
    value
  ]);
}

function varintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([varint(fieldNumber * 8), varint(value)]);
}

function binaryCid(codec: number, block: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0x01, codec, MULTIHASH_SHA2_256, SHA2_256_BYTES]),
    createHash('sha256').update(block).digest()
  ]);
}

function leafNode(chunk: Buffer): DagNode {
  return {
    cid: binaryCid(CODEC_RAW, chunk),
    tsize: chunk.length,
    filesize: chunk.length
  };
}

function sumOf(nodes: DagNode[], pick: (node: DagNode) => number): number {
  return nodes.reduce((total, node) => total + pick(node), 0);
}

/**
 * A dag-pb UnixFS file node. `Links` (field 2) come first, in order, then
 * `Data` (field 1). A link is the child's binary CID, an empty `Name` written
 * as present, and `Tsize`. `Data` is a UnixFS `File`, its `filesize`, and one
 * unpacked `blocksizes` entry per child.
 */
function internalNode(children: DagNode[]): DagNode {
  const filesize = sumOf(children, (child) => child.filesize);
  const links = children.map((child) =>
    lengthDelimitedField(
      2,
      Buffer.concat([
        lengthDelimitedField(1, child.cid),
        lengthDelimitedField(2, Buffer.alloc(0)),
        varintField(3, child.tsize)
      ])
    )
  );
  const unixFsData = Buffer.concat([
    varintField(1, UNIXFS_TYPE_FILE),
    varintField(3, filesize),
    ...children.map((child) => varintField(4, child.filesize))
  ]);
  const block = Buffer.concat([...links, lengthDelimitedField(1, unixFsData)]);
  return {
    cid: binaryCid(CODEC_DAG_PB, block),
    tsize: block.length + sumOf(children, (child) => child.tsize),
    filesize
  };
}

/** The file's chunks as leaves, read in order. */
class LeafCursor {
  private offset = 0;

  constructor(private readonly data: Buffer) {}

  done(): boolean {
    return this.offset >= this.data.length;
  }

  take(): DagNode {
    const chunk = this.data.subarray(
      this.offset,
      this.offset + IPFS_FIXED_PROFILE_CHUNK_BYTES
    );
    this.offset += chunk.length;
    return leafNode(chunk);
  }
}

/**
 * A node of `depth` holding `first` (if any), then leaves (depth 1) or filled
 * subtrees of `depth - 1`, while it has room and data remains.
 */
function fillNode(
  leaves: LeafCursor,
  first: DagNode | null,
  depth: number
): DagNode {
  const children: DagNode[] = first ? [first] : [];
  while (children.length < IPFS_FIXED_PROFILE_MAX_LINKS && !leaves.done()) {
    children.push(
      depth === 1 ? leaves.take() : fillNode(leaves, null, depth - 1)
    );
  }
  return internalNode(children);
}

/**
 * The balanced layout as kubo builds it: the first leaf is the root until a
 * second chunk exists. Each time the root is full it becomes the first child
 * of a root one level deeper.
 */
function rootNode(data: Buffer): DagNode {
  const leaves = new LeafCursor(data);
  if (leaves.done()) {
    return leafNode(Buffer.alloc(0));
  }
  let root = leaves.take();
  let depth = 0;
  while (!leaves.done()) {
    depth += 1;
    root = fillNode(leaves, root, depth);
  }
  return root;
}

/** The fixed-profile CID of `data`, as text: `bafkrei...` or `bafybei...`. */
export function ipfsFixedProfileCid(data: Buffer): string {
  return `b${base32(rootNode(data).cid)}`;
}
