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
import { BotSignerConfig, KMS_RECORDS_LABEL } from './bot-device-key-settings';
import {
  BotDeviceKey,
  BotDeviceKeySource,
  botGrantEntity,
  findBotRelayGrantProblem,
  isRecord,
  readSignedBotGrant
} from './bot-device-keys';

// Bot device keys held in AWS KMS in a separate account. The backend holds
// no key: it assumes a role there (WAVES_BOT_SIGNER_ROLE_ARN), reads one
// public signer record per bot from SSM Parameter Store under
// WAVES_BOT_SIGNER_PARAMETER_PATH, checks each record's grant and that its
// KMS key is the grant's device key, and signs event ids with KMS (Ed25519,
// RAW). Records are read again every 10 minutes, so a renewed grant is used
// without a deploy. Only the profiles in WAVES_BOT_SIGNER_PROFILE_IDS are
// read (bot-device-key-settings.ts, which imports this module only when the
// settings are set). A write waits at most LOAD_LIMIT_MS for the first read
// and SIGN_LIMIT_MS for a signature; a failure is remembered for RETRY_MS,
// during which writes go out unsigned at once.

export type { BotSignerConfig } from './bot-device-key-settings';

const RECORDS_TTL_MS = 10 * 60_000;
/** After a failed read, a key that could not be checked or a failed signature: try again. */
const RETRY_MS = 60_000;
/** The most reading the records and their keys may take, so a write never waits long. */
const LOAD_LIMIT_MS = 3_000;
/** The most one KMS signature (with the role's credentials) may take. */
const SIGN_LIMIT_MS = 3_000;
/** Pages of 10 records read at most. */
const MAX_RECORD_PAGES = 10;
/** Refused records remembered so each is logged once; bounded. */
const MAX_LOGGED_PROBLEMS = 500;
const SESSION_SECONDS = 900;
/** Assume the role again this long before its credentials expire. */
const CREDENTIALS_MARGIN_MS = 5 * 60_000;
const ED25519_SIGNATURE_BYTES = 64;

/** One bot's record in SSM: all public. */
export interface BotSignerRecord {
  /** The bot's Ed25519 device key in KMS. */
  readonly device_key_arn: string;
  /** The grant the wallet signed, as JSON text (as device_grants stores it). */
  readonly grant_message: string;
  /** The wallet's EIP-712 signature over the grant. */
  readonly grant_signature: string;
}

/** Rejects when `work` takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} took longer than ${ms} ms`)),
      ms
    );
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** How long a write may wait on AWS (a seam for tests). */
export interface KmsKeySourceLimits {
  readonly loadMs: number;
  readonly signMs: number;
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

/** A public key read: the key, a key of the wrong kind, or a failure. */
type PublicKeyRead =
  | { readonly key: KmsEd25519PublicKey }
  | { readonly problem: string }
  | { readonly retry: string; readonly lasting: boolean };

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
  readonly label = KMS_RECORDS_LABEL;
  private readonly logger = Logger.get('BotDeviceSigner');
  private loaded: LoadedKeys | null = null;
  private loading: Promise<ReadonlyMap<string, BotDeviceKey>> | null = null;
  private assuming: Promise<AwsTemporaryCredentials> | null = null;
  /** Failed public key reads in a row, by key ARN. */
  private readonly publicKeyFailures = new Map<string, number>();
  /** Public key reads in flight, by key ARN: records sharing a key share one. */
  private readonly publicKeyReads = new Map<string, Promise<PublicKeyRead>>();
  /** The listed profile ids, in lower case. */
  private readonly listedIds: ReadonlySet<string>;
  /** Public keys checked once per key per process. */
  private readonly publicKeys = new Map<string, KmsEd25519PublicKey>();
  private readonly logged = new Set<string>();
  /** Counts reads, so an old read that lands late never replaces a newer. */
  private generation = 0;
  /**
   * After a key's failed signature, that key signs nothing until then (unix
   * ms, by key ARN). The other bots' keys keep signing.
   */
  private readonly signPausedUntil = new Map<string, number>();
  private readonly credentials: AwsCredentialsProvider = () =>
    this.roleCredentials();

  constructor(
    readonly config: BotSignerConfig,
    private readonly aws: BotSignerAws = defaultBotSignerAws(),
    private readonly now: () => number = () => Date.now(),
    private readonly limits: KmsKeySourceLimits = {
      loadMs: LOAD_LIMIT_MS,
      signMs: SIGN_LIMIT_MS
    }
  ) {
    this.listedIds = new Set(
      Array.from(config.profileIds, (it) => it.toLowerCase())
    );
  }

  mayHaveKey(profileId: string): boolean {
    return this.listedIds.has(profileId.toLowerCase());
  }

  mayHaveKeys(): boolean {
    return this.listedIds.size > 0;
  }

  listed(profileId: string): boolean {
    return this.listedIds.has(profileId.toLowerCase());
  }

  listsBots(): boolean {
    return this.listedIds.size > 0;
  }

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
    // With keys at hand, nobody waits on this read: it runs in the
    // background.
    this.loading ??= this.refresh(!loaded).finally(() => {
      this.loading = null;
    });
    return loaded ? loaded.keys : this.loading;
  }

  private async refresh(
    writeWaiting: boolean
  ): Promise<ReadonlyMap<string, BotDeviceKey>> {
    const generation = ++this.generation;
    const work = this.load();
    try {
      return this.store(
        await within(work, this.limits.loadMs, 'reading the signer records'),
        generation
      );
    } catch (error) {
      const kept = this.loaded?.keys ?? new Map<string, BotDeviceKey>();
      this.loaded = { keys: kept, refreshAt: this.now() + RETRY_MS };
      const said = `${this.config.path}: ${errorText(error)}; kept the ${kept.size} keys read before`;
      // An alarm when a write waited, or when no key is at hand (every bot
      // writes unsigned). A background read with keys at hand is routine:
      // the keys read before still sign. Reads fail at most once a minute.
      if (writeWaiting || kept.size === 0) {
        this.logger.warn(`[BOT SIGNER RECORDS NOT READ] ${said}`);
      } else {
        this.logger.info(`Bot signer records not refreshed: ${said}`);
      }
      // A read that finishes after the limit still counts, unless a newer
      // read has started since.
      work.then((late) => this.store(late, generation)).catch(() => undefined);
      return kept;
    }
  }

  private store(
    {
      keys,
      retrySoon
    }: {
      keys: ReadonlyMap<string, BotDeviceKey>;
      retrySoon: boolean;
    },
    generation: number
  ): ReadonlyMap<string, BotDeviceKey> {
    if (generation !== this.generation) {
      return keys;
    }
    this.loaded = {
      keys,
      refreshAt: this.now() + (retrySoon ? RETRY_MS : RECORDS_TTL_MS)
    };
    return keys;
  }

  private async load(): Promise<{
    keys: ReadonlyMap<string, BotDeviceKey>;
    retrySoon: boolean;
  }> {
    const { records, unlisted } = await this.readRecords();
    this.noteMismatches(records, unlisted);
    // Every key's public key at once: a write may be waiting.
    const reads = await Promise.all(
      records.map((record) => this.readRecord(record))
    );
    const keys = new Map<string, BotDeviceKey>();
    let retrySoon = false;
    records.forEach((record, index) => {
      const read = reads[index];
      if (typeof read === 'string') {
        this.logLeftOut(record, read);
      } else if ('retry' in read) {
        retrySoon = true;
        if (read.lasting) {
          this.logLeftOut(record, read.retry);
        } else {
          // Once: KMS may just have been unavailable; tried again in a
          // minute, and left out (the alarm) if it fails again.
          this.logOnce(
            `unchecked ${record.profileId}`,
            `[BOT DEVICE KEY NOT CHECKED] [PROFILE ${record.profileId}] ${read.retry}; trying again in a minute`
          );
        }
      } else {
        keys.set(record.profileId, read);
      }
    });
    return { keys, retrySoon };
  }

  /**
   * Once per profile: a listed bot without a record, or a record of a
   * profile that is not listed (a typo in WAVES_BOT_SIGNER_PROFILE_IDS, or a
   * bot left off it). Not an alarm: a listed bot without a key logs
   * [BOT DROPS UNSIGNED] on every write.
   */
  private noteMismatches(
    records: readonly RawRecord[],
    unlisted: readonly string[]
  ): void {
    const found = new Set(records.map((it) => it.profileId));
    for (const profileId of Array.from(this.listedIds)) {
      if (!found.has(profileId)) {
        this.logOnce(
          `no record ${profileId}`,
          `[BOT SIGNER RECORD MISMATCH] [PROFILE ${profileId}] listed in WAVES_BOT_SIGNER_PROFILE_IDS, but no record under ${this.config.path}`
        );
      }
    }
    for (const profileId of unlisted) {
      this.logOnce(
        `unlisted ${profileId}`,
        `[BOT SIGNER RECORD MISMATCH] [PROFILE ${profileId}] has a record under ${this.config.path}, but is not listed in WAVES_BOT_SIGNER_PROFILE_IDS`
      );
    }
  }

  private logOnce(topic: string, message: string): void {
    if (!this.logged.has(topic)) {
      if (this.logged.size >= MAX_LOGGED_PROBLEMS) {
        this.logged.clear();
      }
      this.logged.add(topic);
      this.logger.warn(message);
    }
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

  private async readRecords(): Promise<{
    records: RawRecord[];
    unlisted: string[];
  }> {
    const ssm = this.aws.ssm(this.config.region, this.credentials);
    const records: RawRecord[] = [];
    const unlisted: string[] = [];
    let nextToken: string | undefined;
    let pages = 0;
    do {
      if (++pages > MAX_RECORD_PAGES) {
        throw new Error(
          `more than ${MAX_RECORD_PAGES} pages of parameters under the path`
        );
      }
      const page = await ssm.getParametersByPath({
        Path: this.config.path,
        Recursive: false,
        WithDecryption: false,
        MaxResults: 10,
        NextToken: nextToken
      });
      for (const parameter of page.Parameters ?? []) {
        const name = parameter.Name ?? '';
        const profileId = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
        if (!this.listedIds.has(profileId)) {
          unlisted.push(profileId);
        } else if (typeof parameter.Value === 'string') {
          records.push({ profileId, value: parameter.Value });
        }
      }
      nextToken = page.NextToken || undefined;
    } while (nextToken);
    return { records, unlisted };
  }

  private async readRecord(
    record: RawRecord
  ): Promise<BotDeviceKey | string | { retry: string; lasting: boolean }> {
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
      return "device_key_arn is not a KMS key ARN (key/, not alias/) of the signer role's account";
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
      const read = await this.readPublicKey(keyArn.arn, keyArn.region);
      if ('problem' in read) {
        return read.problem;
      }
      if ('retry' in read) {
        return read;
      }
      publicKey = read.key;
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

  /**
   * A key's public key, read once at a time per key ARN (records sharing a
   * key share the read and how a failure counts).
   */
  private readPublicKey(arn: string, region: string): Promise<PublicKeyRead> {
    let read = this.publicKeyReads.get(arn);
    if (!read) {
      read = this.fetchPublicKey(arn, region).finally(() => {
        this.publicKeyReads.delete(arn);
      });
      this.publicKeyReads.set(arn, read);
    }
    return read;
  }

  private async fetchPublicKey(
    arn: string,
    region: string
  ): Promise<PublicKeyRead> {
    try {
      const key = await readKmsEd25519PublicKey(
        this.aws.kms(region, this.credentials),
        arn
      );
      this.publicKeyFailures.delete(arn);
      this.publicKeys.set(arn, key);
      return { key };
    } catch (error) {
      if (error instanceof KmsKeyKindError) {
        return { problem: error.message };
      }
      // A second failure in a row is no blip.
      const failures = (this.publicKeyFailures.get(arn) ?? 0) + 1;
      this.publicKeyFailures.set(arn, failures);
      return {
        retry: `the device key's public key could not be read: ${errorText(error)}`,
        lasting: failures > 1
      };
    }
  }

  private kmsSigner(
    keyArn: string,
    region: string,
    publicKey: KmsEd25519PublicKey
  ): (eventId: string) => Promise<string> {
    return async (eventId) => {
      const pausedUntil = this.signPausedUntil.get(keyArn) ?? 0;
      if (this.now() < pausedUntil) {
        throw new Error(
          `KMS signing with this key is paused after a failure until ${new Date(pausedUntil).toISOString()}`
        );
      }
      const message = Buffer.from(eventId.slice(2), 'hex');
      try {
        const { Signature } = await within(
          this.aws.kms(region, this.credentials).sign({
            KeyId: keyArn,
            Message: message,
            MessageType: 'RAW',
            SigningAlgorithm: 'ED25519_SHA_512'
          }),
          this.limits.signMs,
          'KMS signing'
        );
        if (Signature?.byteLength !== ED25519_SIGNATURE_BYTES) {
          throw new Error('KMS returned no 64-byte Ed25519 signature');
        }
        const signature = Buffer.from(Signature);
        // A wrong key, or a wrong message, never reaches a write.
        if (!verify(null, message, publicKey.key, signature)) {
          throw new Error(
            "KMS's signature does not verify with the device key"
          );
        }
        return `0x${signature.toString('hex')}`;
      } catch (error) {
        // Not again on every write: those go out unsigned meanwhile.
        this.signPausedUntil.set(keyArn, this.now() + RETRY_MS);
        throw error;
      }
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

/**
 * An error's text for a log line: AWS errors carry no key material. Log
 * lines built with it must never add a record's value or a credential.
 */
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
