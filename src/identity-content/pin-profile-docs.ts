import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import { decodeProfileDoc } from '@/identity-chain-mirror/profile-doc';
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
  /** Fetched but not readable as a profile document (still pinned). */
  undecodable: number;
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

type FetchProblem = 'missing' | 'tooLarge' | 'mismatched' | 'failed';

/** Why a document was not pinned. */
export type PinProblemKind = FetchProblem | 'notRawCid' | 'refused';

type Fetched =
  | { readonly cid: string; readonly bytes: Buffer }
  | {
      readonly cid: string;
      readonly problem: FetchProblem;
      readonly reason: string;
    };

function countNamedInside(bytes: Buffer, report: PinDocsReport): boolean {
  let fields: Record<string, string>;
  try {
    fields = decodeProfileDoc(bytes);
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

async function fetchDoc(source: DocBytesSource, cid: string): Promise<Fetched> {
  try {
    const bytes = await source.get(cid);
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
  } else {
    report[outcome.status]++;
    report.problems.push({
      cid: outcome.cid,
      kind: outcome.status,
      reason: outcome.reason
    });
  }
}

/**
 * Pins profile documents' exact bytes as raw blocks: each is read from the
 * store (checked against its CID), bounded to 512 KiB, and added to IPFS
 * under the same CID. A CID on the block list is left out; a CID that
 * isn't raw sha2-256 can't be one block and is left out. A document that
 * doesn't decode is still pinned: the chain names those exact bytes, and
 * each reader decides what it shows. The raw CIDs a document names are
 * counted, not pinned.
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
    const fetched = await mapLimit(group, options.concurrency ?? 16, (cid) =>
      fetchDoc(options.source, cid)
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
      if (!countNamedInside(item.bytes, report)) report.undecodable++;
      blocks.push({ cid: item.cid, bytes: item.bytes });
    }
    if (options.pinner) {
      for (const outcome of await options.pinner.pin(blocks)) {
        countOutcome(outcome, report);
      }
    }
    options.onProgress?.(report);
  }
  return report;
}
