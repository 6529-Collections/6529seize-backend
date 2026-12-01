import { createInterface } from 'node:readline';
import { Wallet } from 'ethers';
import {
  kmsClient,
  KmsPort,
  kmsPortOf,
  KmsWallet,
  parseKmsKeyArn
} from '@/kms/kms-keys';
import {
  APP_DEVICE_GRANT_DOMAIN_V2,
  APP_DEVICE_GRANT_TYPES_V2,
  buildAppDeviceGrantMessage,
  computeAppDeviceGrantId,
  findAppDeviceGrantProblem,
  recoversToAppGrantWallet,
  serializeAppDeviceGrantMessage
} from './app-device-grant';
import {
  BOT_DEFAULT_SCOPES,
  BOT_DEVICE_KEYS_SETTING,
  BOT_GRANT_ORIGIN,
  BotDeviceKeyEntry,
  botDeviceGrantTypedData,
  buildBotDeviceGrant,
  ed25519PrivateKeyFromSeed,
  ed25519PublicKeyOf,
  newEd25519Seed
} from './bot-device-grant';
import {
  parseSsmParameterArn,
  signBotDeviceGrantWithKms,
  writeBotSignerRecord
} from './bot-device-kms-grant';
import { SsmPort, ssmClient, ssmPortOf } from './bot-device-kms-keys';
import {
  DeviceGrantScope,
  formatGrantExpiryDateUtc,
  parseDeviceScopesParam
} from './device-grant-message';

const WALLET_KEY_ENV = 'BOT_WALLET_PRIVATE_KEY';
const FLAGS = [
  '--profile-id',
  '--wallet',
  '--scopes',
  '--origin',
  '--kms-wallet-key',
  '--kms-device-key',
  '--write-parameter'
];
const PRIVATE_KEY_PATTERN = /^(0x)?[0-9a-fA-F]{64}$/;
// Every failure with the wallet key says only this: the library's own
// errors repeat the key.
const KEY_REFUSED = `${WALLET_KEY_ENV} is not a private key (64 hex digits)`;

const USAGE = `6529 run waves:bot-device-grant -- --profile-id <bot profile id> [--wallet <0x address>] [--scopes post,react] [--origin ${BOT_GRANT_ORIGIN}]
6529 run waves:bot-device-grant -- --profile-id <bot profile id> --kms-wallet-key <KMS key ARN> --kms-device-key <KMS key ARN> [--write-parameter <SSM parameter ARN>] [--scopes post,react]

KMS keys (how production bots sign): the bot's wallet key (ECC_SECG_P256K1)
signs the grant of its device key (ECC_NIST_EDWARDS25519), both in KMS; no
key leaves KMS. Prints the wallet, device key, grant id and expiry, and the
bot's signer record (all public) on standard output. With --write-parameter
it also stores the record at that SSM parameter, whose name ends with the bot
profile id (the path in WAVES_BOT_SIGNER_PARAMETER_PATH, then the id). AWS
credentials come from the default chain: run it with AWS_PROFILE set to a
role in the bots' account that may sign with the wallet key. Run it again to
renew; it keeps the device key.

Legacy seeds (WAVES_BOT_DEVICE_KEYS): makes a new device key for one of 6529.io's bots and has the bot's wallet sign
its device grant (drops only, 180 days), offline. The wallet must be one of the
bot profile's wallets and have its own key (not a contract wallet). Bots post
and react; they never edit or delete, so those are the default scopes.

With ${WALLET_KEY_ENV} set, that key signs here. Without it, the typed data is
printed for any wallet (eth_signTypedData_v4) and the signature is read from
standard input.

Prints the bot's ${BOT_DEVICE_KEYS_SETTING} entry on standard output: add it to
that JSON object, and store the whole object in the lambdas secret as one JSON
string. It holds the device key. Nothing is written anywhere else. Run it
again before the grant expires.
`;

/** The wallet of a private key, refusing anything else with KEY_REFUSED. */
function walletOfKey(rawKey: string): Wallet {
  const key = rawKey.trim();
  if (!PRIVATE_KEY_PATTERN.test(key)) {
    throw new Error(KEY_REFUSED);
  }
  try {
    return new Wallet(key.startsWith('0x') ? key : `0x${key}`);
  } catch {
    throw new Error(KEY_REFUSED);
  }
}

export interface BotDeviceGrantCliIo {
  readonly env: Record<string, string | undefined>;
  /** Standard output: the entry only. */
  readonly out: (text: string) => void;
  /** Standard error: everything else. */
  readonly info: (text: string) => void;
  readonly readLine: () => Promise<string>;
  readonly now: () => Date;
  readonly newSeed: () => string;
  /** KMS in a region (default credential chain). */
  readonly kms: (region: string) => KmsPort;
  /** SSM in a region (default credential chain). */
  readonly ssm: (region: string) => SsmPort;
}

interface CliOptions {
  readonly profileId: string;
  readonly wallet: string | null;
  readonly scopes: readonly DeviceGrantScope[];
  readonly origin: string;
  readonly kmsWalletKey: string | null;
  readonly kmsDeviceKey: string | null;
  readonly writeParameter: string | null;
}

function parseArgs(args: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (
      !FLAGS.includes(flag) ||
      value === undefined ||
      value.startsWith('--') ||
      values.has(flag)
    ) {
      throw new Error('Invalid arguments; use --help');
    }
    values.set(flag, value);
  }
  const profileId = values.get('--profile-id')?.trim();
  if (!profileId) {
    throw new Error('--profile-id is required; use --help');
  }
  const scopesParam = values.get('--scopes');
  const scopes =
    scopesParam === undefined
      ? BOT_DEFAULT_SCOPES
      : parseDeviceScopesParam(scopesParam);
  if (!scopes) {
    throw new Error(
      '--scopes is a comma separated list of post, edit, delete, react and vote that includes post'
    );
  }
  return {
    profileId,
    wallet: values.get('--wallet')?.toLowerCase() ?? null,
    scopes,
    origin: values.get('--origin') ?? BOT_GRANT_ORIGIN,
    kmsWalletKey: values.get('--kms-wallet-key') ?? null,
    kmsDeviceKey: values.get('--kms-device-key') ?? null,
    writeParameter: values.get('--write-parameter') ?? null
  };
}

/** KMS mode: both keys in KMS, nothing secret in this process. */
async function kmsMain(
  options: CliOptions,
  io: BotDeviceGrantCliIo
): Promise<void> {
  if (io.env[WALLET_KEY_ENV]) {
    throw new Error(
      `${WALLET_KEY_ENV} is not used with --kms-wallet-key; unset it`
    );
  }
  const walletArn = parseKmsKeyArn(options.kmsWalletKey ?? '');
  const deviceArn = parseKmsKeyArn(options.kmsDeviceKey ?? '');
  if (!walletArn || !deviceArn) {
    throw new Error(
      '--kms-wallet-key and --kms-device-key are both KMS key (or alias) ARNs'
    );
  }
  const parameter = options.writeParameter
    ? parseSsmParameterArn(options.writeParameter)
    : null;
  if (options.writeParameter) {
    if (!parameter) {
      throw new Error(
        '--write-parameter is an SSM parameter ARN (arn:aws:ssm:<region>:<account>:parameter/<path>/<profile id>)'
      );
    }
    if (!parameter.name.endsWith(`/${options.profileId}`)) {
      throw new Error(
        "--write-parameter's name must end with /<the bot profile id>: the backend reads the bot from it"
      );
    }
  }
  const wallet = new KmsWallet(io.kms(walletArn.region), walletArn.arn);
  const address = await wallet.address();
  if (options.wallet !== null && options.wallet !== address) {
    throw new Error(
      `--kms-wallet-key is the key of ${address}, not of --wallet`
    );
  }
  const made = await signBotDeviceGrantWithKms({
    wallet,
    deviceKms: io.kms(deviceArn.region),
    deviceKeyArn: deviceArn.arn,
    issuedAt: io.now(),
    scopes: options.scopes,
    origin: options.origin
  });
  io.info(
    [
      `Bot profile ${options.profileId}`,
      `Wallet ${made.wallet}`,
      `Device key ${made.grant.device_key}`,
      `Grant ${made.grantId} (${made.grant.scopes.join(', ')})`,
      `Expires ${formatGrantExpiryDateUtc(made.grant.expires_at)}`,
      ''
    ].join('\n')
  );
  if (parameter) {
    await writeBotSignerRecord(
      io.ssm(parameter.region),
      parameter.name,
      made.record
    );
    io.info(`Stored the signer record at ${parameter.name}\n`);
  } else {
    io.info(
      'The signer record (public) is below; store it with --write-parameter, or at <WAVES_BOT_SIGNER_PARAMETER_PATH>/<bot profile id>:\n'
    );
  }
  io.out(`${JSON.stringify(made.record)}\n`);
}

export async function main(
  args: readonly string[] = process.argv.slice(2),
  io: BotDeviceGrantCliIo = defaultIo()
): Promise<void> {
  if (args.includes('--help')) {
    io.info(USAGE);
    return;
  }
  const options = parseArgs(args);
  if (options.kmsWalletKey || options.kmsDeviceKey || options.writeParameter) {
    await kmsMain(options, io);
    return;
  }
  const walletKey = io.env[WALLET_KEY_ENV];
  const signer = walletKey ? walletOfKey(walletKey) : null;
  const wallet = options.wallet ?? signer?.address.toLowerCase() ?? '';
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) {
    throw new Error(`Give --wallet <0x address>, or set ${WALLET_KEY_ENV}`);
  }
  if (signer && signer.address.toLowerCase() !== wallet) {
    throw new Error(`${WALLET_KEY_ENV} is not the key of --wallet`);
  }
  const issuedAt = io.now();
  const seed = io.newSeed();
  const grant = buildBotDeviceGrant({
    wallet,
    deviceKey: ed25519PublicKeyOf(ed25519PrivateKeyFromSeed(seed)),
    issuedAt,
    scopes: options.scopes,
    origin: options.origin
  });
  const problem = findAppDeviceGrantProblem(
    grant,
    Math.floor(issuedAt.getTime() / 1000)
  );
  if (problem) {
    throw new Error(`The grant is not valid: ${problem}`);
  }
  const message = buildAppDeviceGrantMessage(grant);
  let signature: string;
  if (signer) {
    try {
      signature = await signer.signTypedData(
        APP_DEVICE_GRANT_DOMAIN_V2,
        APP_DEVICE_GRANT_TYPES_V2,
        message
      );
    } catch {
      throw new Error(KEY_REFUSED);
    }
  } else {
    io.info(
      `Sign this typed data with ${wallet} (eth_signTypedData_v4), then paste the signature and press Enter:\n${JSON.stringify(
        botDeviceGrantTypedData(message),
        null,
        2
      )}\n`
    );
    signature = (await io.readLine()).trim();
  }
  signature = signature.toLowerCase();
  if (!recoversToAppGrantWallet(message, signature)) {
    throw new Error(
      `The signature is not ${wallet}'s own; a bot grant needs a wallet with its own key`
    );
  }
  const entry: BotDeviceKeyEntry = {
    device_seed: seed,
    grant_message: serializeAppDeviceGrantMessage(message),
    grant_signature: signature
  };
  io.info(
    [
      `Bot profile ${options.profileId}`,
      `Wallet ${wallet}`,
      `Device key ${grant.device_key}`,
      `Grant ${computeAppDeviceGrantId(message)} (${grant.scopes.join(', ')})`,
      `Expires ${formatGrantExpiryDateUtc(grant.expires_at)}`,
      `Add the line below to ${BOT_DEVICE_KEYS_SETTING}:`,
      ''
    ].join('\n')
  );
  io.out(`${JSON.stringify({ [options.profileId]: entry })}\n`);
}

function defaultIo(): BotDeviceGrantCliIo {
  return {
    env: process.env,
    out: (text) => process.stdout.write(text),
    info: (text) => process.stderr.write(text),
    readLine: () =>
      new Promise((resolve) => {
        const lines = createInterface({ input: process.stdin });
        lines.once('line', (line) => {
          lines.close();
          resolve(line);
        });
        lines.once('close', () => resolve(''));
      }),
    now: () => new Date(),
    newSeed: newEd25519Seed,
    kms: (region) => kmsPortOf(kmsClient(region)),
    ssm: (region) => ssmPortOf(ssmClient(region))
  };
}

/** What the CLI prints for an error: never a message that holds the key. */
export function cliErrorMessage(
  error: unknown,
  env: Record<string, string | undefined>
): string {
  const message =
    error instanceof Error ? error.message : 'The device grant was not made';
  const key = env[WALLET_KEY_ENV]?.trim().replace(/^0x/i, '').toLowerCase();
  return key && key.length >= 16 && message.toLowerCase().includes(key)
    ? 'The device grant was not made'
    : message;
}

if (require.main === module) {
  void main().catch((error) => {
    process.stderr.write(`${cliErrorMessage(error, process.env)}\n`);
    process.exitCode = 1;
  });
}
