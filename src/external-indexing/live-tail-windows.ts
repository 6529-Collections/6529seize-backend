/** The smallest getLogs window a too-wide refusal halves down to. */
export const MIN_LIVE_TAIL_RANGE = 10;
/** Successful windows in a row before a halved range doubles again. */
export const RANGE_GROWTH_STREAK = 5;
/** The first retry delay of a failing partition, doubled per failure. */
export const RETRY_BASE_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;
/** Failed windows in a row after which a partition is reported stuck. */
export const STUCK_AFTER_FAILURES = 3;

/**
 * A provider's refusal of a getLogs window as too wide or as too many
 * results; Alchemy, Infura, QuickNode, geth and erigon word it differently.
 */
const RANGE_ERRORS: readonly RegExp[] = [
  /block range/i,
  /range (?:is )?too (?:large|wide|big)/i,
  /limited to (?:a )?[\d,]+ (?:block )?range/i,
  /too many (?:results|logs|blocks)/i,
  /more than \d+ (?:results|logs)/i,
  /response size/i,
  /exceed(?:s|ed)? (?:the )?max(?:imum)? (?:block )?range/i,
  /(?:results?|logs?|response) limit exceeded/i,
  /query timeout/i,
  /result window/i
];

/**
 * Throttling, which a shorter window does not help: it backs off instead,
 * even when its wording also matches a range refusal.
 */
const THROTTLE_ERRORS: readonly RegExp[] = [
  /rate.?limit/i,
  /too many requests/i,
  /request rate/i,
  /compute units/i,
  /capacity/i,
  /throughput/i
];

/** 429 as a number, or a status text starting with it ("429 Too Many..."). */
function is429(value: unknown): boolean {
  return value === 429 || (typeof value === 'string' && /^429\b/.test(value));
}

function isThrottled(error: unknown, texts: string[]): boolean {
  const record = asRecord(error);
  // The error, the JSON-RPC error it wraps, and the HTTP response, each
  // with the fields providers and ethers put a status in.
  const holders = [
    record,
    asRecord(record?.error),
    asRecord(record?.info),
    asRecord(record?.info?.error),
    asRecord(record?.response),
    asRecord(record?.error?.response)
  ];
  const statuses = holders.flatMap((holder) => [
    holder?.code,
    holder?.status,
    holder?.statusCode,
    holder?.responseStatus
  ]);
  return (
    statuses.some(is429) ||
    texts.some((text) => THROTTLE_ERRORS.some((pattern) => pattern.test(text)))
  );
}

type ErrorRecord = Record<string, any> | undefined;

function asRecord(value: unknown): ErrorRecord {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, any>)
    : undefined;
}

function errorTexts(error: unknown): string[] {
  const record = asRecord(error);
  return [record, asRecord(record?.error), asRecord(record?.info?.error)]
    .flatMap((candidate) => [candidate?.message, candidate?.shortMessage])
    .filter((text): text is string => typeof text === 'string');
}

export function isGetLogsRangeError(error: unknown): boolean {
  const texts = errorTexts(error);
  return (
    !isThrottled(error, texts) &&
    texts.some((text) => RANGE_ERRORS.some((pattern) => pattern.test(text)))
  );
}

/**
 * A short category for a getLogs failure, to log in place of the provider
 * message, which can include the provider endpoint.
 */
export function getLogsErrorCategory(error: unknown): string {
  if (isGetLogsRangeError(error)) return 'RANGE';
  const record = asRecord(error);
  if (typeof record?.code === 'string' && /^[A-Z_]{2,32}$/.test(record.code)) {
    return record.code;
  }
  const rpcCode = [record?.error?.code, record?.info?.error?.code].find(
    (code) => Number.isSafeInteger(code)
  );
  return rpcCode === undefined ? 'UNKNOWN' : `RPC_${rpcCode}`;
}

export interface LiveTailWindowOutcome {
  /** The category of a failed window. */
  failure?: string;
  /** The window size a refusal halved the request to. */
  rangeLimitedTo?: number;
}

interface PartitionWindow {
  range: number;
  successes: number;
  failures: number;
  retryAt: number;
  stuckSince: number | null;
  category: string | null;
}

export interface StuckLiveTailPartition {
  partition: string;
  failures: number;
  range: number;
  category: string | null;
  stuckSince: number;
  retryAt: number;
}

/**
 * Each live-tailing partition's getLogs window and retry schedule, kept for
 * the life of the warm container. A refused window shrinks the partition's
 * range, which grows back after RANGE_GROWTH_STREAK good windows. A failed
 * window delays the partition's next attempt, doubling from a minute up to
 * half an hour; STUCK_AFTER_FAILURES failures in a row mark it stuck.
 */
export class LiveTailWindows {
  private readonly windows = new Map<string, PartitionWindow>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The partition's window size now, never above `maxRange`. */
  range(partition: string, maxRange: number): number {
    const window = this.window(partition, maxRange);
    window.range = Math.min(window.range, maxRange);
    return window.range;
  }

  /** Whether the partition waits out a delay after a failure. */
  isBackingOff(partition: string): boolean {
    return (this.windows.get(partition)?.retryAt ?? 0) > this.now();
  }

  record(
    partition: string,
    maxRange: number,
    outcome: LiveTailWindowOutcome
  ): void {
    const window = this.window(partition, maxRange);
    if (outcome.rangeLimitedTo !== undefined) {
      window.range = Math.max(MIN_LIVE_TAIL_RANGE, outcome.rangeLimitedTo);
      window.successes = 0;
    }
    if (outcome.failure) {
      const now = this.now();
      window.failures++;
      window.successes = 0;
      window.category = outcome.failure;
      window.retryAt =
        now +
        Math.min(RETRY_BASE_MS * 2 ** (window.failures - 1), RETRY_MAX_MS);
      if (window.failures >= STUCK_AFTER_FAILURES) {
        window.stuckSince ??= now;
      }
      return;
    }
    window.failures = 0;
    window.retryAt = 0;
    window.stuckSince = null;
    window.category = null;
    if (outcome.rangeLimitedTo === undefined && window.range < maxRange) {
      window.successes++;
      if (window.successes >= RANGE_GROWTH_STREAK) {
        window.range = Math.min(maxRange, window.range * 2);
        window.successes = 0;
      }
    }
  }

  stuck(partition: string): StuckLiveTailPartition | null {
    const window = this.windows.get(partition);
    if (window?.stuckSince == null) return null;
    return {
      partition,
      failures: window.failures,
      range: window.range,
      category: window.category,
      stuckSince: window.stuckSince,
      retryAt: window.retryAt
    };
  }

  allStuck(): StuckLiveTailPartition[] {
    return Array.from(this.windows.keys())
      .map((partition) => this.stuck(partition))
      .filter((stuck): stuck is StuckLiveTailPartition => stuck !== null);
  }

  private window(partition: string, maxRange: number): PartitionWindow {
    let window = this.windows.get(partition);
    if (!window) {
      window = {
        range: maxRange,
        successes: 0,
        failures: 0,
        retryAt: 0,
        stuckSince: null,
        category: null
      };
      this.windows.set(partition, window);
    }
    return window;
  }
}
