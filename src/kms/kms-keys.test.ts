import { TEST_BOT_DEVICE_KEY } from '@/tests/fixtures/bot-device-signing.fixture';
import {
  FakeBotAws,
  TEST_DEVICE_KEY_ARN,
  TEST_SECP256K1_KEY_ARN
} from '@/tests/fixtures/bot-kms.fixture';
import {
  KmsKeyKindError,
  parseKmsKeyArn,
  readKmsEd25519PublicKey
} from './kms-keys';

describe('KMS keys', () => {
  it('reads key ARNs, never alias ARNs', () => {
    expect(parseKmsKeyArn(` ${TEST_DEVICE_KEY_ARN} `)).toEqual({
      arn: TEST_DEVICE_KEY_ARN,
      partition: 'aws',
      region: 'us-east-1',
      account: '111122223333'
    });
    expect(
      parseKmsKeyArn('arn:aws:kms:eu-west-2:111122223333:key/abc-123')
    ).toMatchObject({ region: 'eu-west-2' });
    for (const text of [
      'arn:aws:kms:eu-west-2:111122223333:alias/bots/x/device',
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
      readKmsEd25519PublicKey(aws.kms('us-east-1'), TEST_SECP256K1_KEY_ARN)
    ).rejects.toThrow(KmsKeyKindError);
  });
});
