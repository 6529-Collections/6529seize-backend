import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import fc from 'fast-check';
import { Wallet } from 'ethers';
import { Logger } from '@/logging';
import {
  signingBot,
  TEST_BOT_DEVICE_KEY,
  TEST_BOT_DEVICE_SEED,
  TEST_NOW,
  testBotDeviceKeyEntry
} from '@/tests/fixtures/bot-device-signing.fixture';
import {
  FakeBotAws,
  TEST_BOTS_ACCOUNT,
  TEST_DEVICE_KEY_ARN,
  TEST_SESSION_SECRET,
  TEST_SIGNER_PATH,
  TEST_SIGNER_PATH_ARN,
  TEST_SIGNER_ROLE_ARN
} from '@/tests/fixtures/bot-kms.fixture';
import {
  BotDeviceKeyEntry,
  ed25519PrivateKeyFromSeed,
  ed25519PublicKeyOf,
  newEd25519Seed
} from './bot-device-grant';
import {
  BotSignerConfig,
  EnvBotDeviceKeySource,
  parseBotSignerConfig,
  parseBotSignerProfileIds,
  readBotSignerProfileIds,
  roleSessionNameOf
} from './bot-device-key-settings';
import {
  BotSignerRecord,
  KmsKeySource,
  KmsKeySourceLimits
} from './bot-device-kms-keys';
import { DeviceEventKind, verifyEd25519EventSignature } from './device-event';

// A test profile id: profile ids are UUIDs.
const BOT = '00000000-0000-4000-8000-0000000000b0';
const UUID_B = '00000000-0000-4000-8000-0000000000b1';
const UUID_C = '00000000-0000-4000-8000-0000000000b2';
const WAVE_ID = '4a1e0e2c-7a7d-4b38-9c0b-2f1d6d1c9a10';
const OTHER_DEVICE_KEY_ARN = `arn:aws:kms:us-east-1:${TEST_BOTS_ACCOUNT}:key/99999999-1111-4222-8333-944455556666`;

/** The bots that sign in these tests: the test bot and bot-0 to bot-199. */
const SIGNING_BOTS: ReadonlySet<string> = new Set([
  BOT,
  ...Array.from({ length: 200 }, (_, i) => `bot-${i}`)
]);

function config(): BotSignerConfig {
  const parsed = parseBotSignerConfig(
    TEST_SIGNER_ROLE_ARN,
    TEST_SIGNER_PATH_ARN,
    'helpBotReplyLoop',
    SIGNING_BOTS
  );
  if (typeof parsed === 'string') throw new Error(parsed);
  return parsed;
}

function recordOf(
  entry: BotDeviceKeyEntry,
  deviceKeyArn = TEST_DEVICE_KEY_ARN
): string {
  const record: BotSignerRecord = {
    device_key_arn: deviceKeyArn,
    grant_message: entry.grant_message,
    grant_signature: entry.grant_signature
  };
  return JSON.stringify(record);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('KMS bot device keys', () => {
  let logSpies: jest.SpyInstance[];
  let entry: BotDeviceKeyEntry;

  beforeAll(async () => {
    entry = await testBotDeviceKeyEntry();
  });

  beforeEach(() => {
    logSpies = (['info', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    );
  });

  afterEach(() => {
    const logged = logSpies
      .flatMap((spy) => spy.mock.calls.flat())
      .map((arg) => (typeof arg === 'string' ? arg : inspect(arg)))
      .join('\n');
    // No key material and no credentials ever reach a log line.
    expect(logged).not.toContain(TEST_BOT_DEVICE_SEED.slice(2));
    expect(logged).not.toContain(TEST_SESSION_SECRET);
    jest.restoreAllMocks();
  });

  const logged = (level: 1 | 2) => logSpies[level].mock.calls.flat().join('\n');
  const write = (id = 'new-drop') => jest.fn().mockResolvedValue({ id });

  function kmsBot(
    now: () => number = () => TEST_NOW,
    limits?: KmsKeySourceLimits
  ) {
    const aws = FakeBotAws.withTestKeys(now);
    aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
    const source = new KmsKeySource(config(), aws, now, limits);
    return { aws, source };
  }

  describe('settings', () => {
    it('reads the role, region, account and path from the two ARNs', () => {
      expect(config()).toEqual({
        roleArn: TEST_SIGNER_ROLE_ARN,
        roleSessionName: 'helpBotReplyLoop',
        partition: 'aws',
        region: 'us-east-1',
        account: TEST_BOTS_ACCOUNT,
        path: TEST_SIGNER_PATH,
        profileIds: SIGNING_BOTS
      });
      expect(
        Array.from(
          parseBotSignerProfileIds(` ${BOT}, ${UUID_B} ,,${UUID_C} `)
        ).sort((x, y) => x.localeCompare(y))
      ).toEqual([BOT, UUID_B, UUID_C]);
      const trailing = parseBotSignerConfig(
        TEST_SIGNER_ROLE_ARN,
        `${TEST_SIGNER_PATH_ARN}/`,
        undefined
      );
      expect(trailing).toMatchObject({
        path: TEST_SIGNER_PATH,
        roleSessionName: '6529-backend'
      });
    });

    it.each([
      [
        'a role that is no ARN',
        'bots-device-signer',
        TEST_SIGNER_PATH_ARN,
        /not an IAM role ARN/
      ],
      [
        'a path that is no ARN',
        TEST_SIGNER_ROLE_ARN,
        TEST_SIGNER_PATH,
        /not an SSM parameter ARN/
      ],
      [
        'two accounts',
        TEST_SIGNER_ROLE_ARN.replace(TEST_BOTS_ACCOUNT, '444455556666'),
        TEST_SIGNER_PATH_ARN,
        /not of the same account/
      ]
    ])('refuses %s', (_name, role, path, problem) => {
      expect(parseBotSignerConfig(role, path, 'fn')).toMatch(problem);
    });

    it('names the role session after the function, in the characters STS takes', () => {
      expect(roleSessionNameOf('seizeAPI')).toBe('seizeAPI');
      expect(roleSessionNameOf('my function/v2:prod')).toBe(
        'my-function-v2-prod'
      );
      expect(roleSessionNameOf('x'.repeat(80))).toHaveLength(64);
      expect(roleSessionNameOf(undefined)).toBe('6529-backend');
      expect(roleSessionNameOf(' ')).toBe('6529-backend');
    });
  });

  describe('signing', () => {
    it('signs a bot drop with KMS, over the real signed write path', async () => {
      const { aws, source } = kmsBot();
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      const created = write();

      await expect(
        signer.createDrop(
          BOT,
          { waveId: WAVE_ID, replyToDropId: null, body: { wave_id: WAVE_ID } },
          created,
          {}
        )
      ).resolves.toEqual({ id: 'new-drop' });

      expect(created).toHaveBeenCalledTimes(1);
      expect(store.events).toHaveLength(1);
      const [event] = store.events;
      expect(event).toMatchObject({
        drop_id: 'new-drop',
        profile_id: BOT,
        device_key: TEST_BOT_DEVICE_KEY
      });
      expect(
        verifyEd25519EventSignature({
          deviceKey: TEST_BOT_DEVICE_KEY,
          eventId: event.id,
          signature: event.signature
        })
      ).toBe(true);
      expect(store.authorSignatures.get('new-drop')).toBe(event.id);

      const [assumed] = aws.callsOf('assumeRole');
      expect(assumed.input).toEqual({
        RoleArn: TEST_SIGNER_ROLE_ARN,
        RoleSessionName: 'helpBotReplyLoop',
        DurationSeconds: 900
      });
      expect(aws.callsOf('getParametersByPath')[0].input).toMatchObject({
        Path: TEST_SIGNER_PATH,
        Recursive: false,
        WithDecryption: false
      });
      const [signed] = aws.callsOf('sign');
      expect(signed.input).toMatchObject({
        KeyId: TEST_DEVICE_KEY_ARN,
        MessageType: 'RAW',
        SigningAlgorithm: 'ED25519_SHA_512'
      });
      expect(
        Buffer.from(signed.input.Message as Uint8Array).toString('hex')
      ).toBe(event.id.slice(2));
      // Every bots-account call uses the assumed role's credentials.
      for (const call of aws.calls.filter((it) => it.service !== 'sts')) {
        expect(call.credentials?.secretAccessKey).toBe(TEST_SESSION_SECRET);
        expect(call.region).toBe('us-east-1');
      }
      // The role's credentials are no field anyone can print.
      for (const shown of [
        inspect(source, { depth: 10, showHidden: true }),
        JSON.stringify(source),
        inspect(signer, { depth: 10 })
      ]) {
        expect(shown).not.toContain(TEST_SESSION_SECRET);
      }
    });

    it('reads each public key once per process', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      await source.keys();
      now += 11 * 60_000;
      await source.keys();
      await flush();
      expect(aws.callsOf('getParametersByPath')).toHaveLength(2);
      expect(aws.callsOf('getPublicKey')).toHaveLength(1);
    });

    it('writes unsigned, with a warning, when KMS fails to sign', async () => {
      const { aws, source } = kmsBot();
      aws.failing.add('sign');
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      const created = write();

      await expect(
        signer.createDrop(
          BOT,
          { waveId: WAVE_ID, replyToDropId: null, body: {} },
          created,
          {}
        )
      ).resolves.toEqual({ id: 'new-drop' });

      expect(created).toHaveBeenCalledTimes(1);
      expect(store.events).toHaveLength(0);
      expect(logged(1)).toContain('[BOT DROP WRITTEN UNSIGNED]');
      expect(logged(1)).toContain('sign is unavailable');
      await expect(
        signer.envelopeFor(BOT, {
          kind: DeviceEventKind.POST,
          waveId: WAVE_ID,
          refs: [],
          body: {}
        })
      ).resolves.toBeUndefined();
    });

    it('refuses a KMS signature that does not verify with the device key', async () => {
      const { aws, source } = kmsBot();
      const keys = await source.keys();
      // The key behind the ARN changes after its public key was checked.
      aws.keys.set(TEST_DEVICE_KEY_ARN, {
        kind: 'ed25519',
        privateKey: generateKeyPairSync('ed25519').privateKey
      });
      await expect(keys.get(BOT)!.sign(`0x${'ab'.repeat(32)}`)).rejects.toThrow(
        'does not verify'
      );
    });

    it('writes unsigned when the role cannot be assumed, and keeps trying', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      aws.failing.add('assumeRole');
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      const created = write();
      await signer.createDrop(
        BOT,
        { waveId: WAVE_ID, replyToDropId: null, body: {} },
        created,
        {}
      );
      expect(created).toHaveBeenCalledTimes(1);
      expect(store.events).toHaveLength(0);
      expect(logged(1)).toContain('[BOT SIGNER RECORDS NOT READ]');
      expect(logged(1)).toContain('[BOT DROPS UNSIGNED]');

      aws.failing.delete('assumeRole');
      now += 61_000;
      await source.keys();
      await flush();
      expect((await source.keys()).get(BOT)).toBeDefined();
    });

    it('assumes the role again before its credentials expire', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      // Renewed 5 minutes before expiry.
      aws.sessionMs = 7 * 60_000;
      const key = (await source.keys()).get(BOT)!;
      await key.sign(`0x${'01'.repeat(32)}`);
      expect(aws.callsOf('assumeRole')).toHaveLength(1);
      now += 3 * 60_000;
      await key.sign(`0x${'02'.repeat(32)}`);
      expect(aws.callsOf('assumeRole')).toHaveLength(2);
    });
  });

  describe('records left out', () => {
    async function leftOut(
      setUp: (aws: FakeBotAws) => void | Promise<void>
    ): Promise<string> {
      const before = logSpies[2].mock.calls.length;
      const { aws, source } = kmsBot();
      await setUp(aws);
      const keys = await source.keys();
      expect(keys.size).toBe(0);
      expect(aws.callsOf('sign')).toHaveLength(0);
      // Only what this read logged.
      return logSpies[2].mock.calls.slice(before).flat().join('\n');
    }

    it('leaves out a KMS key that is not the grant device key', async () => {
      const problems = await leftOut((aws) => {
        aws.keys.set(OTHER_DEVICE_KEY_ARN, {
          kind: 'ed25519',
          privateKey: generateKeyPairSync('ed25519').privateKey
        });
        aws.parameters.set(
          `${TEST_SIGNER_PATH}/${BOT}`,
          recordOf(entry, OTHER_DEVICE_KEY_ARN)
        );
      });
      expect(problems).toContain(
        `[BOT DEVICE KEY LEFT OUT] [PROFILE ${BOT}] device_key_arn is not the grant's device key`
      );
    });

    it('leaves out a key of another key spec or usage', async () => {
      const problems = await leftOut((aws) => {
        aws.keys.set(TEST_DEVICE_KEY_ARN, {
          kind: 'ed25519',
          privateKey: generateKeyPairSync('ed25519').privateKey,
          keySpec: 'ECC_NIST_P256'
        });
      });
      expect(problems).toContain(
        `[PROFILE ${BOT}] the device key is not an ECC_NIST_EDWARDS25519 SIGN_VERIFY key`
      );
      // A key of the wrong kind is refused, not retried as a failed read.
      expect(problems).not.toContain('could not be read');
      const usage = await leftOut((aws) => {
        aws.keys.set(TEST_DEVICE_KEY_ARN, {
          kind: 'ed25519',
          privateKey: generateKeyPairSync('ed25519').privateKey,
          keyUsage: 'ENCRYPT_DECRYPT'
        });
      });
      expect(usage).toContain(
        `[PROFILE ${BOT}] the device key is not an ECC_NIST_EDWARDS25519 SIGN_VERIFY key`
      );
    });

    it('leaves out a grant another wallet signed', async () => {
      const other = await testBotDeviceKeyEntry({
        walletKey: Wallet.createRandom().privateKey
      });
      const problems = await leftOut((aws) => {
        aws.parameters.set(
          `${TEST_SIGNER_PATH}/${BOT}`,
          recordOf({ ...entry, grant_signature: other.grant_signature })
        );
      });
      expect(problems).toContain(
        "grant_signature is not the grant wallet's own signature"
      );
    });

    it('remembers a bounded number of refused records', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      for (let round = 0; round < 6; round++) {
        aws.parameters.clear();
        for (let i = 0; i < 100; i++) {
          aws.parameters.set(`${TEST_SIGNER_PATH}/bot-${i}`, `{${round}`);
        }
        now += 11 * 60_000;
        await source.keys();
        await flush();
      }
      const logged = (source as unknown as { logged: Set<string> }).logged;
      expect(logged.size).toBeLessThanOrEqual(500);
      expect(logSpies[2].mock.calls.length).toBe(600);
    });

    it('leaves out a grant the relays would refuse for a bot', async () => {
      const desktop = await testBotDeviceKeyEntry({ origin: '6529 Desktop' });
      const problems = await leftOut((aws) => {
        aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(desktop));
      });
      expect(problems).toContain("the grant's origin is not 6529.io");
    });

    it.each([
      ['not JSON', '{', /needs device_key_arn/],
      [
        'a seed entry',
        JSON.stringify({ device_seed: '0x00' }),
        /needs device_key_arn/
      ],
      [
        'a key of another account',
        'other-account',
        /not a KMS key ARN \(key\/, not alias\/\) of the signer role's account/
      ],
      [
        'an alias ARN',
        'alias',
        /not a KMS key ARN \(key\/, not alias\/\) of the signer role's account/
      ]
    ])('leaves out a record that is %s', async (_name, value, problem) => {
      const arns: Record<string, string> = {
        'other-account': TEST_DEVICE_KEY_ARN.replace(
          TEST_BOTS_ACCOUNT,
          '444455556666'
        ),
        alias: `arn:aws:kms:us-east-1:${TEST_BOTS_ACCOUNT}:alias/bots/device`
      };
      const problems = await leftOut((aws) => {
        aws.parameters.set(
          `${TEST_SIGNER_PATH}/${BOT}`,
          arns[value] ? recordOf(entry, arns[value]) : value
        );
      });
      expect(problems).toMatch(problem);
    });

    it('logs a refused record once, and tries a key KMS could not read again soon', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      aws.failing.add('getPublicKey');
      expect((await source.keys()).size).toBe(0);
      // Once: a blip is no alarm.
      expect(logged(1)).toContain(
        `[BOT DEVICE KEY NOT CHECKED] [PROFILE ${BOT}] the device key's public key could not be read`
      );
      expect(logged(2)).not.toContain('BOT DEVICE KEY LEFT OUT');
      aws.failing.delete('getPublicKey');
      now += 61_000;
      await source.keys();
      await flush();
      expect((await source.keys()).get(BOT)).toBeDefined();
      expect(logged(2)).not.toContain('BOT DEVICE KEY LEFT OUT');
    });

    it('leaves out (the alarm) a key whose public key fails twice in a row', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      aws.failing.add('getPublicKey');
      await source.keys();
      now += 61_000;
      await source.keys();
      await flush();
      expect(
        logged(2).match(
          /\[BOT DEVICE KEY LEFT OUT\] \[PROFILE [^\]]+\] the device key's public key could not be read/g
        )
      ).toHaveLength(1);
      expect(logged(1).match(/BOT DEVICE KEY NOT CHECKED/g)).toHaveLength(1);
    });
  });

  describe('refresh', () => {
    it('picks up a renewed grant after 10 minutes, and keeps the last good keys when a read fails', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      const first = (await source.keys()).get(BOT)!;

      const renewed = await testBotDeviceKeyEntry({
        issuedAt: new Date(TEST_NOW + 60_000)
      });
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(renewed));
      now += 5 * 60_000;
      expect((await source.keys()).get(BOT)!.grant.id).toBe(first.grant.id);

      now += 6 * 60_000;
      // The keys at hand while the read runs.
      expect((await source.keys()).get(BOT)!.grant.id).toBe(first.grant.id);
      await flush();
      const second = (await source.keys()).get(BOT)!;
      expect(second.grant.id).not.toBe(first.grant.id);

      aws.failing.add('getParametersByPath');
      now += 11 * 60_000;
      await source.keys();
      await flush();
      expect((await source.keys()).get(BOT)!.grant.id).toBe(second.grant.id);
      // No write waited on this background read: no alarm line.
      expect(logged(1)).not.toContain('[BOT SIGNER RECORDS NOT READ]');
      expect(logSpies[0].mock.calls.flat().join('\n')).toContain(
        `Bot signer records not refreshed: ${TEST_SIGNER_PATH}: ServiceUnavailableException: getParametersByPath is unavailable; kept the 1 keys read before`
      );
    });

    it('reads every page of records', async () => {
      const { aws, source } = kmsBot();
      for (let i = 0; i < 12; i++) {
        aws.parameters.set(`${TEST_SIGNER_PATH}/bot-${i}`, recordOf(entry));
      }
      const keys = await source.keys();
      expect(keys.size).toBe(13);
      expect(aws.callsOf('getParametersByPath')).toHaveLength(2);
    });
  });

  describe('which source the settings choose', () => {
    async function seedSetting() {
      return JSON.stringify({ [BOT]: entry });
    }

    it('uses the seeds when the signer settings are absent', async () => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      const source = new EnvBotDeviceKeySource(
        { WAVES_BOT_DEVICE_KEYS: await seedSetting() },
        () => aws,
        () => TEST_NOW
      );
      expect((await source.keys()).get(BOT)).toBeDefined();
      expect(source.label).toBe('WAVES_BOT_DEVICE_KEYS');
      expect(aws.calls).toHaveLength(0);
    });

    it.each([
      ['only the role', { WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN }],
      [
        'only the path',
        { WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN }
      ],
      [
        'a path that is no ARN',
        {
          WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
          WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH
        }
      ]
    ])('logs an error once and uses the seeds with %s', async (_name, env) => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      const source = new EnvBotDeviceKeySource(
        { ...env, WAVES_BOT_DEVICE_KEYS: await seedSetting() },
        () => aws,
        () => TEST_NOW
      );
      for (let i = 0; i < 2; i++) {
        expect((await source.keys()).get(BOT)).toBeDefined();
      }
      expect(aws.calls).toHaveLength(0);
      expect(logged(2).match(/BOT SIGNER SETTINGS UNUSABLE/g)).toHaveLength(1);
    });

    it('signs with KMS when both are set, and says once that the seeds are ignored', async () => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
      const source = new EnvBotDeviceKeySource(
        {
          WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
          WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
          WAVES_BOT_SIGNER_PROFILE_IDS: BOT,
          WAVES_BOT_DEVICE_KEYS: await seedSetting(),
          AWS_LAMBDA_FUNCTION_NAME: 'seizeAPI'
        },
        () => aws,
        () => TEST_NOW
      );
      for (let i = 0; i < 2; i++) {
        await source.keys();
      }
      const key = (await source.keys()).get(BOT)!;
      expect(source.label).toBe('the bot signer records');
      await key.sign(`0x${'cd'.repeat(32)}`);
      expect(aws.callsOf('sign')).toHaveLength(1);
      expect(aws.callsOf('assumeRole')[0].input.RoleSessionName).toBe(
        'seizeAPI'
      );
      expect(logged(1).match(/BOT DEVICE KEYS IGNORED/g)).toHaveLength(1);
    });

    it('never shows the seed setting or credentials when printed', async () => {
      const source = new EnvBotDeviceKeySource(
        { WAVES_BOT_DEVICE_KEYS: await seedSetting() },
        () => FakeBotAws.withTestKeys(),
        () => TEST_NOW
      );
      await source.keys();
      for (const shown of [
        inspect(source, { depth: 10, showHidden: true }),
        JSON.stringify(source)
      ]) {
        expect(shown).not.toContain(TEST_BOT_DEVICE_SEED.slice(2));
      }
    });
    function kmsEnv(ids: string | undefined) {
      return {
        WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
        WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
        ...(ids === undefined ? {} : { WAVES_BOT_SIGNER_PROFILE_IDS: ids })
      };
    }

    it('makes no AWS call for a profile not in WAVES_BOT_SIGNER_PROFILE_IDS', async () => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: new EnvBotDeviceKeySource(
          kmsEnv(` ${BOT} , ${UUID_B}`),
          () => aws,
          () => TEST_NOW
        )
      });
      const created = write();
      await signer.createDrop(
        'ci-bot',
        { waveId: WAVE_ID, replyToDropId: null, body: {} },
        created,
        {}
      );
      expect(created).toHaveBeenCalledTimes(1);
      expect(store.events).toHaveLength(0);
      expect(aws.calls).toHaveLength(0);
      expect(logged(1)).toContain(
        '[BOT SIGNER OFF] [PROFILE ci-bot] not one of the bots that sign'
      );

      await signer.createDrop(
        BOT,
        { waveId: WAVE_ID, replyToDropId: null, body: {} },
        write('signed'),
        {}
      );
      expect(store.events.map((it) => it.drop_id)).toEqual(['signed']);
      expect(aws.callsOf('sign')).toHaveLength(1);
    });

    it('signs for nobody, logged once, when WAVES_BOT_SIGNER_PROFILE_IDS lists no profile', async () => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      const source = new EnvBotDeviceKeySource(
        kmsEnv(' , '),
        () => aws,
        () => TEST_NOW
      );
      for (let i = 0; i < 2; i++) {
        expect(source.mayHaveKey(BOT)).toBe(false);
        expect(source.mayHaveKeys()).toBe(false);
        expect((await source.keys()).size).toBe(0);
      }
      expect(aws.calls).toHaveLength(0);
      expect(
        logged(2).match(/WAVES_BOT_SIGNER_PROFILE_IDS lists no bot profile/g)
      ).toHaveLength(1);
    });

    it('never statically imports the KMS source or the AWS SDK into the signer', () => {
      const staticImport =
        /^import (?!type )[^;]*from '(\.\/bot-device-kms-keys|@\/api\/device-signing\/bot-device-kms-keys|@\/kms\/|@aws-sdk\/)/m;
      for (const file of [
        'bot-device-signer.ts',
        'bot-device-keys.ts',
        'bot-device-key-settings.ts'
      ]) {
        const source = readFileSync(join(__dirname, file), 'utf8');
        expect(staticImport.test(source)).toBe(false);
      }
    });
  });

  describe('time limits', () => {
    const LIMITS = { loadMs: 20, signMs: 20 };

    it('waits at most the load limit for the first read, and takes a late read when it lands', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now, LIMITS);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const real = aws.ssm.bind(aws);
      aws.ssm = (region, credentials) => {
        const ssm = real(region, credentials);
        return {
          ...ssm,
          getParametersByPath: async (input) => {
            await gate;
            return ssm.getParametersByPath(input);
          }
        };
      };
      expect((await source.keys()).size).toBe(0);
      expect(logged(1)).toContain(
        'reading the signer records took longer than 20 ms'
      );
      // Remembered: no new read on the next writes.
      now += 1_000;
      expect((await source.keys()).size).toBe(0);
      release();
      await flush();
      expect((await source.keys()).get(BOT)).toBeDefined();
      expect(aws.callsOf('getParametersByPath')).toHaveLength(1);
    });

    it('never lets a late old read replace a newer one', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now, LIMITS);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const real = aws.ssm.bind(aws);
      let calls = 0;
      aws.ssm = (region, credentials) => {
        const ssm = real(region, credentials);
        return {
          ...ssm,
          getParametersByPath: async (input) => {
            const answer = await ssm.getParametersByPath(input);
            if (++calls === 1) {
              await gate;
            }
            return answer;
          }
        };
      };
      expect((await source.keys()).size).toBe(0);
      const renewed = await testBotDeviceKeyEntry({
        issuedAt: new Date(TEST_NOW + 60_000)
      });
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(renewed));
      now += 61_000;
      await source.keys();
      await flush();
      const newer = (await source.keys()).get(BOT)!.grant.id;
      release();
      await flush();
      // The renewed grant, still, after the old read landed.
      const kept = (await source.keys()).get(BOT)!;
      expect(kept.grant.id).toBe(newer);
      expect(JSON.parse(kept.grant.message)).toMatchObject({
        issuedAt: Math.floor((TEST_NOW + 60_000) / 1000)
      });
    });

    it('pauses signing for a minute after KMS fails, is slow or returns a bad signature', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now, LIMITS);
      const key = (await source.keys()).get(BOT)!;
      const real = aws.kms.bind(aws);
      aws.kms = (region, credentials) => ({
        ...real(region, credentials),
        sign: () => new Promise(() => undefined)
      });
      await expect(key.sign(`0x${'01'.repeat(32)}`)).rejects.toThrow(
        'KMS signing took longer than 20 ms'
      );
      await expect(key.sign(`0x${'02'.repeat(32)}`)).rejects.toThrow(
        'KMS signing with this key is paused after a failure'
      );
      aws.kms = real;
      now += 61_000;
      await expect(key.sign(`0x${'03'.repeat(32)}`)).resolves.toMatch(
        /^0x[0-9a-f]{128}$/
      );
      // A signature that does not verify pauses signing too.
      aws.kms = (region, credentials) => ({
        ...real(region, credentials),
        sign: async () => ({ $metadata: {}, Signature: new Uint8Array(64) })
      });
      await expect(key.sign(`0x${'04'.repeat(32)}`)).rejects.toThrow(
        'does not verify'
      );
      aws.kms = real;
      await expect(key.sign(`0x${'05'.repeat(32)}`)).rejects.toThrow(
        'KMS signing with this key is paused after a failure'
      );
    });

    it('reads at most 10 pages of records', async () => {
      const { aws, source } = kmsBot();
      for (let i = 0; i <= 100; i++) {
        aws.parameters.set(`${TEST_SIGNER_PATH}/bot-${i}`, recordOf(entry));
      }
      expect((await source.keys()).size).toBe(0);
      expect(logged(1)).toContain(
        'more than 10 pages of parameters under the path'
      );
      expect(aws.callsOf('getParametersByPath')).toHaveLength(10);
    });

    it('reads no record of a profile that does not sign', async () => {
      const { aws, source } = kmsBot();
      aws.parameters.set(`${TEST_SIGNER_PATH}/someone-else`, '{');
      const keys = await source.keys();
      expect(Array.from(keys.keys())).toEqual([BOT]);
      expect(logged(2)).not.toContain('someone-else');
    });
  });
  describe('alarm log lines', () => {
    it('pauses only the key that failed: another bot keeps signing', async () => {
      const { aws, source } = kmsBot();
      const seed = newEd25519Seed();
      const otherKey = ed25519PublicKeyOf(ed25519PrivateKeyFromSeed(seed));
      aws.keys.set(OTHER_DEVICE_KEY_ARN, {
        kind: 'ed25519',
        privateKey: ed25519PrivateKeyFromSeed(seed)
      });
      aws.parameters.set(
        `${TEST_SIGNER_PATH}/bot-1`,
        recordOf(
          await testBotDeviceKeyEntry({
            deviceKey: otherKey,
            deviceSeed: seed
          }),
          OTHER_DEVICE_KEY_ARN
        )
      );
      const keys = await source.keys();
      const real = aws.kms.bind(aws);
      aws.kms = (region, credentials) => {
        const kms = real(region, credentials);
        return {
          ...kms,
          sign: (input) =>
            input.KeyId === TEST_DEVICE_KEY_ARN
              ? Promise.reject(new Error('AccessDeniedException'))
              : kms.sign(input)
        };
      };
      await expect(keys.get(BOT)!.sign(`0x${'01'.repeat(32)}`)).rejects.toThrow(
        'AccessDeniedException'
      );
      await expect(keys.get(BOT)!.sign(`0x${'02'.repeat(32)}`)).rejects.toThrow(
        'KMS signing with this key is paused'
      );
      await expect(
        keys.get('bot-1')!.sign(`0x${'03'.repeat(32)}`)
      ).resolves.toMatch(/^0x[0-9a-f]{128}$/);
    });

    it('logs [BOT DROPS UNSIGNED] on every unsigned write of a listed bot, with the reason', async () => {
      const { aws, source } = kmsBot();
      aws.failing.add('sign');
      const { signer } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      for (let i = 0; i < 2; i++) {
        await signer.createDrop(
          BOT,
          { waveId: WAVE_ID, replyToDropId: null, body: { i } },
          write(`d${i}`),
          {}
        );
      }
      const lines = logSpies[1].mock.calls
        .flat()
        .filter((line: string) => line.startsWith('[BOT DROPS UNSIGNED]'));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        new RegExp(
          `^\\[BOT DROPS UNSIGNED\\] \\[PROFILE ${BOT}\\] \\[GRANT 0x[0-9a-f]{64}\\] \\[sign is unavailable\\]$`
        )
      );
      expect(lines[1]).toContain('KMS signing with this key is paused');
      // The detailed line of a failed signature is still there.
      expect(
        logSpies[1].mock.calls
          .flat()
          .filter((line: string) =>
            line.startsWith('[BOT DROP WRITTEN UNSIGNED]')
          )
      ).toHaveLength(2);
    });

    it('logs [BOT DROPS UNSIGNED] for a listed bot without a record, and [BOT SIGNER OFF] once for others', async () => {
      const { aws, source } = kmsBot();
      aws.parameters.clear();
      aws.parameters.set(`${TEST_SIGNER_PATH}/bot-7`, recordOf(entry));
      const { signer } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      for (const profile of [BOT, BOT, 'ci-bot', 'ci-bot']) {
        await signer.createDrop(
          profile,
          { waveId: WAVE_ID, replyToDropId: null, body: {} },
          write(),
          {}
        );
      }
      const warnings = logSpies[1].mock.calls.flat();
      expect(
        warnings.filter((line: string) =>
          line.startsWith(
            `[BOT DROPS UNSIGNED] [PROFILE ${BOT}] no device key in the bot signer records`
          )
        )
      ).toHaveLength(2);
      expect(
        warnings.filter((line: string) =>
          line.startsWith('[BOT SIGNER OFF] [PROFILE ci-bot]')
        )
      ).toHaveLength(1);
      expect(
        warnings.filter((line: string) =>
          line.startsWith('[BOT DROPS UNSIGNED] [PROFILE ci-bot]')
        )
      ).toHaveLength(0);
    });

    it('logs [BOT DEVICE GRANT EXPIRING] once per grant and UTC day', async () => {
      let now = TEST_NOW;
      const aws = FakeBotAws.withTestKeys(() => now);
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
      const source = new KmsKeySource(config(), aws, () => now);
      const { signer } = await signingBot({
        profileId: BOT,
        keySource: source,
        now: () => now
      });
      const { expiresAt } = JSON.parse(entry.grant_message);
      // 20 days before expiry, at 10:00 UTC.
      const day = Math.floor((expiresAt * 1000 - 20 * 86_400_000) / 86_400_000);
      for (const at of [10, 11, 34]) {
        now = day * 86_400_000 + at * 3_600_000;
        await signer.createDrop(
          BOT,
          { waveId: WAVE_ID, replyToDropId: null, body: { at } },
          write(`e${at}`),
          {}
        );
      }
      const lines = logSpies[1].mock.calls
        .flat()
        .filter((line: string) =>
          line.startsWith('[BOT DEVICE GRANT EXPIRING]')
        );
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        new RegExp(
          `^\\[BOT DEVICE GRANT EXPIRING\\] \\[PROFILE ${BOT}\\] \\[GRANT 0x[0-9a-f]{64}\\] the device grant expires on \\d{1,2} \\w{3} \\d{4}; `
        )
      );
    });

    it('logs [BOT SIGNER SETTINGS UNUSABLE] once for profile ids that are no ids, and keeps the good ones', async () => {
      const source = new EnvBotDeviceKeySource(
        {
          WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
          WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
          WAVES_BOT_SIGNER_PROFILE_IDS: `${BOT}, not an id!, x/y`
        },
        () => FakeBotAws.withTestKeys(),
        () => TEST_NOW
      );
      for (let i = 0; i < 2; i++) {
        expect(source.listed(BOT)).toBe(true);
        expect(source.listed('x/y')).toBe(false);
      }
      expect(
        logged(2).match(
          /\[BOT SIGNER SETTINGS UNUSABLE\] WAVES_BOT_SIGNER_PROFILE_IDS holds 2 entries that are no profile id, a UUID \(left out\)/g
        )
      ).toHaveLength(1);
    });

    it('waits a minute before loading the KMS source again after it failed to load', async () => {
      let now = TEST_NOW;
      let loads = 0;
      const source = new EnvBotDeviceKeySource(
        {
          WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
          WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
          WAVES_BOT_SIGNER_PROFILE_IDS: BOT
        },
        () => {
          loads++;
          throw new Error('the KMS module did not load');
        },
        () => now
      );
      for (let i = 0; i < 3; i++) {
        expect((await source.keys()).size).toBe(0);
      }
      expect(loads).toBe(1);
      expect(
        logged(1).match(
          /\[BOT SIGNER RECORDS NOT READ\] the KMS source did not load/g
        )
      ).toHaveLength(1);
      now += 61_000;
      await source.keys();
      expect(loads).toBe(2);
    });

    it('copies its settings out of a given environment, never keeping it', async () => {
      const env: Record<string, string | undefined> = {
        WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
        WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
        WAVES_BOT_SIGNER_PROFILE_IDS: BOT,
        UNRELATED_SECRET: 'not-for-the-signer'
      };
      const source = new EnvBotDeviceKeySource(
        env,
        () => FakeBotAws.withTestKeys(),
        () => TEST_NOW
      );
      env.WAVES_BOT_SIGNER_PROFILE_IDS = 'someone-else';
      // A copy: changing the environment afterwards changes nothing.
      expect(source.listed(BOT)).toBe(true);
      expect(source.listed('someone-else')).toBe(false);
    });

    it('shares one cold load between concurrent writes: one AssumeRole, one SSM read', async () => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: new EnvBotDeviceKeySource(
          {
            WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
            WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
            WAVES_BOT_SIGNER_PROFILE_IDS: BOT
          },
          () => aws,
          () => TEST_NOW
        )
      });
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          signer.createDrop(
            BOT,
            { waveId: WAVE_ID, replyToDropId: null, body: { i } },
            write(`c${i}`),
            {}
          )
        )
      );
      expect(aws.callsOf('assumeRole')).toHaveLength(1);
      expect(aws.callsOf('getParametersByPath')).toHaveLength(1);
      expect(aws.callsOf('getPublicKey')).toHaveLength(1);
      expect(aws.callsOf('sign').length).toBeGreaterThanOrEqual(5);
      expect(store.events).toHaveLength(5);
    });
  });
  describe('alarm contract', () => {
    it('keeps warning [BOT SIGNER RECORDS NOT READ] through a lasting outage with no keys, at most once a minute', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      aws.failing.add('assumeRole');
      const notRead = () =>
        logged(1).match(/\[BOT SIGNER RECORDS NOT READ\]/g)?.length ?? 0;
      await source.keys();
      expect(notRead()).toBe(1);
      // Within the minute: no new read, no new line.
      now += 30_000;
      await source.keys();
      await flush();
      expect(notRead()).toBe(1);
      for (let minute = 1; minute <= 3; minute++) {
        now += 61_000;
        await source.keys();
        await flush();
        expect(notRead()).toBe(1 + minute);
      }
      expect(aws.callsOf('assumeRole')).toHaveLength(4);
    });

    it('notes once a listed bot without a record and a record of an unlisted profile', async () => {
      let now = TEST_NOW;
      const aws = FakeBotAws.withTestKeys(() => now);
      aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
      aws.parameters.set(`${TEST_SIGNER_PATH}/${UUID_C}`, recordOf(entry));
      const parsed = parseBotSignerConfig(
        TEST_SIGNER_ROLE_ARN,
        TEST_SIGNER_PATH_ARN,
        'fn',
        new Set([BOT, UUID_B])
      );
      if (typeof parsed === 'string') throw new Error(parsed);
      const source = new KmsKeySource(parsed, aws, () => now);
      for (let i = 0; i < 2; i++) {
        now += 11 * 60_000;
        await source.keys();
        await flush();
      }
      const warnings = logSpies[1].mock.calls.flat();
      expect(
        warnings.filter(
          (line: string) =>
            line ===
            `[BOT SIGNER RECORD MISMATCH] [PROFILE ${UUID_B}] listed in WAVES_BOT_SIGNER_PROFILE_IDS, but no record under ${TEST_SIGNER_PATH}`
        )
      ).toHaveLength(1);
      expect(
        warnings.filter(
          (line: string) =>
            line ===
            `[BOT SIGNER RECORD MISMATCH] [PROFILE ${UUID_C}] has a record under ${TEST_SIGNER_PATH}, but is not listed in WAVES_BOT_SIGNER_PROFILE_IDS`
        )
      ).toHaveLength(1);
      // Not an alarm tag, and the unlisted record's key is never read.
      expect(logged(2)).toBe('');
      expect(aws.callsOf('getPublicKey')).toHaveLength(1);
    });

    describe('a listed bot writing unsigned logs [BOT DROPS UNSIGNED] with the reason, on every write', () => {
      const cases: [
        string,
        (aws: FakeBotAws, clock: { now: number }) => void | Promise<void>,
        unknown,
        RegExp
      ][] = [
        [
          'a KMS error',
          (aws) => {
            aws.failing.add('sign');
          },
          { a: 1 },
          // The first write gets KMS's error, the next the key's pause.
          /\[GRANT 0x[0-9a-f]{64}\] \[(sign is unavailable|KMS signing with this key is paused after a failure until .+)\]$/
        ],
        [
          'a paused key',
          async (aws) => {
            const real = aws.kms.bind(aws);
            let failed = false;
            aws.kms = (region, credentials) => ({
              ...real(region, credentials),
              sign: async (input) => {
                if (!failed) {
                  failed = true;
                  throw new Error('ThrottlingException');
                }
                return real(region, credentials).sign(input);
              }
            });
          },
          { a: 1 },
          /\[(ThrottlingException|KMS signing with this key is paused after a failure until .+)\]$/
        ],
        [
          'the expiry margin',
          (_aws, clock) => {
            clock.now =
              JSON.parse(entry.grant_message).expiresAt * 1000 - 5 * 60_000;
          },
          { a: 1 },
          /the device grant expired \(or expires within 10 minutes\) on /
        ],
        [
          'a missing record',
          (aws) => {
            // Another listed bot has a record; this one has none.
            const own = aws.parameters.get(`${TEST_SIGNER_PATH}/${BOT}`)!;
            aws.parameters.clear();
            aws.parameters.set(`${TEST_SIGNER_PATH}/bot-0`, own);
          },
          { a: 1 },
          /no device key in the bot signer records/
        ],
        [
          'a body the relays refuse',
          () => undefined,
          { parts: [{ content: 'notes 😀'.slice(0, 7) }] },
          /\[GRANT 0x[0-9a-f]{64}\] the body holds half an emoji/
        ]
      ];
      it.each(cases)('%s', async (_name, setUp, body, reason) => {
        const clock = { now: TEST_NOW };
        const aws = FakeBotAws.withTestKeys(() => clock.now);
        aws.parameters.set(`${TEST_SIGNER_PATH}/${BOT}`, recordOf(entry));
        await setUp(aws, clock);
        const source = new KmsKeySource(config(), aws, () => clock.now);
        const { signer, store } = await signingBot({
          profileId: BOT,
          keySource: source,
          now: () => clock.now
        });
        for (let i = 0; i < 2; i++) {
          await signer.createDrop(
            BOT,
            { waveId: WAVE_ID, replyToDropId: null, body },
            write(`u${i}`),
            {}
          );
        }
        expect(store.events).toHaveLength(0);
        const lines = logSpies[1].mock.calls
          .flat()
          .filter((line: string) => line.startsWith('[BOT DROPS UNSIGNED]'));
        expect(lines).toHaveLength(2);
        for (const line of lines) {
          expect(
            line.startsWith(`[BOT DROPS UNSIGNED] [PROFILE ${BOT}] `)
          ).toBe(true);
          expect(line).toMatch(reason);
        }
        expect(logged(1)).not.toContain('[BOT SIGNER OFF]');
      });
    });

    it('splits profile ids into UUIDs and entries left out (property)', () => {
      const uuid = fc.uuid();
      const junk = fc
        .string({ minLength: 1, maxLength: 20 })
        .filter((it) => !it.includes(',') && it.trim().length > 0);
      fc.assert(
        fc.property(
          fc.array(fc.oneof(uuid, junk), { maxLength: 12 }),
          (entries) => {
            const raw = entries.map((it) => ` ${it} `).join(',');
            const { ids, malformed } = readBotSignerProfileIds(raw);
            const trimmed = entries.map((it) => it.trim());
            for (const id of Array.from(ids)) {
              expect(id).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
              );
            }
            // Every entry is either listed or left out, never both.
            expect(
              trimmed.every((it) => ids.has(it) !== malformed.includes(it))
            ).toBe(true);
            expect(ids.size + new Set(malformed).size).toBe(
              new Set(trimmed).size
            );
          }
        )
      );
    });

    it('pauses only the failing key, whichever keys fail (property)', async () => {
      const seeds = [newEd25519Seed(), newEd25519Seed(), newEd25519Seed()];
      const arns = seeds.map(
        (_, i) =>
          `arn:aws:kms:us-east-1:${TEST_BOTS_ACCOUNT}:key/77777777-1111-4222-8333-94445555666${i}`
      );
      const profiles = [BOT, UUID_B, UUID_C];
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
          async (failing) => {
            const aws = new FakeBotAws(() => TEST_NOW);
            for (let i = 0; i < 3; i++) {
              aws.keys.set(arns[i], {
                kind: 'ed25519',
                privateKey: ed25519PrivateKeyFromSeed(seeds[i])
              });
              aws.parameters.set(
                `${TEST_SIGNER_PATH}/${profiles[i]}`,
                recordOf(
                  await testBotDeviceKeyEntry({
                    deviceKey: ed25519PublicKeyOf(
                      ed25519PrivateKeyFromSeed(seeds[i])
                    ),
                    deviceSeed: seeds[i]
                  }),
                  arns[i]
                )
              );
            }
            const parsed = parseBotSignerConfig(
              TEST_SIGNER_ROLE_ARN,
              TEST_SIGNER_PATH_ARN,
              'fn',
              new Set(profiles)
            );
            if (typeof parsed === 'string') throw new Error(parsed);
            const source = new KmsKeySource(parsed, aws, () => TEST_NOW);
            const keys = await source.keys();
            const real = aws.kms.bind(aws);
            aws.kms = (region, credentials) => {
              const kms = real(region, credentials);
              return {
                ...kms,
                sign: (input) =>
                  failing[arns.indexOf(input.KeyId!)]
                    ? Promise.reject(new Error('KMS unavailable'))
                    : kms.sign(input)
              };
            };
            for (const profile of profiles) {
              await keys
                .get(profile)!
                .sign(`0x${'01'.repeat(32)}`)
                .catch(() => undefined);
            }
            // The next signature of each key: refused only where it failed.
            for (let i = 0; i < 3; i++) {
              const next = keys.get(profiles[i])!.sign(`0x${'02'.repeat(32)}`);
              if (failing[i]) {
                await expect(next).rejects.toThrow('paused');
              } else {
                await expect(next).resolves.toMatch(/^0x[0-9a-f]{128}$/);
              }
            }
          }
        ),
        { numRuns: 8 }
      );
    });
  });
  describe('review follow-ups', () => {
    it('matches profile ids in any case', async () => {
      const aws = FakeBotAws.withTestKeys(() => TEST_NOW);
      aws.parameters.set(
        `${TEST_SIGNER_PATH}/${BOT.toUpperCase()}`,
        recordOf(entry)
      );
      const source = new EnvBotDeviceKeySource(
        {
          WAVES_BOT_SIGNER_ROLE_ARN: TEST_SIGNER_ROLE_ARN,
          WAVES_BOT_SIGNER_PARAMETER_PATH: TEST_SIGNER_PATH_ARN,
          WAVES_BOT_SIGNER_PROFILE_IDS: BOT.toUpperCase()
        },
        () => aws,
        () => TEST_NOW
      );
      expect(source.listed(BOT)).toBe(true);
      expect(source.mayHaveKey(BOT.toUpperCase())).toBe(true);
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      await signer.createDrop(
        BOT,
        { waveId: WAVE_ID, replyToDropId: null, body: {} },
        write('cased'),
        {}
      );
      expect(store.events.map((it) => it.drop_id)).toEqual(['cased']);
      expect(logged(1)).not.toContain('[BOT SIGNER RECORD MISMATCH]');
    });

    it('reads a key shared by two records once, and counts its failure once', async () => {
      let now = TEST_NOW;
      const { aws, source } = kmsBot(() => now);
      aws.parameters.set(`${TEST_SIGNER_PATH}/bot-1`, recordOf(entry));
      aws.failing.add('getPublicKey');
      await source.keys();
      expect(aws.callsOf('getPublicKey')).toHaveLength(1);
      // A first failure is a blip for both records: no alarm yet.
      expect(logged(2)).not.toContain('BOT DEVICE KEY LEFT OUT');
      expect(logged(1).match(/BOT DEVICE KEY NOT CHECKED/g)).toHaveLength(2);
      aws.failing.delete('getPublicKey');
      now += 61_000;
      await source.keys();
      await flush();
      expect((await source.keys()).size).toBe(2);
      expect(logged(2)).not.toContain('BOT DEVICE KEY LEFT OUT');
    });

    it('reports a failed grant store for every write that waited on it', async () => {
      const { source } = kmsBot();
      const { signer, store } = await signingBot({
        profileId: BOT,
        keySource: source
      });
      store.failing.add('insertGrant');
      await Promise.all(
        [0, 1].map((i) =>
          signer.createDrop(
            BOT,
            { waveId: WAVE_ID, replyToDropId: null, body: { i } },
            write(`s${i}`),
            {}
          )
        )
      );
      expect(store.events).toHaveLength(0);
      expect(
        logSpies[1].mock.calls
          .flat()
          .filter(
            (line: string) =>
              line.startsWith(
                `[BOT DROPS UNSIGNED] [PROFILE ${BOT}] [GRANT `
              ) && line.includes('the device grant could not be stored')
          )
      ).toHaveLength(2);
    });
  });
});
