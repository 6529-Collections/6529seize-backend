import { describe, expect, it } from '@jest/globals';
import { keccak256, solidityPackedKeccak256 } from 'ethers';
import fc from 'fast-check';
import { MerkleTree } from 'merkletreejs';
import { computeAllowlistMerkle } from './allowlist-merkle';

function hashToBuffer(data: Buffer): Buffer {
  return Buffer.from(keccak256(new Uint8Array(data)).slice(2), 'hex');
}

/** The tree and leaf-search proofs computed before proofs took an index. */
function referenceMerkle(entries: Array<{ address: string; amount: number }>) {
  const totals = Array.from(sumAmountsByAddress(entries).entries()).sort(
    (a, b) => a[0].localeCompare(b[0])
  );
  const leaves: Buffer[] = [];
  const owners: string[] = [];
  for (const [address, amount] of totals) {
    for (let i = 0; i < amount; i++) {
      const leaf = solidityPackedKeccak256(
        ['address', 'uint32'],
        [address, leaves.length]
      );
      leaves.push(Buffer.from(leaf.slice(2), 'hex'));
      owners.push(address);
    }
  }
  const tree = new MerkleTree(leaves, hashToBuffer, { sortPairs: true });
  const proofsByAddress: Record<
    string,
    { merkleProof: string[]; value: number }[]
  > = {};
  leaves.forEach((leaf, value) => {
    proofsByAddress[owners[value]] ??= [];
    proofsByAddress[owners[value]].push({
      merkleProof: tree.getHexProof(leaf),
      value
    });
  });
  return { tree, leaves, merkleRoot: tree.getHexRoot(), proofsByAddress };
}

function sumAmountsByAddress(
  entries: Array<{ address: string; amount: number }>
) {
  const map = new Map<string, number>();
  for (const entry of entries) {
    const key = entry.address.toLowerCase();
    map.set(key, (map.get(key) ?? 0) + entry.amount);
  }
  return map;
}

describe('computeAllowlistMerkle', () => {
  it('is deterministic regardless of input ordering', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            address: fc
              .hexaString({ minLength: 40, maxLength: 40 })
              .map((hex) => `0x${hex}`),
            amount: fc.integer({ min: 1, max: 5 })
          }),
          { minLength: 1, maxLength: 50 }
        ),
        (entries) => {
          const resultA = computeAllowlistMerkle(entries);
          const resultB = computeAllowlistMerkle([...entries].reverse());
          expect(resultA.merkleRoot).toBe(resultB.merkleRoot);
          expect(resultA.proofsByAddress).toEqual(resultB.proofsByAddress);
        }
      ),
      { numRuns: 50 }
    );
  });

  it('returns one proof item per allowed spot with unique indices', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            address: fc
              .hexaString({ minLength: 40, maxLength: 40 })
              .map((hex) => `0x${hex}`),
            amount: fc.integer({ min: 1, max: 5 })
          }),
          { minLength: 1, maxLength: 25 }
        ),
        (entries) => {
          const result = computeAllowlistMerkle(entries);
          expect(result.merkleRoot).toMatch(/^0x[a-fA-F0-9]{64}$/);

          const totals = sumAmountsByAddress(entries);
          for (const [address, total] of Array.from(totals.entries())) {
            expect(result.proofsByAddress[address]).toHaveLength(total);
          }

          const allValues = Object.values(result.proofsByAddress)
            .flat()
            .map((proof) => proof.value);
          const totalLeaves = Array.from(totals.values()).reduce(
            (a, b) => a + b,
            0
          );
          expect(allValues).toHaveLength(totalLeaves);
          const unique = new Set(allValues);
          expect(unique.size).toBe(totalLeaves);
          expect(Math.min(...allValues)).toBe(0);
          expect(Math.max(...allValues)).toBe(totalLeaves - 1);
        }
      ),
      { numRuns: 50 }
    );
  });

  it('gives the same root and proofs as a leaf-search proof', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            address: fc
              .hexaString({ minLength: 40, maxLength: 40 })
              .map((hex) => `0x${hex}`),
            amount: fc.integer({ min: 1, max: 5 })
          }),
          { minLength: 1, maxLength: 25 }
        ),
        (entries) => {
          const result = computeAllowlistMerkle(entries);
          const reference = referenceMerkle(entries);
          expect(result.merkleRoot).toBe(reference.merkleRoot);
          expect(result.proofsByAddress).toEqual(reference.proofsByAddress);
          for (const items of Object.values(result.proofsByAddress)) {
            for (const { merkleProof, value } of items) {
              expect(
                reference.tree.verify(
                  merkleProof,
                  reference.leaves[value],
                  result.merkleRoot
                )
              ).toBe(true);
            }
          }
        }
      ),
      { numRuns: 50 }
    );
  });

  it('throws on invalid addresses', () => {
    expect(() =>
      computeAllowlistMerkle([{ address: 'not-an-address', amount: 1 }])
    ).toThrow(/Invalid allowlist address/);
  });
});
