import { createHash } from 'node:crypto';
import fc from 'fast-check';
import {
  IPFS_FIXED_PROFILE_CHUNK_BYTES as CHUNK,
  IPFS_FIXED_PROFILE_MAX_LINKS as MAX_LINKS,
  ipfsFixedProfileCid
} from '@/decentralized-media/ipfs-fixed-profile-cid';

const BLOCK = Buffer.from(
  Array.from({ length: CHUNK }, (_, index) => index % 256)
);

/**
 * The golden vectors' input: distinct 262,144-byte chunks, chunk `k` being `k`
 * as four big-endian bytes followed by the rest of `BLOCK`, cut to `length`.
 */
function pattern(length: number): Buffer {
  const count = Math.ceil(length / CHUNK);
  const chunks = Array.from({ length: count }, (_, k) => {
    const chunk = Buffer.from(BLOCK);
    chunk.writeUInt32BE(k, 0);
    return chunk;
  });
  return Buffer.concat(chunks).subarray(0, length);
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

// tools/content/golden/cid-vectors.json in 6529-Collections/6529-stream.
const GOLDEN: ReadonlyArray<{
  name: string;
  input: () => Buffer;
  sha256: string;
  cid: string;
}> = [
  {
    name: 'empty',
    input: () => Buffer.alloc(0),
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    cid: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
  },
  {
    name: 'hello-world',
    input: () => Buffer.from('hello world', 'utf8'),
    sha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    cid: 'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e'
  },
  {
    name: 'one-chunk',
    input: () => pattern(CHUNK),
    sha256: '1a8f1c60437ba43fc27d9e70814580755456de4d5d4e2ccff17bab810b3bdacc',
    cid: 'bafkreia2r4ogaq33uq74e7m6ocauladvkrln4tk5jywm74l3voaqwo62zq'
  },
  {
    name: 'one-chunk-plus-one',
    input: () => pattern(CHUNK + 1),
    sha256: '25f399908d7e0b066e130a860496af8438ed326339f41ba5eccf4c78c26ad309',
    cid: 'bafybeiallx37pvdv3kdlfghtcgxb336exsp4qsbolhwmoqnenyawpymlbe'
  },
  {
    name: 'three-chunks-and-a-tail',
    input: () => pattern(3 * CHUNK + 1000),
    sha256: '18ca400a01434fe010d7394526015a5e0af257d5fc4a634b830364f4655e3081',
    cid: 'bafybeig3kva7vkbniwkcxcaadzhumpz7b7rzqsdhkyr5ftxumkudo7xhvi'
  },
  {
    name: 'one-full-node',
    input: () => pattern(MAX_LINKS * CHUNK),
    sha256: '4d0a50c8d8fc12958384595a867385d28a8ea7b0fca4bbcb7223f4e0513ce69d',
    cid: 'bafybeiddszoeqgxk2lykdhxe3ykmzjvnqgo3fvgmrxw5lld4pjgjs4gopa'
  },
  {
    name: 'two-levels',
    input: () => pattern((MAX_LINKS + 1) * CHUNK),
    sha256: 'e8337b749e8eba57612804c66d471ef0737a68a1bd714c97b114157cc8f7e595',
    cid: 'bafybeib46eankhoranxntbq4yii3k2vzvctv2tsdne6nem22vrfryphc5e'
  }
];

describe('ipfsFixedProfileCid', () => {
  it.each(GOLDEN)(
    'gives the golden CID for $name',
    ({ input, sha256: expectedSha256, cid }) => {
      const data = input();
      // The input is the one the vector names before its CID is compared.
      expect(sha256(data)).toBe(expectedSha256);
      expect(ipfsFixedProfileCid(data)).toBe(cid);
    }
  );

  it('gives one raw block up to one chunk and a dag-pb root above it, in the form a Stream locator takes', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 2048 }),
        fc.integer({ min: 0, max: 3 }),
        (tail, fullChunks) => {
          const data = Buffer.concat([
            pattern(fullChunks * CHUNK),
            Buffer.from(tail)
          ]);
          const cid = ipfsFixedProfileCid(data);
          const prefix = data.length <= CHUNK ? 'bafkrei' : 'bafybei';
          expect(cid).toMatch(/^[a-z2-7]{59}$/);
          expect(cid.startsWith(prefix)).toBe(true);
        }
      ),
      { numRuns: 25 }
    );
  });

  it('changes when one byte of the file changes', () => {
    const data = pattern(2 * CHUNK + 5);
    const changed = Buffer.from(data);
    changed[changed.length - 1] ^= 1;
    expect(ipfsFixedProfileCid(changed)).not.toBe(ipfsFixedProfileCid(data));
  });
});
