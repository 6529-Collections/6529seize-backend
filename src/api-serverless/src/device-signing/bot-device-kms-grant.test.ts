import { generateKeyPairSync } from 'node:crypto';
import { SigningKey, Wallet } from 'ethers';
import { KmsWallet } from '@/kms/kms-keys';
import {
  TEST_BOT_DEVICE_KEY,
  TEST_BOT_WALLET,
  TEST_BOT_WALLET_KEY
} from '@/tests/fixtures/bot-device-signing.fixture';
import {
  FakeBotAws,
  TEST_DEVICE_KEY_ARN,
  TEST_SIGNER_PATH,
  TEST_SIGNER_PATH_ARN,
  TEST_SIGNER_ROLE_ARN,
  TEST_WALLET_KEY_ARN
} from '@/tests/fixtures/bot-kms.fixture';
import {
  APP_DEVICE_GRANT_DOMAIN_V2,
  APP_DEVICE_GRANT_TYPES_V2,
  buildAppDeviceGrantMessage,
  parseAppDeviceGrantMessage
} from './app-device-grant';
import { BotDeviceGrantCliIo, main } from './bot-device-grant.cli';
import {
  parseSsmParameterArn,
  signBotDeviceGrantWithKms
} from './bot-device-kms-grant';
import { KmsKeySource, parseBotSignerConfig } from './bot-device-kms-keys';

const NOW = new Date(1_792_324_812_345);
const PROFILE = 'bot-profile';
const PARAMETER = `${TEST_SIGNER_PATH}/${PROFILE}`;
const PARAMETER_ARN = `${TEST_SIGNER_PATH_ARN}/${PROFILE}`;
const KMS_ARGS = [
  '--profile-id',
  PROFILE,
  '--kms-wallet-key',
  TEST_WALLET_KEY_ARN,
  '--kms-device-key',
  TEST_DEVICE_KEY_ARN
];
const HALF_ORDER = BigInt(
  '0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0'
);

function kmsIo(aws: FakeBotAws, env: Record<string, string> = {}) {
  const output: string[] = [];
  const messages: string[] = [];
  const io: BotDeviceGrantCliIo = {
    env,
    out: (text) => output.push(text),
    info: (text) => messages.push(text),
    readLine: () => Promise.reject(new Error('no input expected')),
    now: () => NOW,
    newSeed: () => {
      throw new Error('no seed in KMS mode');
    },
    kms: (region) => aws.kms(region),
    ssm: (region) => aws.ssm(region)
  };
  return { io, output, messages };
}

function signerSource(aws: FakeBotAws): KmsKeySource {
  const config = parseBotSignerConfig(
    TEST_SIGNER_ROLE_ARN,
    TEST_SIGNER_PATH_ARN,
    'test'
  );
  if (typeof config === 'string') throw new Error(config);
  return new KmsKeySource(config, aws, () => NOW.getTime() + 60_000);
}

describe('signBotDeviceGrantWithKms', () => {
  it('builds the bot grant for the KMS device key, signed by the KMS wallet', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const made = await signBotDeviceGrantWithKms({
      wallet: new KmsWallet(aws.kms('us-east-1'), TEST_WALLET_KEY_ARN),
      deviceKms: aws.kms('us-east-1'),
      deviceKeyArn: TEST_DEVICE_KEY_ARN,
      issuedAt: NOW
    });
    expect(made.wallet).toBe(TEST_BOT_WALLET);
    expect(made.grant).toMatchObject({
      wallet: TEST_BOT_WALLET,
      device_key: TEST_BOT_DEVICE_KEY,
      scopes: ['post', 'react'],
      origin: '6529.io',
      expires_at: 1_807_876_800
    });
    expect(
      parseAppDeviceGrantMessage(made.record.grant_message)
    ).not.toBeNull();
    // The same signature the wallet's own key makes: low s, recovered v.
    const local = await new Wallet(TEST_BOT_WALLET_KEY).signTypedData(
      APP_DEVICE_GRANT_DOMAIN_V2,
      APP_DEVICE_GRANT_TYPES_V2,
      buildAppDeviceGrantMessage(made.grant)
    );
    expect(made.record.grant_signature).toBe(local.toLowerCase());
    expect(
      BigInt('0x' + made.record.grant_signature.slice(66, 130)) <= HALF_ORDER
    ).toBe(true);
  });

  it('reads SSM parameter ARNs', () => {
    expect(parseSsmParameterArn(PARAMETER_ARN)).toEqual({
      region: 'us-east-1',
      account: '111122223333',
      name: PARAMETER
    });
    expect(parseSsmParameterArn(PARAMETER)).toBeNull();
    expect(
      parseSsmParameterArn('arn:aws:ssm:us-east-1:111122223333:parameter/one')
    ).toBeNull();
  });
});

describe('waves:bot-device-grant with KMS keys', () => {
  it('writes a signer record the backend signer accepts', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const cli = kmsIo(aws);

    await main([...KMS_ARGS, '--write-parameter', PARAMETER_ARN], cli.io);

    const record = JSON.parse(cli.output.join(''));
    expect(record.device_key_arn).toBe(TEST_DEVICE_KEY_ARN);
    expect(aws.parameters.get(PARAMETER)).toBe(JSON.stringify(record));
    expect(aws.callsOf('putParameter')[0].input).toMatchObject({
      Name: PARAMETER,
      Type: 'String',
      Overwrite: true
    });
    // The wallet key signed the grant's EIP-712 digest.
    expect(aws.callsOf('sign')[0].input).toMatchObject({
      KeyId: TEST_WALLET_KEY_ARN,
      MessageType: 'DIGEST',
      SigningAlgorithm: 'ECDSA_SHA_256'
    });

    const key = (await signerSource(aws).keys()).get(PROFILE)!;
    expect(key.grant).toMatchObject({
      wallet: TEST_BOT_WALLET,
      device_key: TEST_BOT_DEVICE_KEY,
      scopes: 'post,react',
      domain: '6529.io',
      wallet_signature: record.grant_signature
    });
    const said = cli.messages.join('');
    expect(said).toContain(`Wallet ${TEST_BOT_WALLET}`);
    expect(said).toContain(`Device key ${TEST_BOT_DEVICE_KEY}`);
    expect(said).toContain(`Grant ${key.grant.id}`);
    expect(said).toContain('Expires 16 Apr 2027');
    expect(said).toContain(`Stored the signer record at ${PARAMETER}`);
  });

  it('prints the record without writing it when no parameter is given', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const cli = kmsIo(aws);
    await main([...KMS_ARGS, '--wallet', TEST_BOT_WALLET], cli.io);
    expect(JSON.parse(cli.output.join('')).device_key_arn).toBe(
      TEST_DEVICE_KEY_ARN
    );
    expect(aws.callsOf('putParameter')).toHaveLength(0);
  });

  it.each<[string, (aws: FakeBotAws) => void, string[], RegExp]>([
    [
      'a wallet key that is not secp256k1',
      (aws) => {
        aws.keys.set(TEST_WALLET_KEY_ARN, {
          kind: 'ed25519',
          privateKey: generateKeyPairSync('ed25519').privateKey
        });
      },
      KMS_ARGS,
      /ECC_SECG_P256K1/
    ],
    [
      'a device key that is not Ed25519',
      (aws) => {
        aws.keys.set(TEST_DEVICE_KEY_ARN, {
          kind: 'secp256k1',
          signingKey: new SigningKey(Wallet.createRandom().privateKey)
        });
      },
      KMS_ARGS,
      /ECC_NIST_EDWARDS25519/
    ],
    [
      'another wallet than --wallet',
      () => undefined,
      [...KMS_ARGS, '--wallet', `0x${'22'.repeat(20)}`],
      /not of --wallet/
    ],
    [
      'a parameter of another bot',
      () => undefined,
      [...KMS_ARGS, '--write-parameter', `${TEST_SIGNER_PATH_ARN}/other-bot`],
      /must end with/
    ],
    [
      'a parameter that is no ARN',
      () => undefined,
      [...KMS_ARGS, '--write-parameter', PARAMETER],
      /SSM parameter ARN/
    ],
    [
      'a key that is no ARN',
      () => undefined,
      [
        '--profile-id',
        PROFILE,
        '--kms-wallet-key',
        'alias/bots/wallet',
        '--kms-device-key',
        TEST_DEVICE_KEY_ARN
      ],
      /KMS key \(or alias\) ARNs/
    ],
    [
      'only one of the keys',
      () => undefined,
      ['--profile-id', PROFILE, '--kms-wallet-key', TEST_WALLET_KEY_ARN],
      /both KMS key/
    ]
  ])('refuses %s, writing nothing', async (_name, setUp, args, error) => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    setUp(aws);
    const cli = kmsIo(aws);
    await expect(main(args, cli.io)).rejects.toThrow(error);
    expect(cli.output).toEqual([]);
    expect(aws.callsOf('putParameter')).toHaveLength(0);
  });

  it('refuses a KMS signature that recovers to another wallet', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const other = new FakeBotAws(() => NOW.getTime());
    other.keys.set(TEST_WALLET_KEY_ARN, {
      kind: 'secp256k1',
      signingKey: new SigningKey(Wallet.createRandom().privateKey)
    });
    const cli = kmsIo(aws);
    const io: BotDeviceGrantCliIo = {
      ...cli.io,
      kms: (region) => ({
        getPublicKey: aws.kms(region).getPublicKey,
        sign: other.kms(region).sign
      })
    };
    await expect(main(KMS_ARGS, io)).rejects.toThrow(
      /does not recover to the wallet/
    );
    expect(cli.output).toEqual([]);
  });

  it('refuses a wallet private key in KMS mode', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const cli = kmsIo(aws, { BOT_WALLET_PRIVATE_KEY: TEST_BOT_WALLET_KEY });
    await expect(main(KMS_ARGS, cli.io)).rejects.toThrow(/not used with/);
    expect(aws.calls).toHaveLength(0);
  });
});
