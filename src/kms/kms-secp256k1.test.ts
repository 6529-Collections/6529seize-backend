import { generateKeyPairSync } from 'node:crypto';
import fc from 'fast-check';
import { computeAddress, hexlify, SigningKey, Wallet } from 'ethers';
import { derSignature } from '@/tests/fixtures/bot-kms.fixture';
import {
  decodeKmsSignature,
  ethereumAddressOfSpki,
  recoverKmsSignature,
  secp256k1PublicKeyOfSpki
} from './kms-secp256k1';

const ORDER = BigInt(
  '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);

function secp256k1Pair() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const signingKey = new SigningKey(
    hexlify(
      Buffer.from(pair.privateKey.export({ format: 'jwk' }).d!, 'base64url')
    )
  );
  return {
    signingKey,
    spki: pair.publicKey.export({ format: 'der', type: 'spki' }),
    address: computeAddress(signingKey.publicKey).toLowerCase()
  };
}

describe('KMS secp256k1 helpers', () => {
  it('derives the Ethereum address of a KMS public key', () => {
    const { spki, signingKey, address } = secp256k1Pair();
    expect(ethereumAddressOfSpki(spki)).toBe(address);
    expect(secp256k1PublicKeyOfSpki(spki)).toBe(signingKey.publicKey);
  });

  it('reads no address from a key of another curve, or from junk', () => {
    const ed25519 = generateKeyPairSync('ed25519').publicKey.export({
      format: 'der',
      type: 'spki'
    });
    const p256 = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1'
    }).publicKey.export({ format: 'der', type: 'spki' });
    expect(ethereumAddressOfSpki(ed25519)).toBeNull();
    expect(ethereumAddressOfSpki(p256)).toBeNull();
    expect(ethereumAddressOfSpki(Buffer.from('not a key'))).toBeNull();
  });

  it('recovers a low-s signature with the v of the address, high s or not', () => {
    const { signingKey, address } = secp256k1Pair();
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.boolean(),
        (bytes, highS) => {
          const digest = hexlify(bytes);
          const signed = signingKey.sign(digest);
          const s = BigInt(signed.s);
          const der = derSignature(BigInt(signed.r), highS ? ORDER - s : s);
          const signature = recoverKmsSignature(der, digest, address);
          expect(signature?.serialized).toBe(signed.serialized);
          expect(BigInt(signature!.s) <= ORDER / BigInt(2)).toBe(true);
        }
      ),
      { numRuns: 25 }
    );
  });

  it('recovers nothing for another address', () => {
    const { signingKey } = secp256k1Pair();
    const digest = '0x' + '11'.repeat(32);
    const signed = signingKey.sign(digest);
    expect(
      recoverKmsSignature(
        derSignature(BigInt(signed.r), BigInt(signed.s)),
        digest,
        Wallet.createRandom().address
      )
    ).toBeNull();
  });

  it('throws the caller error for a malformed signature', () => {
    class Refused extends Error {
      constructor(message: string) {
        super(message);
        Object.setPrototypeOf(this, new.target.prototype);
      }
    }
    for (const bytes of [
      Buffer.from([]),
      Buffer.from([0x30, 0, 2, 32]),
      derSignature(BigInt(0), BigInt(1)),
      derSignature(BigInt(1), ORDER)
    ]) {
      expect(() =>
        decodeKmsSignature(bytes, (message) => new Refused(message))
      ).toThrow(Refused);
    }
    expect(() => decodeKmsSignature(Buffer.from([]))).toThrow(
      'Invalid KMS signature'
    );
  });
});
