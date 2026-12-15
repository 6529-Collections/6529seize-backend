import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ChainGatewayClient,
  chainGatewayConfigFromEnv
} from '@/chain-gateway/chain-gateway.client';
import { BlockListReader, readBlockList } from './block-list-export';
import { IpfsAddPinner } from './ipfs-add-pinner';
import { pinProfileDocs, PinDocsReport } from './pin-profile-docs';
import { ProfileDocHistory, readProfileDocHistory } from './profile-doc-cids';
import { checkProviders, DEFAULT_ROUTING_URL } from './provider-check';
import {
  checkThroughGateways,
  DEFAULT_PUBLIC_GATEWAYS,
  sampleOf
} from './public-gateway-check';

/**
 * Pins the profile documents the chain names, as raw blocks on 6529's
 * IPFS node: every identity's current document and each one replaced in
 * the last 30 days. It reads only the gateway's public routes (the
 * Profile feed and the document store) and writes only through the IPFS
 * add API, then asks public gateways (none of them 6529's) for a sample.
 *
 *   identity-content:pin-docs -- --gateway <url> --ipfs <url> --out <dir>
 *     --block-list <file> [--allow-undecodable]
 *     [--dry-run] [--from <height>] [--limit <n>]
 *     [--verify-sample <n>] [--gateways <url,url>]
 *     [--verify-only <file of CIDs>]
 *     [--providers-peer <peer id>] [--routing <url>]
 *
 * --dry-run reads and checks every document and pins nothing. The run
 * writes cids.txt (the documents asked for), report.json and problems.json
 * to --out. With --providers-peer, the verify step also asks delegated
 * routing (--routing, by default delegated-ipfs.dev) whether that peer
 * provides each sampled CID, and writes providers.json.
 *
 * --block-list is required to read or pin: the list file as
 * exportBlockList writes it (an empty list is a header alone). A CID on it
 * is never read or pinned, and a file with any other line stops the run.
 * Only bytes that decode as a CE ProfileDoc.v1 are pinned;
 * --allow-undecodable also pins other bytes the chain names, never a
 * blocked CID.
 */

export interface Args {
  gateway: string | null;
  ipfs: string | null;
  out: string;
  dryRun: boolean;
  from: number | null;
  limit: number | null;
  verifySample: number;
  gateways: string[];
  verifyOnly: string | null;
  providersPeer: string | null;
  routing: string;
  blockList: string | null;
  allowUndecodable: boolean;
}

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    gateway: null,
    ipfs: null,
    out: '',
    dryRun: false,
    from: null,
    limit: null,
    verifySample: 200,
    gateways: [...DEFAULT_PUBLIC_GATEWAYS],
    verifyOnly: null,
    providersPeer: null,
    routing: DEFAULT_ROUTING_URL,
    blockList: null,
    allowUndecodable: false
  };
  const count = (name: string, value: string | undefined): number => {
    const n = Number(value);
    if (!value || !Number.isSafeInteger(n) || n < 0) {
      throw new Error(`${name} takes a whole number`);
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case '--gateway':
        args.gateway = value;
        i++;
        break;
      case '--ipfs':
        args.ipfs = value;
        i++;
        break;
      case '--out':
        args.out = value;
        i++;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--from':
        args.from = count(flag, value);
        i++;
        break;
      case '--limit':
        args.limit = count(flag, value);
        i++;
        break;
      case '--verify-sample':
        args.verifySample = count(flag, value);
        i++;
        break;
      case '--gateways':
        args.gateways = (value ?? '').split(',').filter(Boolean);
        i++;
        break;
      case '--verify-only':
        args.verifyOnly = value;
        i++;
        break;
      case '--providers-peer':
        args.providersPeer = value || null;
        i++;
        break;
      case '--routing':
        args.routing = value ?? '';
        i++;
        break;
      case '--block-list':
        args.blockList = value || null;
        i++;
        break;
      case '--allow-undecodable':
        args.allowUndecodable = true;
        break;
      default:
        throw new Error(`Unknown argument ${flag}`);
    }
  }
  if (!args.out) throw new Error('--out is required');
  if (!args.verifyOnly && !args.gateway)
    throw new Error('--gateway is required');
  if (!args.verifyOnly && !args.dryRun && !args.ipfs) {
    throw new Error('--ipfs is required unless --dry-run');
  }
  if (!args.verifyOnly && !args.blockList) {
    throw new Error('--block-list is required to read or pin documents');
  }
  return args;
}

function log(text: string) {
  process.stdout.write(`${new Date().toISOString()} ${text}\n`);
}

function writeJson(dir: string, name: string, value: unknown) {
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n');
}

async function verify(args: Args, cids: readonly string[]) {
  const sample = sampleOf(cids, args.verifySample);
  log(
    `verify: ${sample.length} of ${cids.length} through ${args.gateways.join(', ')}`
  );
  const started = Date.now();
  const report = await checkThroughGateways(sample, {
    gateways: args.gateways
  });
  const result = { ...report, ms: Date.now() - started };
  writeJson(args.out, 'verify.json', result);
  if (args.providersPeer) {
    const providers = await checkProviders(sample, {
      peerId: args.providersPeer,
      routingUrl: args.routing
    });
    writeJson(args.out, 'providers.json', providers);
    log(
      `providers: checked ${providers.checked}, listed ${providers.listed}, not listed ${providers.notListed}, failures ${JSON.stringify(providers.failures)}`
    );
  }
  log(
    `verify: checked ${report.checked}, verified ${report.verified}, mismatched ${report.mismatched}, unreachable ${report.unreachable}`
  );
  for (const [gateway, tally] of Object.entries(report.byGateway)) {
    log(
      `  ${gateway}: ok ${tally.ok}, mismatched ${tally.mismatched}, failures ${JSON.stringify(tally.failures)}`
    );
  }
  return result;
}

function summary(report: PinDocsReport) {
  const { problems, ...counts } = report;
  return { ...counts, problemCount: problems.length };
}

/** The block list a run honours; a file it cannot read stops the run. */
export function loadBlockList(file: string): BlockListReader {
  return readBlockList(readFileSync(file, 'utf8'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const blockList = args.blockList ? loadBlockList(args.blockList) : null;
  mkdirSync(args.out, { recursive: true });
  const started = Date.now();
  if (args.verifyOnly) {
    const cids = readFileSync(args.verifyOnly, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    await verify(args, cids);
    return;
  }
  const gateway = new ChainGatewayClient(() =>
    chainGatewayConfigFromEnv({
      CHAIN_GATEWAY_URL: args.gateway ?? '',
      CHAIN_GATEWAY_RETRIES: '5',
      CHAIN_GATEWAY_TIMEOUT_MS: '30000',
      CHAIN_GATEWAY_CACHE_ENTRIES: '64'
    })
  );
  let from = args.from;
  if (from === null) {
    const membership = await gateway.getMembership();
    const start = Number(
      (membership as { import?: { startHeight?: unknown } } | null)?.import
        ?.startHeight
    );
    if (!Number.isSafeInteger(start)) {
      throw new Error(
        'The gateway gives no identity import start; pass --from'
      );
    }
    from = start;
  }
  log(`block list: ${blockList?.rules ?? 0} rules`);
  log(`feed: Profile writes from height ${from}`);
  const history = new ProfileDocHistory();
  const read = await readProfileDocHistory(gateway, from, history);
  const keep = history.toKeep(Date.now());
  log(
    `feed: through ${history.throughHeight} (next ${read.nextHeight}); ${keep.live.length} live documents, ${keep.replaced.length} replaced in the last 30 days, ${keep.expired} replaced earlier`
  );
  let cids = [...keep.live, ...keep.replaced];
  if (args.limit !== null) cids = cids.slice(0, args.limit);
  writeFileSync(join(args.out, 'cids.txt'), cids.join('\n') + '\n');
  const pinner = args.dryRun
    ? null
    : new IpfsAddPinner({ endpoint: args.ipfs ?? '' });
  log(`${args.dryRun ? 'dry run' : 'pin'}: ${cids.length} documents`);
  const report = await pinProfileDocs(cids, {
    source: { get: (cid) => gateway.getDocument(cid) },
    pinner,
    isBlocked: (cid) => blockList?.isBlocked(cid) ?? true,
    allowUndecodable: args.allowUndecodable,
    onProgress: (progress) =>
      log(
        `progress: fetched ${progress.fetched}, pinned ${progress.pinned}, problems ${progress.problems.length}`
      )
  });
  writeJson(args.out, 'problems.json', report.problems);
  const result = {
    dryRun: args.dryRun,
    from,
    throughHeight: history.throughHeight,
    nextHeight: read.nextHeight,
    live: keep.live.length,
    replacedKept: keep.replaced.length,
    replacedExpired: keep.expired,
    blockListRules: blockList?.rules ?? 0,
    allowUndecodable: args.allowUndecodable,
    requests: pinner?.requestCount ?? 0,
    ...summary(report),
    ms: Date.now() - started
  };
  writeJson(args.out, 'report.json', result);
  log(`done: ${JSON.stringify(result)}`);
  const notPinned = new Set(report.problems.map((problem) => problem.cid));
  const pinned = cids.filter((cid) => !notPinned.has(cid));
  if (args.verifySample > 0 && pinned.length > 0) await verify(args, pinned);
  log(`total ${Math.round((Date.now() - started) / 1000)} s`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
    );
    process.exitCode = 1;
  });
}
