import { inspect } from 'node:util';
import { Logger } from '@/logging';
import { BOT_DEVICE_KEYS_SETTING } from './bot-device-grant';
import {
  BotDeviceKey,
  BotDeviceKeySource,
  SeedKeySource
} from './bot-device-keys';
import type { BotSignerAws, KmsKeySource } from './bot-device-kms-keys';

// Which source the bots' keys come from, read from the settings without
// loading anything: the KMS source (and with it the AWS SDK clients) is
// imported only once the KMS settings are set and a bot that signs writes.

/** The bots-account role the backend assumes to sign. */
export const BOT_SIGNER_ROLE_ARN_SETTING = 'WAVES_BOT_SIGNER_ROLE_ARN';
/** The SSM parameter ARN of the path the signer records are under. */
export const BOT_SIGNER_PARAMETER_PATH_SETTING =
  'WAVES_BOT_SIGNER_PARAMETER_PATH';
/**
 * The bot profiles that sign with KMS keys, comma separated. Any other
 * profile writes unsigned without an AWS call.
 */
export const BOT_SIGNER_PROFILE_IDS_SETTING = 'WAVES_BOT_SIGNER_PROFILE_IDS';

/** How log lines name the KMS source. */
export const KMS_RECORDS_LABEL = 'the bot signer records';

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
  /** The bot profiles that sign; records of others are not read. */
  readonly profileIds: ReadonlySet<string>;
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

/** WAVES_BOT_SIGNER_PROFILE_IDS: comma separated, blanks dropped. */
export function parseBotSignerProfileIds(
  raw: string | undefined
): ReadonlySet<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((it) => it.trim())
      .filter((it) => it.length > 0)
  );
}

/** The signer settings' parts, or why they can't be used. */
export function parseBotSignerConfig(
  roleArn: string,
  parameterPathArn: string,
  functionName: string | undefined,
  profileIds: ReadonlySet<string> = new Set()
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
    path: parameter[4],
    profileIds
  };
}

type Mode =
  | { readonly kind: 'seeds' }
  | {
      readonly kind: 'kms';
      readonly settings: string;
      readonly config: BotSignerConfig;
    };

const NO_KEYS: ReadonlyMap<string, BotDeviceKey> = new Map();

/**
 * The source the settings choose, chosen again whenever they change: KMS
 * when WAVES_BOT_SIGNER_ROLE_ARN and WAVES_BOT_SIGNER_PARAMETER_PATH are both
 * set (WAVES_BOT_DEVICE_KEYS is then ignored), for the profiles in
 * WAVES_BOT_SIGNER_PROFILE_IDS only; else the legacy WAVES_BOT_DEVICE_KEYS
 * seeds. Signer settings that can't be used (one of the two, or not ARNs)
 * are logged once and leave the seed path in use.
 */
export class EnvBotDeviceKeySource implements BotDeviceKeySource {
  private readonly logger = Logger.get('BotDeviceSigner');
  private readonly seeds: SeedKeySource;
  private kms: {
    readonly settings: string;
    readonly source: Promise<KmsKeySource>;
  } | null = null;
  private modeOf: { readonly key: string; readonly mode: Mode } | null = null;
  private readonly logged = new Set<string>();

  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    /** The AWS clients of the KMS source; real ones by default. */
    private readonly aws?: () => BotSignerAws,
    private readonly now: () => number = () => Date.now()
  ) {
    this.seeds = new SeedKeySource(
      () => this.env[BOT_DEVICE_KEYS_SETTING],
      now
    );
  }

  get label(): string {
    return this.mode().kind === 'kms' ? KMS_RECORDS_LABEL : this.seeds.label;
  }

  toJSON(): string {
    return 'EnvBotDeviceKeySource';
  }

  [inspect.custom](): string {
    return 'EnvBotDeviceKeySource';
  }

  mayHaveKey(profileId: string): boolean {
    const mode = this.mode();
    return mode.kind === 'kms'
      ? mode.config.profileIds.has(profileId)
      : this.seeds.mayHaveKey(profileId);
  }

  mayHaveKeys(): boolean {
    const mode = this.mode();
    return mode.kind === 'kms'
      ? mode.config.profileIds.size > 0
      : this.seeds.mayHaveKeys();
  }

  async keys(): Promise<ReadonlyMap<string, BotDeviceKey>> {
    const mode = this.mode();
    if (mode.kind === 'seeds') {
      return this.seeds.keys();
    }
    if (!mode.config.profileIds.size) {
      return NO_KEYS;
    }
    if (this.kms?.settings !== mode.settings) {
      this.kms = {
        settings: mode.settings,
        source: this.kmsSource(mode.config)
      };
    }
    try {
      return await (await this.kms.source).keys();
    } catch (error) {
      this.kms = null;
      this.logger.error(
        `[BOT SIGNER RECORDS NOT READ] the KMS source did not load: ${(error as Error)?.message ?? error}`
      );
      return NO_KEYS;
    }
  }

  private async kmsSource(config: BotSignerConfig): Promise<KmsKeySource> {
    const { KmsKeySource, defaultBotSignerAws } =
      await import('./bot-device-kms-keys');
    return new KmsKeySource(
      config,
      this.aws ? this.aws() : defaultBotSignerAws(),
      this.now
    );
  }

  private mode(): Mode {
    const roleArn = this.env[BOT_SIGNER_ROLE_ARN_SETTING]?.trim() ?? '';
    const path = this.env[BOT_SIGNER_PARAMETER_PATH_SETTING]?.trim() ?? '';
    const ids = this.env[BOT_SIGNER_PROFILE_IDS_SETTING] ?? '';
    const key = `${roleArn}\n${path}\n${ids}`;
    if (this.modeOf?.key !== key) {
      this.modeOf = { key, mode: this.readMode(roleArn, path, ids) };
    }
    if (
      this.modeOf.mode.kind === 'kms' &&
      this.env[BOT_DEVICE_KEYS_SETTING]?.trim()
    ) {
      this.logOnce(
        `[BOT DEVICE KEYS IGNORED] ${BOT_DEVICE_KEYS_SETTING} is set, but the bots sign with their KMS keys (${BOT_SIGNER_ROLE_ARN_SETTING}); remove it`,
        'warn'
      );
    }
    return this.modeOf.mode;
  }

  private readMode(roleArn: string, path: string, ids: string): Mode {
    if (!roleArn && !path) {
      return { kind: 'seeds' };
    }
    if (!roleArn || !path) {
      this.logOnce(
        `[BOT SIGNER SETTINGS UNUSABLE] set both ${BOT_SIGNER_ROLE_ARN_SETTING} and ${BOT_SIGNER_PARAMETER_PATH_SETTING}, or neither; using ${BOT_DEVICE_KEYS_SETTING}`
      );
      return { kind: 'seeds' };
    }
    const config = parseBotSignerConfig(
      roleArn,
      path,
      this.env.AWS_LAMBDA_FUNCTION_NAME,
      parseBotSignerProfileIds(ids)
    );
    if (typeof config === 'string') {
      this.logOnce(
        `[BOT SIGNER SETTINGS UNUSABLE] ${config}; using ${BOT_DEVICE_KEYS_SETTING}`
      );
      return { kind: 'seeds' };
    }
    if (!config.profileIds.size) {
      this.logOnce(
        `[BOT SIGNER SETTINGS UNUSABLE] ${BOT_SIGNER_PROFILE_IDS_SETTING} lists no bot profile, so no bot signs`
      );
    }
    return { kind: 'kms', settings: `${roleArn}\n${path}\n${ids}`, config };
  }

  private logOnce(message: string, level: 'error' | 'warn' = 'error'): void {
    if (!this.logged.has(message)) {
      this.logged.add(message);
      this.logger[level](message);
    }
  }
}
