import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import {
  decodeCeProfileDoc,
  decodeProfileDoc
} from '@/identity-chain-mirror/profile-doc';
import { IpfsAddPinner, PinOutcome, RawBlock } from './ipfs-add-pinner';
import { MAX_PROFILE_DOC_BYTES, rawCidText } from './raw-cid';

/**
 * Where a document's bytes come from: the bytes, checked against the CID,
 * or null when the store holds none. Throws a ChainGatewayError with code
 * `cid_mismatch` for bytes that don't match.
 */
export interface DocBytesSource {
  get(cid: string): Promise<Buffer | null>;
}

/** The keys of a profile document that can name other content by CID. */
export const CID_KEYS = [
  'avatar',
  'banner1',
  'banner2',
  'cms.archive',
  'cms.primary.package',
  'cms.primary.publication'
] as const;

export interface PinDocsReport {
  /** Documents asked for. */
  asked: number;
  /** Left out: on the block list. */
  blocked: number;
  /** Bytes found and matching their CID. */
  fetched: number;
  /** The store holds none. */
  missing: number;
  /** The store's bytes don't match the CID. */
  mismatched: number;
  /** Over a document's 512 KiB. */
  tooLarge: number;
  /**
   * Fetched but not readable as a profile document: still pinned, unless
   * `strictDocs` refuses it.
   */
  undecodable: number;
  /** Not fetched or not added before the deadline; not a try. */
  deferred: number;
  /** Not a raw sha2-256 CID, so not one block. */
  notRawCid: number;
  pinned: number;
  /** Refused by the pinner before sending. */
  refused: number;
  /** Fetch or add failed. */
  failed: number;
  /** Raw CIDs the fetched documents name, by key (not pinned here). */
  namedInside: Record<string, number>;
  /** Each document not pinned, with why. */
  problems: { cid: string; kind: PinProblemKind; reason: string }[];
}

export function emptyReport(): PinDocsReport {
  return {
    asked: 0,
    blocked: 0,
    fetched: 0,
    missing: 0,
    mismatched: 0,
    tooLarge: 0,
    undecodable: 0,
    deferred: 0,
    notRawCid: 0,
    pinned: 0,
    refused: 0,
    failed: 0,
    namedInside: {},
    problems: []
  };
}

export interface PinDocsOptions {
  readonly source: DocBytesSource;
  /** Null for a dry run: fetch and check, pin nothing. */
  readonly pinner: Pick<IpfsAddPinner, 'pin'> | null;
  readonly isBlocked?: (cid: string) => boolean;
  /** Parallel reads of the store. */
  readonly concurrency?: number;
  /** Documents fetched, then pinned, per group, so a stop loses little. */
  readonly groupSize?: number;
  readonly onProgress?: (report: PinDocsReport) => void;
  /**
   * Pin only bytes that decode strictly as a CE ProfileDoc.v1; anything
   * else is refused as `undecodable`. For content the chain names without
   * 6529 having built it.
   */
  readonly strictDocs?: boolean;
  /** No fetch is started, or waited for, at or past this time. */
  readonly fetchUntilMs?: number;
  /** No add is sent, waited for or asked again past this time. */
  readonly addUntilMs?: number;
  readonly now?: () => number;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker)
  );
  return results;
}

type FetchProblem =
  | 'missing'
  | 'tooLarge'
  | 'mismatched'
  | 'failed'
  | 'deferred';

/**
 * Why a document was not pinned. `deferred`: out of time, not tried;
 * `unavailable`: the whole add failed, so the node, not the document, is
 * the likely cause.
 */
export type PinProblemKind =
  | FetchProblem
  | 'notRawCid'
  | 'refused'
  | 'undecodable'
  | 'unavailable';

type Fetched =
  | { readonly cid: string; readonly bytes: Buffer }
  | {
      readonly cid: string;
      readonly problem: FetchProblem;
      readonly reason: string;
    };

function countNamedInside(
  bytes: Buffer,
  report: PinDocsReport,
  strict: boolean
): boolean {
  let fields: Record<string, string>;
  try {
    fields = strict ? decodeCeProfileDoc(bytes) : decodeProfileDoc(bytes);
  } catch {
    return false;
  }
  for (const key of CID_KEYS) {
    const value = fields[key];
    if (value !== undefined && rawCidText(value) !== null) {
      report.namedInside[key] = (report.namedInside[key] ?? 0) + 1;
    }
  }
  return true;
}

const DEFERRED = Symbol('deferred');

/** The promise's value, or DEFERRED if it isn't settled by `untilMs`. */
async function by<T>(
  promise: Promise<T>,
  untilMs: number | undefined,
  now: () => number
): Promise<T | typeof DEFERRED> {
  if (untilMs === undefined) return promise;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof DEFERRED>((resolve) => {
    timer = setTimeout(() => resolve(DEFERRED), Math.max(0, untilMs - now()));
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDoc(
  source: DocBytesSource,
  cid: string,
  untilMs: number | undefined,
  now: () => number
): Promise<Fetched> {
  if (untilMs !== undefined && now() >= untilMs) {
    return { cid, problem: 'deferred', reason: 'no time left to fetch' };
  }
  try {
    const bytes = await by(source.get(cid), untilMs, now);
    if (bytes === DEFERRED) {
      return { cid, problem: 'deferred', reason: 'the fetch ran out of time' };
    }
    if (bytes === null) {
      return { cid, problem: 'missing', reason: 'the store holds none' };
    }
    if (bytes.length > MAX_PROFILE_DOC_BYTES) {
      return {
        cid,
        problem: 'tooLarge',
        reason: `${bytes.length} bytes, over ${MAX_PROFILE_DOC_BYTES}`
      };
    }
    return { cid, bytes };
  } catch (error) {
    if (error instanceof ChainGatewayError && error.code === 'cid_mismatch') {
      return { cid, problem: 'mismatched', reason: error.message };
    }
    return {
      cid,
      problem: 'failed',
      reason: `fetch: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

function countOutcome(outcome: PinOutcome, report: PinDocsReport) {
  if (outcome.status === 'pinned') {
    report.pinned++;
    return;
  }
  let kind: PinProblemKind = outcome.status;
  if (outcome.status === 'failed' && outcome.batch === 'no_time') {
    kind = 'deferred';
    report.deferred++;
  } else {
    if (outcome.status === 'failed' && outcome.batch === 'failed') {
      kind = 'unavailable';
    }
    report[outcome.status]++;
  }
  report.problems.push({ cid: outcome.cid, kind, reason: outcome.reason });
}

/**
 * Pins profile documents' exact bytes as raw blocks: each is read from the
 * store (checked against its CID), bounded to 512 KiB, and added to IPFS
 * under the same CID. A CID on the block list is left out; a CID that
 * isn't raw sha2-256 can't be one block and is left out. Without
 * `strictDocs`, a document that doesn't decode is still pinned (for
 * documents 6529 built); with it, only bytes that decode as a CE
 * ProfileDoc.v1 are pinned. The raw CIDs a document names are counted,
 * not pinned.
 */
export async function pinProfileDocs(
  cids: readonly string[],
  options: PinDocsOptions
): Promise<PinDocsReport> {
  const report = emptyReport();
  const groupSize = options.groupSize ?? 2_000;
  const wanted: string[] = [];
  // One CID in two forms (the chain's hex, base32 text) is asked once.
  const seen = new Set<string>();
  for (const cid of cids) {
    const text = rawCidText(cid);
    if (seen.has(text ?? cid)) continue;
    seen.add(text ?? cid);
    report.asked++;
    if (text === null) {
      report.notRawCid++;
      report.problems.push({
        cid,
        kind: 'notRawCid',
        reason: 'not a raw sha2-256 CID'
      });
    } else if (options.isBlocked?.(text)) {
      report.blocked++;
    } else {
      wanted.push(text);
    }
  }
  for (let start = 0; start < wanted.length; start += groupSize) {
    const group = wanted.slice(start, start + groupSize);
    const now = options.now ?? Date.now;
    const fetched = await mapLimit(group, options.concurrency ?? 16, (cid) =>
      fetchDoc(options.source, cid, options.fetchUntilMs, now)
    );
    const blocks: RawBlock[] = [];
    for (const item of fetched) {
      if ('problem' in item) {
        report[item.problem]++;
        report.problems.push({
          cid: item.cid,
          kind: item.problem,
          reason: item.reason
        });
        continue;
      }
      report.fetched++;
      const strict = options.strictDocs === true;
      if (!countNamedInside(item.bytes, report, strict)) {
        report.undecodable++;
        if (strict) {
          report.problems.push({
            cid: item.cid,
            kind: 'undecodable',
            reason: 'not a CE ProfileDoc.v1'
          });
          continue;
        }
      }
      blocks.push({ cid: item.cid, bytes: item.bytes });
    }
    if (options.pinner && blocks.length) {
      const outcomes = await options.pinner.pin(
        blocks,
        undefined,
        options.addUntilMs
      );
      for (const outcome of outcomes) {
        countOutcome(outcome, report);
      }
    }
    options.onProgress?.(report);
  }
  return report;
}
