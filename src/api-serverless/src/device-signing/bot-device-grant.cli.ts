import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { Wallet } from 'ethers';
import { kmsClient, KmsPort, kmsPortOf, parseKmsKeyArn } from '@/kms/kms-keys';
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
  botSignerRecordOf,
  buildKmsBotGrant,
  parseSsmParameterArn,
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
  '--kms-device-key',
  '--write-parameter',
  '--typed-data-out',
  '--signature',
  '--issued-at'
];
const KMS_ONLY_FLAGS = [
  '--write-parameter',
  '--typed-data-out',
  '--signature',
  '--issued-at'
];
const PRIVATE_KEY_PATTERN = /^(0x)?[0-9a-fA-F]{64}$/;
// Every failure with the wallet key says only this: the library's own
// errors repeat the key.
const KEY_REFUSED = `${WALLET_KEY_ENV} is not a private key (64 hex digits)`;
/** How far ahead of this machine's clock --issued-at may be. */
const ISSUED_AT_SKEW_SECONDS = 10 * 60;

const USAGE = `6529 run waves:bot-device-grant -- --profile-id <bot profile id> --kms-device-key <KMS key ARN> --wallet <0x bot wallet> [--typed-data-out <file>] [--write-parameter <SSM parameter ARN>]
6529 run waves:bot-device-grant -- --profile-id <bot profile id> --kms-device-key <KMS key ARN> --wallet <0x bot wallet> --issued-at <unix seconds> --signature <0x...> [--write-parameter <SSM parameter ARN>]
6529 run waves:bot-device-grant -- --profile-id <bot profile id> [--wallet <0x address>] [--scopes post,react] [--origin ${BOT_GRANT_ORIGIN}]

KMS device key (how production bots sign): the bot's device key is an
ECC_NIST_EDWARDS25519 key in KMS, read here by its public key; the grant is
the bot grant (post and react, origin ${BOT_GRANT_ORIGIN}, 180 days) and the
bot's existing wallet signs it in its own wallet app (eth_signTypedData_v4).
- Without --signature, the typed data is printed and the signature read from
  standard input; with --typed-data-out it is written to that file instead and
  the command stops, printing the --issued-at to finish with later.
- With --issued-at and --signature (the holder's signature of that typed data),
  the same grant is rebuilt and the record finished.
Prints the bot's signer record (public) on standard output. With
--write-parameter it also stores it at that SSM parameter, whose name ends with
the bot profile id (WAVES_BOT_SIGNER_PARAMETER_PATH, then the id). AWS
credentials come from the default chain (a role in the bots' account that may
read the device key's public key and write the record). Run it again to renew;
it keeps the device key.

Legacy seeds (WAVES_BOT_DEVICE_KEYS, local development): makes a new device key
for one of 6529.io's bots and has the bot's wallet sign its device grant
(drops only, 180 days), offline. The wallet must be one of the bot profile's
wallets and have its own key (not a contract wallet). Bots post and react;
they never edit or delete, so those are the default scopes.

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
  readonly writeFile: (path: string, text: string) => void;
  /** The account of the default credential chain (STS GetCallerIdentity). */
  readonly callerAccount: (region: string) => Promise<string>;
}

interface CliOptions {
  readonly profileId: string;
  readonly wallet: string | null;
  readonly scopes: readonly DeviceGrantScope[];
  readonly origin: string;
  readonly values: ReadonlyMap<string, string>;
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
    values
  };
}

function parseIssuedAt(text: string | undefined, now: Date): Date {
  if (text === undefined) {
    return now;
  }
  const seconds = Number(text);
  if (
    !/^\d+$/.test(text) ||
    !Number.isSafeInteger(seconds) ||
    seconds > Math.floor(now.getTime() / 1000) + ISSUED_AT_SKEW_SECONDS
  ) {
    throw new Error(
      '--issued-at is the unix time in seconds the first run printed'
    );
  }
  return new Date(seconds * 1000);
}

function kmsParameterOf(options: CliOptions) {
  const raw = options.values.get('--write-parameter');
  if (raw === undefined) {
    return null;
  }
  const parameter = parseSsmParameterArn(raw);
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
  return parameter;
}

/**
 * KMS mode: the device key in KMS, the grant signed by the bot's existing
 * wallet in its own wallet app. Nothing secret is in this process.
 */
async function kmsMain(
  options: CliOptions,
  io: BotDeviceGrantCliIo
): Promise<void> {
  if (io.env[WALLET_KEY_ENV]) {
    throw new Error(
      `${WALLET_KEY_ENV} is not used with --kms-device-key: the wallet signs in its own app; unset it`
    );
  }
  if (options.values.has('--scopes') || options.values.has('--origin')) {
    throw new Error(
      `--kms-device-key grants are always ${BOT_DEFAULT_SCOPES.join(',')} from ${BOT_GRANT_ORIGIN}; drop --scopes and --origin`
    );
  }
  const deviceArn = parseKmsKeyArn(
    options.values.get('--kms-device-key') ?? ''
  );
  if (!deviceArn) {
    throw new Error(
      '--kms-device-key is a KMS key ARN (arn:aws:kms:<region>:<account>:key/<id>, not an alias)'
    );
  }
  if (!options.wallet || !/^0x[0-9a-f]{40}$/.test(options.wallet)) {
    throw new Error("--wallet <0x address>: the bot's wallet that signs");
  }
  const signature = options.values.get('--signature');
  const issuedAtText = options.values.get('--issued-at');
  if (signature !== undefined && issuedAtText === undefined) {
    throw new Error(
      '--signature needs the --issued-at of the typed data that was signed'
    );
  }
  const typedDataOut = options.values.get('--typed-data-out');
  if (typedDataOut !== undefined && signature !== undefined) {
    throw new Error('Give --typed-data-out or --signature, not both');
  }
  const parameter = kmsParameterOf(options);
  if (parameter && parameter.account !== deviceArn.account) {
    throw new Error(
      `--write-parameter is in account ${parameter.account} but --kms-device-key in ${deviceArn.account}; the signer takes device keys of its own account only`
    );
  }
  const now = io.now();
  const built = await buildKmsBotGrant({
    deviceKms: io.kms(deviceArn.region),
    deviceKeyArn: deviceArn.arn,
    wallet: options.wallet,
    issuedAt: parseIssuedAt(issuedAtText, now),
    nowSeconds: Math.floor(now.getTime() / 1000)
  });
  io.info(
    [
      `Bot profile ${options.profileId}`,
      `Wallet ${built.grant.wallet}`,
      `Device key ${built.grant.device_key}`,
      `Grant ${built.grantId} (${built.grant.scopes.join(', ')})`,
      `Issued at ${built.grant.issued_at} (--issued-at)`,
      `Expires ${formatGrantExpiryDateUtc(built.grant.expires_at)}`,
      ''
    ].join('\n')
  );
  const typedDataJson = JSON.stringify(built.typedData, null, 2);
  let signed = signature;
  if (signed === undefined) {
    if (typedDataOut !== undefined) {
      io.writeFile(typedDataOut, `${typedDataJson}\n`);
      io.info(
        `Wrote the typed data to ${typedDataOut}. Have ${built.grant.wallet} sign it (eth_signTypedData_v4), then run again with --issued-at ${built.grant.issued_at} --signature <signature>.\n`
      );
      return;
    }
    io.info(
      `Sign this typed data with ${built.grant.wallet} (eth_signTypedData_v4), then paste the signature and press Enter:\n${typedDataJson}\n`
    );
    signed = await io.readLine();
  }
  const record = botSignerRecordOf(built, signed);
  if (parameter) {
    // PutParameter writes to the credentials' account, whatever the ARN says.
    const account = await io.callerAccount(parameter.region);
    if (account !== parameter.account) {
      throw new Error(
        `The AWS credentials are of account ${account}, not of --write-parameter's ${parameter.account}; nothing was written`
      );
    }
    await writeBotSignerRecord(
      io.ssm(parameter.region),
      parameter.name,
      record
    );
    io.info(`Stored the signer record at ${parameter.name}\n`);
  } else {
    io.info(
      'The signer record (public) is below; store it with --write-parameter, or at <WAVES_BOT_SIGNER_PARAMETER_PATH>/<bot profile id>:\n'
    );
  }
  io.out(`${JSON.stringify(record)}\n`);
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
  if (options.values.has('--kms-device-key')) {
    await kmsMain(options, io);
    return;
  }
  if (KMS_ONLY_FLAGS.some((flag) => options.values.has(flag))) {
    throw new Error(`${KMS_ONLY_FLAGS.join(', ')} need --kms-device-key`);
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

/** Writes a file that must not exist yet: never replaces one. */
export function writeNewFile(path: string, text: string): void {
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'EEXIST') {
      throw new Error(
        `${path} exists already; give --typed-data-out a new file`
      );
    }
    throw error;
  }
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
    ssm: (region) => ssmPortOf(ssmClient(region)),
    writeFile: writeNewFile,
    callerAccount: async (region) => {
      const { Account } = await new STSClient({ region }).send(
        new GetCallerIdentityCommand({})
      );
      if (!Account) {
        throw new Error('STS returned no account for the AWS credentials');
      }
      return Account;
    }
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
