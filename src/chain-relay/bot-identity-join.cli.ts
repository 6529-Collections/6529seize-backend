import { createInterface } from 'node:readline';
import {
  ChainGatewayClient,
  chainGatewayConfigFromEnv
} from '@/chain-gateway/chain-gateway.client';
import {
  kmsClient,
  KmsPort,
  kmsPortOf,
  KmsWallet,
  parseKmsKeyArn
} from '@/kms/kms-keys';
import {
  BotIdentity,
  BotIdentityJoinIo,
  runBotIdentityJoin
} from './bot-identity-join';

const DEFAULT_API = 'https://api.6529.io/api';
const DEFAULT_GATEWAY = 'https://gateway.6529.io';
const VALUE_FLAGS = ['--kms-wallet-key', '--handle', '--api', '--gateway'];

const USAGE = `6529 run waves:bot-identity-join -- --kms-wallet-key <KMS key ARN> --handle <bot handle> [--api ${DEFAULT_API}] [--gateway ${DEFAULT_GATEWAY}] [--yes]

Signs a bot's held identity join with the bot's KMS wallet key, as the joining
wallet (role 4). First, someone holding a wallet of the bot's identity adds the
KMS wallet on 6529.io/network/identity and signs (role 0); the join is then
held for the second signature. This signs in to the 6529.io API as the KMS
wallet, finds that join, checks it (the bot's identity by handle on the
gateway, a wallet of that identity signed first, this wallet joins, its typed
data hashes to the txId), shows it, asks you to type yes (or takes --yes),
signs its txId with KMS, and waits until it is final.

AWS credentials come from the default chain: run it with AWS_PROFILE set to a
role in the bots' account that may sign with the wallet key. Nothing secret is
printed.
`;

export interface BotIdentityJoinCliIo extends Omit<
  BotIdentityJoinIo,
  'identityByHandle'
> {
  readonly kms: (region: string) => KmsPort;
  readonly identityByHandle: (
    gateway: string,
    handle: string
  ) => Promise<BotIdentity | null>;
}

interface CliOptions {
  readonly walletKey: string;
  readonly handle: string;
  readonly api: string;
  readonly gateway: string;
  readonly yes: boolean;
}

/** https, or http on this machine (a local API). */
function serviceUrl(text: string, flag: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${flag} is not a URL`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${flag} must be an https URL without credentials or query`
    );
  }
  return url.toString().replace(/\/+$/, '');
}

export function parseArgs(args: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  let yes = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--yes' && !yes) {
      yes = true;
      continue;
    }
    const value = args[index + 1];
    if (
      !VALUE_FLAGS.includes(flag) ||
      value === undefined ||
      value.startsWith('--') ||
      values.has(flag)
    ) {
      throw new Error('Invalid arguments; use --help');
    }
    values.set(flag, value);
    index++;
  }
  const walletKey = values.get('--kms-wallet-key')?.trim();
  const handle = values.get('--handle')?.trim().replace(/^@/, '');
  if (!walletKey || !handle) {
    throw new Error('--kms-wallet-key and --handle are required; use --help');
  }
  return {
    walletKey,
    handle,
    api: serviceUrl(values.get('--api') ?? DEFAULT_API, '--api'),
    gateway: serviceUrl(
      values.get('--gateway') ?? DEFAULT_GATEWAY,
      '--gateway'
    ),
    yes
  };
}

export async function main(
  args: readonly string[] = process.argv.slice(2),
  io: BotIdentityJoinCliIo = defaultIo()
): Promise<void> {
  if (args.includes('--help')) {
    io.info(USAGE);
    return;
  }
  const options = parseArgs(args);
  const keyArn = parseKmsKeyArn(options.walletKey);
  if (!keyArn) {
    throw new Error('--kms-wallet-key is a KMS key (or alias) ARN');
  }
  const state = await runBotIdentityJoin(
    {
      wallet: new KmsWallet(io.kms(keyArn.region), keyArn.arn),
      handle: options.handle,
      api: options.api,
      yes: options.yes
    },
    {
      ...io,
      identityByHandle: (handle) => io.identityByHandle(options.gateway, handle)
    }
  );
  if (state.final && state.status !== 'SUBMITTED') {
    throw new Error(`The join did not land: ${state.status}`);
  }
}

function defaultIo(): BotIdentityJoinCliIo {
  return {
    kms: (region) => kmsPortOf(kmsClient(region)),
    identityByHandle: async (gateway, handle) =>
      new ChainGatewayClient(() =>
        chainGatewayConfigFromEnv({ CHAIN_GATEWAY_URL: gateway })
      ).getIdentityByHandle(handle),
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      return { status: response.status, json: () => response.json() };
    },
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
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
}

if (require.main === module) {
  void main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'The join was not signed'}\n`
    );
    process.exitCode = 1;
  });
}
