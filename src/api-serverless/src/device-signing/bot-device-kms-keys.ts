import { verify } from 'node:crypto';
import { inspect } from 'node:util';
import {
  GetParametersByPathCommand,
  GetParametersByPathCommandInput,
  GetParametersByPathCommandOutput,
  PutParameterCommand,
  PutParameterCommandInput,
  PutParameterCommandOutput,
  SSMClient
} from '@aws-sdk/client-ssm';
import {
  AssumeRoleCommand,
  AssumeRoleCommandInput,
  AssumeRoleCommandOutput,
  STSClient
} from '@aws-sdk/client-sts';
import {
  AwsCredentialsProvider,
  AwsTemporaryCredentials,
  kmsClient,
  KmsEd25519PublicKey,
  KmsKeyKindError,
  KmsPort,
  kmsPortOf,
  parseKmsKeyArn,
  readKmsEd25519PublicKey,
  shortTimeoutHandler
} from '@/kms/kms-keys';
import { Logger } from '@/logging';
import { BOT_DEVICE_KEYS_SETTING } from './bot-device-grant';
import {
  BotDeviceKey,
  BotDeviceKeySource,
  botGrantEntity,
  findBotRelayGrantProblem,
  isRecord,
  readSignedBotGrant,
  SeedKeySource
} from './bot-device-keys';

// Bot device keys held in AWS KMS in a separate account. The backend holds
// no key: it assumes a role there (WAVES_BOT_SIGNER_ROLE_ARN), reads one
// public signer record per bot from SSM Parameter Store under
// WAVES_BOT_SIGNER_PARAMETER_PATH, checks each record's grant and that its
// KMS key is the grant's device key, and signs event ids with KMS (Ed25519,
// RAW). Records are read again every 10 minutes, so a renewed grant is used
// without a deploy.

/** The bots-account role the backend assumes to sign. */
export const BOT_SIGNER_ROLE_ARN_SETTING = 'WAVES_BOT_SIGNER_ROLE_ARN';
/** The SSM parameter ARN of the path the signer records are under. */
export const BOT_SIGNER_PARAMETER_PATH_SETTING =
  'WAVES_BOT_SIGNER_PARAMETER_PATH';

const RECORDS_LABEL = 'the bot signer records';
const RECORDS_TTL_MS = 10 * 60_000;
/** After a failed read (or a key that could not be checked), try again. */
const RETRY_MS = 60_000;
/** Refused records remembered so each is logged once; bounded. */
const MAX_LOGGED_PROBLEMS = 500;
const SESSION_SECONDS = 900;
/** Assume the role again this long before its credentials expire. */
const CREDENTIALS_MARGIN_MS = 3 * 60_000;
const ED25519_SIGNATURE_BYTES = 64;
const ROLE_SESSION_CHARS = /[^\w+=,.@-]/g;
const ROLE_SESSION_MAX = 64;
const DEFAULT_ROLE_SESSION = '6529-backend';
const PARTITION = '(aws|aws-cn|aws-us-gov)';
const ROLE_ARN = new RegExp(
  `^arn:${PARTITION}:iam::(\\d{12}):role/[\\w+=,.@/-]{1,512}$`
);
const PARAMETER_ARN = new RegExp(
  `^arn:${PARTITION}:ssm:([a-z]{2}(?:-[a-z]+)+-\\d):(\\d{12}):parameter(/[\\w.-]+(?:/[\\w.-]+)*)/?$`
);

/** The signer settings, read into what the calls need. */
export interface BotSignerConfig {
  readonly roleArn: string;
  readonly roleSessionName: string;
  readonly region: string;
  readonly account: string;
  readonly partition: string;
  /** The parameter path, as GetParametersByPath takes it: /a/b. */
  readonly path: string;
}

/**
 * The RoleSessionName for a function name: the characters STS allows, at
 * most 64 of them, or 6529-backend. It names the calling function in every
 * CloudTrail event of the bots account.
 */
export function roleSessionNameOf(functionName: string | undefined): string {
  const name = (functionName ?? '')
    .trim()
    .replace(ROLE_SESSION_CHARS, '-')
    .slice(0, ROLE_SESSION_MAX);
  return name.length >= 2 ? name : DEFAULT_ROLE_SESSION;
}

/** The signer settings' parts, or why they can't be used. */
export function parseBotSignerConfig(
  roleArn: string,
  parameterPathArn: string,
  functionName: string | undefined
): BotSignerConfig | string {
  const role = ROLE_ARN.exec(roleArn.trim());
  if (!role) {
    return `${BOT_SIGNER_ROLE_ARN_SETTING} is not an IAM role ARN`;
  }
  const parameter = PARAMETER_ARN.exec(parameterPathArn.trim());
  if (!parameter) {
    return `${BOT_SIGNER_PARAMETER_PATH_SETTING} is not an SSM parameter ARN (arn:aws:ssm:<region>:<account>:parameter/<path>)`;
  }
  if (role[1] !== parameter[1] || role[2] !== parameter[3]) {
    return `${BOT_SIGNER_ROLE_ARN_SETTING} and ${BOT_SIGNER_PARAMETER_PATH_SETTING} are not of the same account`;
  }
  return {
    roleArn: roleArn.trim(),
    roleSessionName: roleSessionNameOf(functionName),
    partition: parameter[1],
    region: parameter[2],
    account: parameter[3],
    path: parameter[4]
  };
}

/** One bot's record in SSM: all public. */
export interface BotSignerRecord {
  /** The bot's Ed25519 device key in KMS. */
  readonly device_key_arn: string;
  /** The grant the wallet signed, as JSON text (as device_grants stores it). */
  readonly grant_message: string;
  /** The wallet's EIP-712 signature over the grant. */
  readonly grant_signature: string;
}

export interface StsPort {
  assumeRole(input: AssumeRoleCommandInput): Promise<AssumeRoleCommandOutput>;
}

export interface SsmPort {
  getParametersByPath(
    input: GetParametersByPathCommandInput
  ): Promise<GetParametersByPathCommandOutput>;
  putParameter(
    input: PutParameterCommandInput
  ): Promise<PutParameterCommandOutput>;
}

/** The AWS calls of the KMS source, by region (a seam for tests). */
export interface BotSignerAws {
  sts(region: string): StsPort;
  ssm(region: string, credentials: AwsCredentialsProvider): SsmPort;
  kms(region: string, credentials: AwsCredentialsProvider): KmsPort;
}

export function ssmClient(
  region: string,
  credentials?: AwsCredentialsProvider
): SSMClient {
  return new SSMClient({
    region,
    maxAttempts: 2,
    requestHandler: shortTimeoutHandler(),
    ...(credentials ? { credentials } : {})
  });
}

export function ssmPortOf(client: SSMClient): SsmPort {
  return {
    getParametersByPath: (input) =>
      client.send(new GetParametersByPathCommand(input)),
    putParameter: (input) => client.send(new PutParameterCommand(input))
  };
}

/** Real clients, one per service and region, with short timeouts. */
export function defaultBotSignerAws(): BotSignerAws {
  const clients = new Map<string, unknown>();
  const cached = <T>(key: string, make: () => T): T => {
    if (!clients.has(key)) {
      clients.set(key, make());
    }
    return clients.get(key) as T;
  };
  return {
    sts: (region) =>
      cached(`sts:${region}`, () => {
        const client = new STSClient({
          region,
          maxAttempts: 2,
          requestHandler: shortTimeoutHandler()
        });
        return {
          assumeRole: (input: AssumeRoleCommandInput) =>
            client.send(new AssumeRoleCommand(input))
        };
      }),
    ssm: (region, credentials) =>
      cached(`ssm:${region}`, () => ssmPortOf(ssmClient(region, credentials))),
    kms: (region, credentials) =>
      cached(`kms:${region}`, () => kmsPortOf(kmsClient(region, credentials)))
  };
}

/** A signer record in SSM: its parameter name's last segment is the bot. */
interface RawRecord {
  readonly profileId: string;
  readonly value: string;
}

interface LoadedKeys {
  readonly keys: ReadonlyMap<string, BotDeviceKey>;
  readonly refreshAt: number;
}

// The role's credentials, kept off the source's fields: logging or
// serializing a source never shows them.
const credentialsOf = new WeakMap<KmsKeySource, AwsTemporaryCredentials>();

/**
 * Bot keys held in KMS. Never throws from keys(): a failed read keeps the
 * keys read last (none before the first read succeeds) and is logged, and a
 * bot without a usable key writes unsigned, as before.
 */
export class KmsKeySource implements BotDeviceKeySource {
  readonly label = RECORDS_LABEL;
  private readonly logger = Logger.get('BotDeviceSigner');
  private loaded: LoadedKeys | null = null;
  private loading: Promise<ReadonlyMap<string, BotDeviceKey>> | null = null;
  private assuming: Promise<AwsTemporaryCredentials> | null = null;
  /** Public keys checked once per key per process. */
  private readonly publicKeys = new Map<string, KmsEd25519PublicKey>();
  private readonly logged = new Set<string>();
  private readonly credentials: AwsCredentialsProvider = () =>
    this.roleCredentials();

  constructor(
    readonly config: BotSignerConfig,
    private readonly aws: BotSignerAws = defaultBotSignerAws(),
    private readonly now: () => number = () => Date.now()
  ) {}

  toJSON(): string {
    return 'KmsKeySource';
  }

  [inspect.custom](): string {
    return 'KmsKeySource';
  }

  /**
   * The keys read last. The first call waits for the read; later ones get
   * the keys at hand while a read due runs, so a slow AWS call never holds
   * up a write past the first.
   */
  async keys(): Promise<ReadonlyMap<string, BotDeviceKey>> {
    const loaded = this.loaded;
    if (loaded && this.now() < loaded.refreshAt) {
      return loaded.keys;
    }
    this.loading ??= this.refresh().finally(() => {
      this.loading = null;
    });
    return loaded ? loaded.keys : this.loading;
  }

  private async refresh(): Promise<ReadonlyMap<string, BotDeviceKey>> {
    try {
      const { keys, retrySoon } = await this.load();
      this.loaded = {
        keys,
        refreshAt: this.now() + (retrySoon ? RETRY_MS : RECORDS_TTL_MS)
      };
      return keys;
    } catch (error) {
      const kept = this.loaded?.keys ?? new Map<string, BotDeviceKey>();
      this.loaded = { keys: kept, refreshAt: this.now() + RETRY_MS };
      this.logger.warn(
        `[BOT SIGNER RECORDS NOT READ] ${this.config.path}: ${errorText(error)}; kept the ${kept.size} keys read before`
      );
      return kept;
    }
  }

  private async load(): Promise<{
    keys: ReadonlyMap<string, BotDeviceKey>;
    retrySoon: boolean;
  }> {
    const records = await this.readRecords();
    const keys = new Map<string, BotDeviceKey>();
    let retrySoon = false;
    for (const record of records) {
      const read = await this.readRecord(record);
      if (typeof read === 'string') {
        this.logLeftOut(record, read);
      } else if ('retry' in read) {
        retrySoon = true;
        this.logLeftOut(record, read.retry);
      } else {
        keys.set(record.profileId, read);
      }
    }
    return { keys, retrySoon };
  }

  private logLeftOut(record: RawRecord, problem: string): void {
    // Once per record value and problem: a record is public, so it may key
    // the set; it is never logged.
    const topic = `${record.profileId}\n${record.value}\n${problem}`;
    if (!this.logged.has(topic)) {
      if (this.logged.size >= MAX_LOGGED_PROBLEMS) {
        // Records that keep changing and keep failing: log them again.
        this.logged.clear();
      }
      this.logged.add(topic);
      this.logger.error(
        `[BOT DEVICE KEY LEFT OUT] [PROFILE ${record.profileId}] ${problem}`
      );
    }
  }

  private async readRecords(): Promise<RawRecord[]> {
    const ssm = this.aws.ssm(this.config.region, this.credentials);
    const records: RawRecord[] = [];
    let nextToken: string | undefined;
    do {
      const page = await ssm.getParametersByPath({
        Path: this.config.path,
        Recursive: false,
        WithDecryption: false,
        MaxResults: 10,
        NextToken: nextToken
      });
      for (const parameter of page.Parameters ?? []) {
        const name = parameter.Name ?? '';
        const profileId = name.slice(name.lastIndexOf('/') + 1);
        if (profileId && typeof parameter.Value === 'string') {
          records.push({ profileId, value: parameter.Value });
        }
      }
      nextToken = page.NextToken || undefined;
    } while (nextToken);
    return records;
  }

  private async readRecord(
    record: RawRecord
  ): Promise<BotDeviceKey | string | { retry: string }> {
    let entry: unknown;
    try {
      entry = JSON.parse(record.value);
    } catch {
      entry = null;
    }
    if (
      !isRecord(entry) ||
      typeof entry.device_key_arn !== 'string' ||
      typeof entry.grant_message !== 'string' ||
      typeof entry.grant_signature !== 'string'
    ) {
      return 'needs device_key_arn, grant_message and grant_signature';
    }
    const keyArn = parseKmsKeyArn(entry.device_key_arn);
    if (
      keyArn?.partition !== this.config.partition ||
      keyArn.account !== this.config.account
    ) {
      return "device_key_arn is not a KMS key ARN of the signer role's account";
    }
    const signed = readSignedBotGrant(
      entry.grant_message,
      entry.grant_signature
    );
    if (typeof signed === 'string') {
      return signed;
    }
    const relayProblem = findBotRelayGrantProblem(signed.grant);
    if (relayProblem) {
      return relayProblem;
    }
    let publicKey = this.publicKeys.get(keyArn.arn);
    if (!publicKey) {
      try {
        publicKey = await readKmsEd25519PublicKey(
          this.aws.kms(keyArn.region, this.credentials),
          keyArn.arn
        );
      } catch (error) {
        return error instanceof KmsKeyKindError
          ? error.message
          : {
              retry: `the device key's public key could not be read: ${errorText(error)}`
            };
      }
      this.publicKeys.set(keyArn.arn, publicKey);
    }
    if (publicKey.raw !== signed.grant.device_key) {
      return "device_key_arn is not the grant's device key";
    }
    return new BotDeviceKey(
      record.profileId,
      botGrantEntity(signed, this.now()),
      this.kmsSigner(keyArn.arn, keyArn.region, publicKey)
    );
  }

  private kmsSigner(
    keyArn: string,
    region: string,
    publicKey: KmsEd25519PublicKey
  ): (eventId: string) => Promise<string> {
    return async (eventId) => {
      const message = Buffer.from(eventId.slice(2), 'hex');
      const { Signature } = await this.aws.kms(region, this.credentials).sign({
        KeyId: keyArn,
        Message: message,
        MessageType: 'RAW',
        SigningAlgorithm: 'ED25519_SHA_512'
      });
      if (Signature?.byteLength !== ED25519_SIGNATURE_BYTES) {
        throw new Error('KMS returned no 64-byte Ed25519 signature');
      }
      const signature = Buffer.from(Signature);
      // A wrong key, or a wrong message, never reaches a write.
      if (!verify(null, message, publicKey.key, signature)) {
        throw new Error("KMS's signature does not verify with the device key");
      }
      return `0x${signature.toString('hex')}`;
    };
  }

  private async roleCredentials(): Promise<AwsTemporaryCredentials> {
    const held = credentialsOf.get(this);
    if (
      held?.expiration &&
      held.expiration.getTime() - CREDENTIALS_MARGIN_MS > this.now()
    ) {
      return held;
    }
    this.assuming ??= this.assumeRole().finally(() => {
      this.assuming = null;
    });
    return this.assuming;
  }

  private async assumeRole(): Promise<AwsTemporaryCredentials> {
    const answer = await this.aws.sts(this.config.region).assumeRole({
      RoleArn: this.config.roleArn,
      RoleSessionName: this.config.roleSessionName,
      DurationSeconds: SESSION_SECONDS
    });
    const it = answer.Credentials;
    if (
      !it?.AccessKeyId ||
      !it.SecretAccessKey ||
      !it.SessionToken ||
      !it.Expiration
    ) {
      throw new Error('AssumeRole returned no credentials');
    }
    const credentials: AwsTemporaryCredentials = {
      accessKeyId: it.AccessKeyId,
      secretAccessKey: it.SecretAccessKey,
      sessionToken: it.SessionToken,
      expiration: new Date(it.Expiration)
    };
    credentialsOf.set(this, credentials);
    return credentials;
  }
}

/** An error's text for a log line: AWS errors carry no key material. */
function errorText(error: unknown): string {
  const it = error as { name?: unknown; message?: unknown } | null;
  const message =
    typeof it?.message === 'string' && it.message ? it.message : String(error);
  return typeof it?.name === 'string' &&
    it.name !== 'Error' &&
    !message.startsWith(it.name)
    ? `${it.name}: ${message}`
    : message;
}

/**
 * The source the settings choose, chosen again whenever they change: KMS
 * when WAVES_BOT_SIGNER_ROLE_ARN and WAVES_BOT_SIGNER_PARAMETER_PATH are both
 * set (WAVES_BOT_DEVICE_KEYS is then ignored), else the legacy
 * WAVES_BOT_DEVICE_KEYS seeds. Signer settings that can't be used (one of the
 * two, or not ARNs) are logged once and leave the seed path in use.
 */
export class EnvBotDeviceKeySource implements BotDeviceKeySource {
  private readonly logger = Logger.get('BotDeviceSigner');
  private readonly seeds: SeedKeySource;
  private kms: {
    readonly settings: string;
    readonly source: KmsKeySource;
  } | null = null;
  private active: BotDeviceKeySource;
  private readonly logged = new Set<string>();

  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly aws: () => BotSignerAws = defaultBotSignerAws,
    private readonly now: () => number = () => Date.now()
  ) {
    this.seeds = new SeedKeySource(
      () => this.env[BOT_DEVICE_KEYS_SETTING],
      now
    );
    this.active = this.seeds;
  }

  get label(): string {
    return this.active.label;
  }

  toJSON(): string {
    return 'EnvBotDeviceKeySource';
  }

  [inspect.custom](): string {
    return 'EnvBotDeviceKeySource';
  }

  keys(): Promise<ReadonlyMap<string, BotDeviceKey>> {
    this.active = this.choose();
    return this.active.keys();
  }

  private choose(): BotDeviceKeySource {
    const roleArn = this.env[BOT_SIGNER_ROLE_ARN_SETTING]?.trim() ?? '';
    const path = this.env[BOT_SIGNER_PARAMETER_PATH_SETTING]?.trim() ?? '';
    if (!roleArn && !path) {
      return this.seeds;
    }
    if (!roleArn || !path) {
      this.logOnce(
        `[BOT SIGNER SETTINGS UNUSABLE] set both ${BOT_SIGNER_ROLE_ARN_SETTING} and ${BOT_SIGNER_PARAMETER_PATH_SETTING}, or neither; using ${BOT_DEVICE_KEYS_SETTING}`
      );
      return this.seeds;
    }
    const settings = `${roleArn}\n${path}`;
    if (this.kms?.settings !== settings) {
      const config = parseBotSignerConfig(
        roleArn,
        path,
        this.env.AWS_LAMBDA_FUNCTION_NAME
      );
      if (typeof config === 'string') {
        this.logOnce(
          `[BOT SIGNER SETTINGS UNUSABLE] ${config}; using ${BOT_DEVICE_KEYS_SETTING}`
        );
        return this.seeds;
      }
      this.kms = {
        settings,
        source: new KmsKeySource(config, this.aws(), this.now)
      };
    }
    if (this.env[BOT_DEVICE_KEYS_SETTING]?.trim()) {
      this.logOnce(
        `[BOT DEVICE KEYS IGNORED] ${BOT_DEVICE_KEYS_SETTING} is set, but the bots sign with their KMS keys (${BOT_SIGNER_ROLE_ARN_SETTING}); remove it`,
        'warn'
      );
    }
    return this.kms.source;
  }

  private logOnce(message: string, level: 'error' | 'warn' = 'error'): void {
    if (!this.logged.has(message)) {
      this.logged.add(message);
      this.logger[level](message);
    }
  }
}
