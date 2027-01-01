import fc from 'fast-check';
import { keccak256 } from 'ethers';
import { MerkleTree } from 'merkletreejs';
import { BadRequestException } from '@/exceptions';
import {
  clearMerkleTreeCacheForTests,
  getProof,
  MAX_CACHED_MERKLE_TREES
} from './merkle-proof';

jest.mock('merkletreejs', () => {
  const actual = jest.requireActual('merkletreejs');
  return {
    ...actual,
    MerkleTree: jest.fn(
      (...args: ConstructorParameters<typeof actual.MerkleTree>) =>
        new actual.MerkleTree(...args)
    )
  };
});

const { MerkleTree: RealMerkleTree } = jest.requireActual('merkletreejs');

function leafFor(seed: string): string {
  return keccak256(keccak256(Buffer.from(seed, 'utf8'))).slice(2);
}

/** A tree stored the way the allowlist upload stores it. */
function storedTree(leaves: string[]): string {
  return JSON.stringify(
    new RealMerkleTree(leaves, keccak256, { sortPairs: true })
  );
}

/** Proofs from a tree built afresh, as every request did before. */
function referenceProof(leaves: string[], keccak: string): string[] {
  const tree = new RealMerkleTree(
    leaves.map((leaf) => Buffer.from(leaf, 'hex')),
    (data: Buffer) =>
      Buffer.from(keccak256(new Uint8Array(data)).slice(2), 'hex'),
    { sortPairs: true }
  );
  return tree.getHexProof(Buffer.from(keccak, 'hex'));
}

beforeEach(() => {
  clearMerkleTreeCacheForTests();
  jest.mocked(MerkleTree).mockClear();
});

describe('getProof', () => {
  it('returns the same proofs as a freshly built tree, including duplicates', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { minLength: 1, maxLength: 40 }),
        (seeds) => {
          const leaves = seeds.map(leafFor);
          const stored = storedTree(leaves);
          for (const leaf of [...leaves, leafFor('not in the tree')]) {
            expect(getProof(stored, leaf)).toEqual(
              referenceProof(leaves, leaf)
            );
            expect(getProof(stored, `0x${leaf}`)).toEqual(
              referenceProof(leaves, leaf)
            );
          }
        }
      ),
      { numRuns: 50 }
    );
  });

  it('builds each stored tree once across requests', () => {
    const leaves = ['a', 'b', 'c', 'd', 'e'].map(leafFor);
    const stored = storedTree(leaves);
    for (const leaf of leaves) {
      getProof(stored, leaf);
      getProof(stored, leaf);
    }
    expect(MerkleTree).toHaveBeenCalledTimes(1);

    getProof(storedTree([leafFor('other')]), leafFor('other'));
    expect(MerkleTree).toHaveBeenCalledTimes(2);
  });

  it('keeps a bounded number of trees, dropping the least recently used', () => {
    const stored = Array.from({ length: MAX_CACHED_MERKLE_TREES + 1 }, (_, i) =>
      storedTree([leafFor(`tree ${i}`)])
    );
    stored.forEach((tree, i) => getProof(tree, leafFor(`tree ${i}`)));
    expect(MerkleTree).toHaveBeenCalledTimes(MAX_CACHED_MERKLE_TREES + 1);

    // The newest trees are still cached; the first one was evicted.
    getProof(stored[MAX_CACHED_MERKLE_TREES], leafFor('x'));
    getProof(stored[1], leafFor('x'));
    expect(MerkleTree).toHaveBeenCalledTimes(MAX_CACHED_MERKLE_TREES + 1);
    getProof(stored[0], leafFor('x'));
    expect(MerkleTree).toHaveBeenCalledTimes(MAX_CACHED_MERKLE_TREES + 2);
  });

  it('rejects malformed input without caching it', () => {
    expect(() => getProof('not json', leafFor('a'))).toThrow(
      BadRequestException
    );
    expect(() => getProof('{"leaves":[{}]}', leafFor('a'))).toThrow(
      BadRequestException
    );
    const stored = storedTree([leafFor('a')]);
    expect(() => getProof(stored, 'zz')).toThrow(BadRequestException);
    expect(getProof(stored, leafFor('a'))).toEqual([]);
    expect(MerkleTree).toHaveBeenCalledTimes(1);
  });
});
