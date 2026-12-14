import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  IDENTITIES_TABLE,
  XTDH_GRANT_TOKENS_TABLE,
  XTDH_GRANTS_TABLE,
  XTDH_STATS_META_TABLE,
  XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX
} from '@/constants';
import { XTdhGrantTokenMode } from '@/entities/IXTdhGrant';

/**
 * xTDH ends on 14 December 2026. From 11 December up to the day it ends,
 * the daily dump writes one dated file of every xTDH grant, so the grants
 * stay public after the xTDH tables go. The file is public at the media
 * host, under the same db-dumps/ prefix as the table dumps.
 *
 * The grant columns are read live when the file is written. The xTDH
 * columns come from the xTDH stats in force: the last stats rebuild
 * activated, normally the nightly run that follows the TDH loop. A partial
 * rebuild can activate in between, and then the file carries that one.
 * xtdh_stats_activated_at says when the stats in force were activated.
 */
export const XTDH_GRANTS_FILE_FIRST_DAY = '2026-12-11';
export const XTDH_GRANTS_FILE_LAST_DAY = '2026-12-14';

export const XTDH_GRANTS_FILE_COLUMNS = [
  'grant_id',
  'grantor_handle',
  'grantor_primary_wallet',
  'target_chain',
  'target_contract',
  'token_mode',
  'token_ids',
  'rate',
  'valid_from',
  'valid_to',
  'status',
  'is_irrevocable',
  'created_at',
  'xtdh_total',
  'xtdh_rate_daily',
  'xtdh_stats_activated_at'
] as const;

export interface XTdhGrantsFileDb {
  execute<T = any>(sql: string, params?: Record<string, any>): Promise<T[]>;
}

export interface XTdhGrantsFileS3 {
  send(command: PutObjectCommand | HeadObjectCommand): Promise<unknown>;
}

/**
 * The xTDH stats in force weren't activated on the current UTC day, so
 * today's file can't be written yet.
 */
export class XTdhGrantsStatsNotToday extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XTdhGrantsStatsNotToday';
    // Keeps instanceof working when the build targets ES5.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

interface GrantRow {
  readonly grant_id: string;
  readonly grantor_handle: string | null;
  readonly grantor_primary_wallet: string | null;
  readonly target_chain: number | string;
  readonly target_contract: string;
  readonly token_mode: string;
  readonly tokenset_id: string | null;
  readonly rate: number | string;
  readonly valid_from: number | string | null;
  readonly valid_to: number | string | null;
  readonly status: string;
  readonly is_irrevocable: boolean | number | string;
  readonly created_at: number | string;
  readonly xtdh_total: number | string | null;
  readonly xtdh_rate_daily: number | string | null;
}

interface TokenRow {
  readonly tokenset_id: string;
  readonly token_id: string;
}

type XTdhGrantsFileColumn = (typeof XTDH_GRANTS_FILE_COLUMNS)[number];

interface StatsInForce {
  readonly slot: 'a' | 'b';
  readonly activatedAt: string;
}

export function xTdhGrantsFileKey(nodeEnv: string, day: string): string {
  return `db-dumps/${nodeEnv}/xtdh-grants-${day}.csv`;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// Date's range: a millisecond time beyond it has no ISO form.
const MAX_DATE_MS = 8.64e15;

// An ISO UTC time, or the raw milliseconds when they are out of Date's
// range, so one odd end time can't stop the file.
function isoOrRaw(ms: number | string | null): string {
  if (ms === null) {
    return '';
  }
  const value = Number(ms);
  return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS
    ? new Date(value).toISOString()
    : String(ms);
}

const PLAIN_UTC = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

// A MySQL DATETIME in UTC as ISO time. The query gives plain UTC text
// ('YYYY-MM-DD HH:MM:SS'). A Date, or ISO text with a Z, as another
// executor could give it, reads the same. Any other value is written as it
// is, so one odd value can't stop the file.
function datetimeIso(value: Date | string): string {
  let ms = NaN;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (PLAIN_UTC.test(value)) {
    ms = Date.parse(`${value.replace(' ', 'T')}Z`);
  } else if (ISO_UTC.test(value)) {
    ms = Date.parse(value);
  }
  return Number.isNaN(ms) ? String(value) : new Date(ms).toISOString();
}

const isTrue = (value: boolean | number | string): boolean =>
  value === true || Number(value) === 1;

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function csvLine(cells: readonly string[]): string {
  return cells.map(csvCell).join(',');
}

// Token ids are unsigned integers read as decimal text, so the largest keep
// every digit. Of two ids, the shorter is the smaller.
const byTokenId = (a: string, b: string): number =>
  a.length - b.length || (a < b ? -1 : Number(a > b));

function tokenIdsBySet(tokens: readonly TokenRow[]): Map<string, string> {
  const bySet = new Map<string, string[]>();
  for (const { tokenset_id, token_id } of tokens) {
    const ids = bySet.get(tokenset_id) ?? [];
    ids.push(String(token_id));
    bySet.set(tokenset_id, ids);
  }
  const joined = new Map<string, string>();
  bySet.forEach((ids, set) => joined.set(set, ids.sort(byTokenId).join(' ')));
  return joined;
}

function grantLine(
  row: GrantRow,
  tokenIds: Map<string, string>,
  stats: StatsInForce
): string {
  const isInclude = row.token_mode === XTdhGrantTokenMode.INCLUDE;
  // Each cell by its column's name, so no column takes its neighbour's
  // value.
  const cells: Record<XTdhGrantsFileColumn, string> = {
    grant_id: row.grant_id,
    grantor_handle: row.grantor_handle ?? '',
    grantor_primary_wallet: (row.grantor_primary_wallet ?? '').toLowerCase(),
    target_chain: String(row.target_chain),
    target_contract: row.target_contract.toLowerCase(),
    token_mode: row.token_mode,
    token_ids:
      isInclude && row.tokenset_id ? (tokenIds.get(row.tokenset_id) ?? '') : '',
    rate: String(Number(row.rate)),
    valid_from: isoOrRaw(row.valid_from),
    valid_to: isoOrRaw(row.valid_to),
    status: row.status,
    is_irrevocable: String(isTrue(row.is_irrevocable)),
    created_at: isoOrRaw(row.created_at),
    xtdh_total: String(Number(row.xtdh_total ?? 0)),
    xtdh_rate_daily: String(Number(row.xtdh_rate_daily ?? 0)),
    xtdh_stats_activated_at: stats.activatedAt
  };
  return csvLine(XTDH_GRANTS_FILE_COLUMNS.map((column) => cells[column]));
}

// as_of_midnight_ms is the UTC midnight before the stats were activated,
// stamped at activation. A rebuild that starts before midnight and is
// activated after it carries the earlier day's xTDH under the later day.
// That window is the length of one rebuild, and is accepted for these
// days. So the check proves only that the stats in force were activated
// on the current UTC day.
async function readStatsInForce(
  db: XTdhGrantsFileDb,
  today: string
): Promise<StatsInForce> {
  // date_format gives the activation time as plain UTC text whatever the
  // executor, since a driver can otherwise turn a DATETIME into a Date.
  const [meta] = await db.execute<{
    active_slot: string;
    as_of_midnight_ms: number | string;
    last_updated_at: Date | string;
  }>(
    `select active_slot,
            as_of_midnight_ms,
            date_format(last_updated_at, '%Y-%m-%d %H:%i:%s') as last_updated_at
     from ${XTDH_STATS_META_TABLE}
     where id = 1`
  );
  if (!meta) {
    throw new Error(
      `xTDH grants file for ${today} not written: ${XTDH_STATS_META_TABLE} has no row`
    );
  }
  const activatedDay = utcDay(Number(meta.as_of_midnight_ms));
  if (activatedDay !== today) {
    throw new XTdhGrantsStatsNotToday(
      `xTDH grants file for ${today} not written: the xTDH stats in force were activated on ${activatedDay}`
    );
  }
  if (meta.active_slot !== 'a' && meta.active_slot !== 'b') {
    throw new Error(
      `xTDH grants file for ${today} not written: unknown stats slot ${meta.active_slot}`
    );
  }
  return {
    slot: meta.active_slot,
    activatedAt: datetimeIso(meta.last_updated_at)
  };
}

export interface XTdhGrantsFileArgs {
  readonly db: XTdhGrantsFileDb;
  readonly s3: XTdhGrantsFileS3;
  readonly bucket: string | undefined;
  readonly nodeEnv: string | undefined;
  readonly now: Date;
}

interface FileTarget {
  readonly today: string;
  readonly bucket: string;
  readonly key: string;
}

/** True on a UTC day from 11 to 14 December 2026, the days with a file. */
export function isXTdhGrantsFileDay(now: Date): boolean {
  const today = utcDay(now.getTime());
  return (
    today >= XTDH_GRANTS_FILE_FIRST_DAY && today <= XTDH_GRANTS_FILE_LAST_DAY
  );
}

// Today's file, or null outside 11 to 14 December. Throws without a bucket
// or NODE_ENV.
function fileTarget({
  bucket,
  nodeEnv,
  now
}: XTdhGrantsFileArgs): FileTarget | null {
  if (!isXTdhGrantsFileDay(now)) {
    return null;
  }
  const today = utcDay(now.getTime());
  if (!bucket || !nodeEnv) {
    throw new Error(
      `xTDH grants file for ${today} not written: the bucket or NODE_ENV is unset`
    );
  }
  return { today, bucket, key: xTdhGrantsFileKey(nodeEnv, today) };
}

function putFile(target: FileTarget, body: string, onlyIfMissing: boolean) {
  return new PutObjectCommand({
    Bucket: target.bucket,
    Key: target.key,
    Body: body,
    ContentType: 'text/csv',
    ...(onlyIfMissing ? { IfNoneMatch: '*' } : {})
  });
}

/**
 * Writes the day's file and returns its key, or returns null outside 11 to
 * 14 December. Times are ISO UTC, apart from a time beyond Date's range,
 * which is written as its raw milliseconds, and an unreadable activation
 * time, which is written as it is. Throws, and writes nothing,
 * when the xTDH stats in force weren't activated on the current UTC day.
 * So a day with no stats rebuild yet doesn't publish the day before's
 * xTDH under today's date.
 */
export async function writeXTdhGrantsFile(
  args: XTdhGrantsFileArgs
): Promise<string | null> {
  const target = fileTarget(args);
  if (!target) {
    return null;
  }
  const body = await fileBody(args.db, target.today);
  await args.s3.send(putFile(target, body, false));
  return target.key;
}

/** What a retry did: wrote today's file, or why it didn't. */
export type XTdhGrantsFileRetry =
  | { readonly written: string }
  | { readonly skipped: string };

/**
 * The retry after the daily dump: writes today's file only when it isn't
 * out yet and the xTDH stats in force were activated today. Otherwise it
 * says why it skipped, and throws only for a real failure.
 *
 * A HEAD of the key decides first. A 404 or a 403 both go on, because S3
 * answers a missing key with 403 when the reader can't list the bucket.
 * The write is then conditional (If-None-Match: *), so a file that is out
 * is never replaced, whatever the role can read. S3 refuses it with 412,
 * which counts as out. A 409, another write of the key under way, throws
 * like any other failure, since that write can still fail. The Lambda then
 * tries again.
 */
export async function retryXTdhGrantsFile(
  args: XTdhGrantsFileArgs
): Promise<XTdhGrantsFileRetry> {
  const target = fileTarget(args);
  if (!target) {
    return { skipped: 'outside 11 to 14 December 2026' };
  }
  const alreadyOut = { skipped: `${target.key} is already out` };
  if (await fileIsOut(args.s3, target)) {
    return alreadyOut;
  }
  let body: string;
  try {
    body = await fileBody(args.db, target.today);
  } catch (error) {
    if (error instanceof XTdhGrantsStatsNotToday) {
      return { skipped: error.message };
    }
    throw error;
  }
  try {
    await args.s3.send(putFile(target, body, true));
  } catch (error) {
    if (isOneOf(error, [412], ['PreconditionFailed'])) {
      return alreadyOut;
    }
    throw error;
  }
  return { written: target.key };
}

async function fileIsOut(
  s3: XTdhGrantsFileS3,
  target: FileTarget
): Promise<boolean> {
  try {
    await s3.send(
      new HeadObjectCommand({ Bucket: target.bucket, Key: target.key })
    );
    return true;
  } catch (error) {
    if (isOneOf(error, [404, 403], ['NotFound', 'Forbidden'])) {
      return false;
    }
    throw error;
  }
}

// An S3 error by its HTTP status or its name.
function isOneOf(
  error: unknown,
  statuses: readonly number[],
  names: readonly string[]
): boolean {
  const it = error as {
    readonly name?: unknown;
    readonly $metadata?: { readonly httpStatusCode?: unknown };
  } | null;
  const status = it?.$metadata?.httpStatusCode;
  return (
    (typeof status === 'number' && statuses.includes(status)) ||
    (typeof it?.name === 'string' && names.includes(it.name))
  );
}

async function fileBody(db: XTdhGrantsFileDb, today: string): Promise<string> {
  const stats = await readStatsInForce(db, today);
  const grants = await db.execute<GrantRow>(
    `select g.id as grant_id,
            i.handle as grantor_handle,
            i.primary_address as grantor_primary_wallet,
            g.target_chain,
            g.target_contract,
            g.token_mode,
            g.tokenset_id,
            g.rate,
            g.valid_from,
            g.valid_to,
            g.status,
            g.is_irrevocable,
            g.created_at,
            s.xtdh_total,
            s.xtdh_rate_daily
     from ${XTDH_GRANTS_TABLE} g
     left join ${IDENTITIES_TABLE} i on i.profile_id = g.grantor_id
     left join (
       select grant_id,
              sum(xtdh_total) as xtdh_total,
              sum(xtdh_rate_daily) as xtdh_rate_daily
       from ${XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX}${stats.slot}
       group by grant_id
     ) s on s.grant_id = g.id
     order by g.created_at, g.id`
  );
  const tokens = await db.execute<TokenRow>(
    `select t.tokenset_id, cast(t.token_id as char) as token_id
     from ${XTDH_GRANT_TOKENS_TABLE} t
     where t.tokenset_id in (
       select g.tokenset_id from ${XTDH_GRANTS_TABLE} g
       where g.token_mode = :include and g.tokenset_id is not null
     )`,
    { include: XTdhGrantTokenMode.INCLUDE }
  );
  const tokenIds = tokenIdsBySet(tokens);
  const body = [
    csvLine(XTDH_GRANTS_FILE_COLUMNS),
    ...grants.map((row) => grantLine(row, tokenIds, stats))
  ].join('\n');
  return `${body}\n`;
}
