import { generateKeyPairSync } from 'node:crypto';
import {
  hashMessage,
  recoverAddress,
  SigningKey,
  verifyMessage,
  Wallet
} from 'ethers';
import {
  TEST_BOT_DEVICE_KEY,
  TEST_BOT_WALLET
} from '@/tests/fixtures/bot-device-signing.fixture';
import {
  FakeBotAws,
  TEST_DEVICE_KEY_ARN,
  TEST_WALLET_KEY_ARN
} from '@/tests/fixtures/bot-kms.fixture';
import {
  KmsKeyKindError,
  KmsWallet,
  parseKmsKeyArn,
  readKmsEd25519PublicKey
} from './kms-keys';

describe('KMS keys', () => {
  it('reads key and alias ARNs', () => {
    expect(parseKmsKeyArn(` ${TEST_DEVICE_KEY_ARN} `)).toEqual({
      arn: TEST_DEVICE_KEY_ARN,
      partition: 'aws',
      region: 'us-east-1',
      account: '111122223333'
    });
    expect(
      parseKmsKeyArn('arn:aws:kms:eu-west-2:111122223333:alias/bots/x/device')
    ).toMatchObject({ region: 'eu-west-2' });
    for (const text of [
      'alias/bots/x/device',
      '0f0e0d0c-1111-4222-8333-944455556666',
      'arn:aws:kms:us-east-1:1111:key/abc',
      'arn:aws:iam::111122223333:role/x'
    ]) {
      expect(parseKmsKeyArn(text)).toBeNull();
    }
  });

  it("reads an Ed25519 key's raw public key", async () => {
    const aws = FakeBotAws.withTestKeys();
    const key = await readKmsEd25519PublicKey(
      aws.kms('us-east-1'),
      TEST_DEVICE_KEY_ARN
    );
    expect(key.raw).toBe(TEST_BOT_DEVICE_KEY);
    expect(key.key.asymmetricKeyType).toBe('ed25519');
    await expect(
      readKmsEd25519PublicKey(aws.kms('us-east-1'), TEST_WALLET_KEY_ARN)
    ).rejects.toThrow(KmsKeyKindError);
  });

  describe('KmsWallet', () => {
    it('signs digests and messages as the address of its key', async () => {
      const aws = FakeBotAws.withTestKeys();
      const wallet = new KmsWallet(aws.kms('us-east-1'), TEST_WALLET_KEY_ARN);
      await expect(wallet.address()).resolves.toBe(TEST_BOT_WALLET);
      const digest = hashMessage('gm');
      const signature = await wallet.signDigest(digest);
      expect(recoverAddress(digest, signature).toLowerCase()).toBe(
        TEST_BOT_WALLET
      );
      expect(
        verifyMessage('gm', await wallet.signMessage('gm')).toLowerCase()
      ).toBe(TEST_BOT_WALLET);
      // The public key is read once.
      expect(aws.callsOf('getPublicKey')).toHaveLength(1);
      expect(aws.callsOf('sign')[0].input).toMatchObject({
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256'
      });
    });

    it('refuses a key that is no secp256k1 signing key', async () => {
      const aws = FakeBotAws.withTestKeys();
      aws.keys.set(TEST_WALLET_KEY_ARN, {
        kind: 'ed25519',
        privateKey: generateKeyPairSync('ed25519').privateKey
      });
      const wallet = new KmsWallet(aws.kms('us-east-1'), TEST_WALLET_KEY_ARN);
      await expect(wallet.address()).rejects.toThrow('ECC_SECG_P256K1');
      expect(aws.callsOf('sign')).toHaveLength(0);
    });

    it("refuses KMS's signature when it is not of the wallet's key", async () => {
      const aws = FakeBotAws.withTestKeys();
      const other = new FakeBotAws();
      other.keys.set(TEST_WALLET_KEY_ARN, {
        kind: 'secp256k1',
        signingKey: new SigningKey(Wallet.createRandom().privateKey)
      });
      const wallet = new KmsWallet(
        {
          getPublicKey: aws.kms('us-east-1').getPublicKey,
          sign: other.kms('us-east-1').sign
        },
        TEST_WALLET_KEY_ARN
      );
      await expect(wallet.signDigest(hashMessage('gm'))).rejects.toThrow(
        'does not recover to the wallet'
      );
      await expect(wallet.signDigest('0x1234')).rejects.toThrow('32-byte');
    });
  });
});
