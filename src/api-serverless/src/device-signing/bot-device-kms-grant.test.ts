import { generateKeyPairSync } from 'node:crypto';
import { SigningKey, TypedDataEncoder, Wallet } from 'ethers';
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
  TEST_SIGNER_ROLE_ARN
} from '@/tests/fixtures/bot-kms.fixture';
import {
  APP_DEVICE_GRANT_DOMAIN_V2,
  APP_DEVICE_GRANT_TYPES_V2,
  AppDeviceGrant
} from './app-device-grant';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BotDeviceGrantCliIo,
  main,
  writeNewFile
} from './bot-device-grant.cli';
import { findBotRelayGrantProblem } from './bot-device-keys';
import {
  botSignerRecordOf,
  buildKmsBotGrant,
  parseSsmParameterArn
} from './bot-device-kms-grant';
import {
  parseBotSignerConfig,
  parseBotSignerProfileIds
} from './bot-device-key-settings';
import { KmsKeySource } from './bot-device-kms-keys';
import { GRANT_MAX_LIFETIME_SECONDS } from './device-grant-message';

// 2026-10-18T22:06:52.345Z: not on a minute.
const NOW = new Date(1_792_324_012_345);
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
// A test profile id: profile ids are UUIDs, as the signer's settings take.
const PROFILE = '00000000-0000-4000-8000-0000000000c0';
const PARAMETER = `${TEST_SIGNER_PATH}/${PROFILE}`;
const PARAMETER_ARN = `${TEST_SIGNER_PATH_ARN}/${PROFILE}`;
const KMS_ARGS = [
  '--profile-id',
  PROFILE,
  '--kms-device-key',
  TEST_DEVICE_KEY_ARN,
  '--wallet',
  TEST_BOT_WALLET
];

/** The holder signing the printed typed data in their own wallet app. */
async function holderSigns(typedDataJson: string, key = TEST_BOT_WALLET_KEY) {
  const payload = JSON.parse(typedDataJson);
  const { EIP712Domain: _domain, ...types } = payload.types;
  return new Wallet(key).signTypedData(payload.domain, types, payload.message);
}

function kmsIo(
  aws: FakeBotAws,
  {
    env = {},
    readLine = () => Promise.reject(new Error('no input expected')),
    now = NOW,
    callerAccount = '111122223333'
  }: {
    env?: Record<string, string>;
    readLine?: () => Promise<string>;
    now?: Date;
    callerAccount?: string;
  } = {}
) {
  const output: string[] = [];
  const messages: string[] = [];
  const files = new Map<string, string>();
  const io: BotDeviceGrantCliIo = {
    env,
    out: (text) => output.push(text),
    info: (text) => messages.push(text),
    readLine,
    now: () => now,
    newSeed: () => {
      throw new Error('no seed in KMS mode');
    },
    kms: (region) => aws.kms(region),
    ssm: (region) => aws.ssm(region),
    writeFile: (path, text) => files.set(path, text),
    callerAccount: async () => callerAccount
  };
  return { io, output, messages, files };
}

function signerSource(aws: FakeBotAws, nowMs: number): KmsKeySource {
  const config = parseBotSignerConfig(
    TEST_SIGNER_ROLE_ARN,
    TEST_SIGNER_PATH_ARN,
    'test',
    // As the deployed signer reads WAVES_BOT_SIGNER_PROFILE_IDS.
    parseBotSignerProfileIds(PROFILE)
  );
  expect(config).not.toEqual(expect.any(String));
  if (typeof config === 'string') throw new Error(config);
  return new KmsKeySource(config, aws, () => nowMs);
}

describe('the bot grant for a KMS device key', () => {
  it('follows the relay rules: v2, post,react, 6529.io, no encrypted messages, minute-aligned and at most 181 days', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const built = await buildKmsBotGrant({
      deviceKms: aws.kms('us-east-1'),
      deviceKeyArn: TEST_DEVICE_KEY_ARN,
      wallet: TEST_BOT_WALLET,
      issuedAt: NOW
    });
    expect(built.grant).toEqual({
      version: 2,
      wallet: TEST_BOT_WALLET,
      device_key: TEST_BOT_DEVICE_KEY,
      scopes: ['post', 'react'],
      mls_device_key: null,
      ciphersuite: null,
      ciphersuites: [],
      issued_at: NOW_SECONDS,
      expires_at: built.grant.expires_at,
      origin: '6529.io'
    });
    expect(built.grant.expires_at % 60).toBe(0);
    const lifetime = built.grant.expires_at - built.grant.issued_at;
    expect(lifetime).toBeLessThanOrEqual(GRANT_MAX_LIFETIME_SECONDS);
    expect(lifetime).toBeGreaterThan(179 * 24 * 60 * 60);
    expect(built.message).toMatchObject({
      scopes: 'post,react',
      mlsDeviceKey: '0x' + '0'.repeat(64),
      ciphersuites: [],
      origin: '6529.io'
    });
    const typed = built.typedData as {
      domain: { name: string; version: string };
      primaryType: string;
    };
    expect(typed.domain).toMatchObject({
      name: '6529 Device Grant',
      version: '2'
    });
    expect(typed.primaryType).toBe('DeviceGrant');
    expect(
      TypedDataEncoder.hash(
        APP_DEVICE_GRANT_DOMAIN_V2,
        APP_DEVICE_GRANT_TYPES_V2,
        built.message
      ).toLowerCase()
    ).toBe(built.grantId);
  });

  it('rebuilds byte for byte from the same issuedAt, so a later signature fits', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const first = await buildKmsBotGrant({
      deviceKms: aws.kms('us-east-1'),
      deviceKeyArn: TEST_DEVICE_KEY_ARN,
      wallet: TEST_BOT_WALLET,
      issuedAt: NOW
    });
    const signature = await holderSigns(JSON.stringify(first.typedData));
    const later = await buildKmsBotGrant({
      deviceKms: aws.kms('us-east-1'),
      deviceKeyArn: TEST_DEVICE_KEY_ARN,
      wallet: TEST_BOT_WALLET,
      issuedAt: new Date(NOW_SECONDS * 1000),
      nowSeconds: NOW_SECONDS + 3600
    });
    expect(later.grantId).toBe(first.grantId);
    expect(botSignerRecordOf(later, signature)).toEqual(
      botSignerRecordOf(first, signature)
    );
  });

  it.each<[string, Partial<AppDeviceGrant>, RegExp]>([
    ['a v1 grant', { version: 1 }, /v2/],
    ['another origin', { origin: '6529 Desktop' }, /origin/],
    [
      'more scopes',
      { scopes: ['post', 'edit', 'react'] },
      /exactly post,react/
    ],
    ['only post', { scopes: ['post'] }, /exactly post,react/],
    [
      'an encrypted-messages key',
      { mls_device_key: '0x' + '11'.repeat(32) },
      /encrypted messages/
    ],
    ['ciphersuites', { ciphersuites: [3] }, /encrypted messages/]
  ])('refuses %s for a bot', (_name, change, problem) => {
    const grant: AppDeviceGrant = {
      version: 2,
      wallet: TEST_BOT_WALLET,
      device_key: TEST_BOT_DEVICE_KEY,
      scopes: ['post', 'react'],
      mls_device_key: null,
      ciphersuite: null,
      ciphersuites: [],
      issued_at: NOW_SECONDS,
      expires_at: NOW_SECONDS + 60,
      origin: '6529.io',
      ...change
    };
    expect(findBotRelayGrantProblem(grant)).toMatch(problem);
  });

  it("refuses a signature that is not the wallet's own", async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const built = await buildKmsBotGrant({
      deviceKms: aws.kms('us-east-1'),
      deviceKeyArn: TEST_DEVICE_KEY_ARN,
      wallet: TEST_BOT_WALLET,
      issuedAt: NOW
    });
    const other = await holderSigns(
      JSON.stringify(built.typedData),
      Wallet.createRandom().privateKey
    );
    expect(() => botSignerRecordOf(built, other)).toThrow(
      /not 0x[0-9a-f]{40}'s own/
    );
    expect(() => botSignerRecordOf(built, '0x1234')).toThrow(/own/);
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

describe('waves:bot-device-grant with a KMS device key', () => {
  it('has the holder sign the printed typed data and writes a record the signer accepts', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const cli = kmsIo(aws, {
      readLine: async () => {
        const said = cli.messages.join('');
        return `${await holderSigns(said.slice(said.indexOf('{')))}\n`;
      }
    });

    await main([...KMS_ARGS, '--write-parameter', PARAMETER_ARN], cli.io);

    const record = JSON.parse(cli.output.join(''));
    expect(record.device_key_arn).toBe(TEST_DEVICE_KEY_ARN);
    expect(aws.parameters.get(PARAMETER)).toBe(JSON.stringify(record));
    expect(aws.callsOf('putParameter')[0].input).toMatchObject({
      Name: PARAMETER,
      Type: 'String',
      Overwrite: true
    });
    // No KMS signature: the wallet signs in its own app.
    expect(aws.callsOf('sign')).toHaveLength(0);

    const key = (await signerSource(aws, NOW.getTime() + 60_000).keys()).get(
      PROFILE
    )!;
    expect(key.grant).toMatchObject({
      wallet: TEST_BOT_WALLET,
      device_key: TEST_BOT_DEVICE_KEY,
      scopes: 'post,react',
      domain: '6529.io',
      wallet_signature: record.grant_signature
    });
    const said = cli.messages.join('');
    expect(said).toContain(`Grant ${key.grant.id}`);
    expect(said).toContain(`Issued at ${NOW_SECONDS} (--issued-at)`);
    expect(said).toContain(`Stored the signer record at ${PARAMETER}`);
  });

  it('writes the typed data to a file, then finishes the record from --issued-at and --signature', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const first = kmsIo(aws);
    await main([...KMS_ARGS, '--typed-data-out', 'grant.json'], first.io);
    expect(first.output).toEqual([]);
    expect(aws.callsOf('putParameter')).toHaveLength(0);
    const typedData = first.files.get('grant.json')!;
    expect(first.messages.join('')).toContain(
      `--issued-at ${NOW_SECONDS} --signature`
    );

    // The signature comes back an hour later.
    const signature = await holderSigns(typedData);
    const second = kmsIo(aws, { now: new Date(NOW.getTime() + 3_600_000) });
    await main(
      [
        ...KMS_ARGS,
        '--issued-at',
        String(NOW_SECONDS),
        '--signature',
        signature,
        '--write-parameter',
        PARAMETER_ARN
      ],
      second.io
    );
    const record = JSON.parse(second.output.join(''));
    expect(record.grant_signature).toBe(signature.toLowerCase());
    expect(aws.parameters.get(PARAMETER)).toBe(JSON.stringify(record));
    expect(
      (await signerSource(aws, NOW.getTime() + 3_600_000).keys()).has(PROFILE)
    ).toBe(true);
  });

  it('refuses a signature of other typed data (another --issued-at)', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const first = kmsIo(aws);
    await main([...KMS_ARGS, '--typed-data-out', 'grant.json'], first.io);
    const signature = await holderSigns(first.files.get('grant.json')!);
    const second = kmsIo(aws);
    await expect(
      main(
        [
          ...KMS_ARGS,
          '--issued-at',
          String(NOW_SECONDS - 120),
          '--signature',
          signature
        ],
        second.io
      )
    ).rejects.toThrow(/same --issued-at/);
    expect(second.output).toEqual([]);
  });

  it.each<[string, (aws: FakeBotAws) => void, string[], RegExp]>([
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
      'a device key of another key usage',
      (aws) => {
        aws.keys.set(TEST_DEVICE_KEY_ARN, {
          kind: 'ed25519',
          privateKey: generateKeyPairSync('ed25519').privateKey,
          keyUsage: 'ENCRYPT_DECRYPT'
        });
      },
      KMS_ARGS,
      /SIGN_VERIFY/
    ],
    [
      'no wallet',
      () => undefined,
      ['--profile-id', PROFILE, '--kms-device-key', TEST_DEVICE_KEY_ARN],
      /--wallet/
    ],
    [
      'other scopes',
      () => undefined,
      [...KMS_ARGS, '--scopes', 'post,edit,react'],
      /always post,react/
    ],
    [
      'another origin',
      () => undefined,
      [...KMS_ARGS, '--origin', '6529 Desktop'],
      /always post,react from 6529.io/
    ],
    [
      'a signature without --issued-at',
      () => undefined,
      [...KMS_ARGS, '--signature', '0x' + '11'.repeat(65)],
      /needs the --issued-at/
    ],
    [
      'an --issued-at in the future',
      () => undefined,
      [
        ...KMS_ARGS,
        '--issued-at',
        String(NOW_SECONDS + 3600),
        '--signature',
        '0x' + '11'.repeat(65)
      ],
      /--issued-at/
    ],
    [
      'an --issued-at whose grant has expired',
      () => undefined,
      [
        ...KMS_ARGS,
        '--issued-at',
        String(NOW_SECONDS - 200 * 24 * 60 * 60),
        '--signature',
        '0x' + '11'.repeat(65)
      ],
      /expired/
    ],
    [
      'a parameter of another bot',
      () => undefined,
      [...KMS_ARGS, '--write-parameter', `${TEST_SIGNER_PATH_ARN}/other-bot`],
      /must end with/
    ],
    [
      'a parameter in another account than the device key',
      () => undefined,
      [
        ...KMS_ARGS,
        '--write-parameter',
        PARAMETER_ARN.replace('111122223333', '444455556666')
      ],
      /--write-parameter is in account 444455556666 but --kms-device-key in 111122223333/
    ],
    [
      'a parameter that is no ARN',
      () => undefined,
      [...KMS_ARGS, '--write-parameter', PARAMETER],
      /SSM parameter ARN/
    ],
    [
      'an alias ARN for the device key',
      () => undefined,
      [
        '--profile-id',
        PROFILE,
        '--kms-device-key',
        'arn:aws:kms:us-east-1:111122223333:alias/bots/device',
        '--wallet',
        TEST_BOT_WALLET
      ],
      /KMS key ARN \(arn:aws:kms:<region>:<account>:key\/<id>, not an alias\)/
    ],
    [
      'KMS-only flags without a KMS device key',
      () => undefined,
      ['--profile-id', PROFILE, '--write-parameter', PARAMETER_ARN],
      /need --kms-device-key/
    ]
  ])('refuses %s, writing nothing', async (_name, setUp, args, error) => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    setUp(aws);
    const cli = kmsIo(aws);
    await expect(main(args, cli.io)).rejects.toThrow(error);
    expect(cli.output).toEqual([]);
    expect(aws.callsOf('putParameter')).toHaveLength(0);
  });

  it('writes nothing when the AWS credentials are of another account', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const first = kmsIo(aws);
    await main([...KMS_ARGS, '--typed-data-out', 'grant.json'], first.io);
    const signature = await holderSigns(first.files.get('grant.json')!);
    const cli = kmsIo(aws, { callerAccount: '444455556666' });
    await expect(
      main(
        [
          ...KMS_ARGS,
          '--issued-at',
          String(NOW_SECONDS),
          '--signature',
          signature,
          '--write-parameter',
          PARAMETER_ARN
        ],
        cli.io
      )
    ).rejects.toThrow(/credentials are of account 444455556666/);
    expect(aws.callsOf('putParameter')).toHaveLength(0);
    expect(cli.output).toEqual([]);
  });

  it('refuses a wallet private key in KMS mode', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW.getTime());
    const cli = kmsIo(aws, {
      env: { BOT_WALLET_PRIVATE_KEY: TEST_BOT_WALLET_KEY }
    });
    await expect(main(KMS_ARGS, cli.io)).rejects.toThrow(/not used with/);
    expect(aws.calls).toHaveLength(0);
  });
});

describe('writeNewFile', () => {
  it('writes a new file and never replaces one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-grant-'));
    try {
      const path = join(dir, 'grant.json');
      writeNewFile(path, 'first');
      expect(readFileSync(path, 'utf8')).toBe('first');
      expect(() => writeNewFile(path, 'second')).toThrow(
        'exists already; give --typed-data-out a new file'
      );
      expect(readFileSync(path, 'utf8')).toBe('first');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
