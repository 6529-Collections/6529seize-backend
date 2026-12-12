import { parseE2eeInstantMs } from '@/e2ee/e2ee-suite-policy';
import { Logger } from '@/logging';

// Server settings of post-quantum device approval (D258(b), contract v1.1
// sections 4, 6 and 7):
//
// E2EE_PQ_CUTOFF: when wallet-only devices stop being trusted, as an
//   ISO 8601 date-time with a zone (a real calendar date) or unix
//   milliseconds. Unset: no cutoff. After it, claims never return a device
//   without an approval in force and roster_add refuses one.
// E2EE_PQ_WALLET_RESET: `off` (default) refuses a second wallet-signed
//   enrolment for an enrolled profile; `on` accepts it as a reset under the
//   seven-day rule. Pending the owner.
//
// A malformed value is logged as an error, counted in an EMF metric and read
// as its safe default (no cutoff; resets off), as the suite window setting
// does (e2ee-suite-policy.ts).

type Env = Readonly<Record<string, string | undefined>>;

const CUTOFF_ENV = 'E2EE_PQ_CUTOFF';
const WALLET_RESET_ENV = 'E2EE_PQ_WALLET_RESET';

/**
 * The cutoff must fall in this range: from the D258 decision (2026-12-07)
 * on. It rejects unix seconds (which would read as January 1970) and
 * well-formed typos far in the past, which would refuse every device at once.
 */
const MIN_CUTOFF_MS = Date.UTC(2026, 11, 7);
const MAX_CUTOFF_MS = Date.UTC(2100, 0, 1);

/** A malformed post-quantum setting. */
export class E2eePqConfigError extends Error {
  constructor(name: string, value: string, expected: string) {
    super(`${name}=${JSON.stringify(value)} is not ${expected}`);
    this.name = 'E2eePqConfigError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Strict read of `E2EE_PQ_CUTOFF` (unix ms or null when unset); throws
 * E2eePqConfigError on anything else.
 */
export function readE2eePqCutoff(env: Env = process.env): number | null {
  const text = env[CUTOFF_ENV]?.trim();
  if (!text) return null;
  const ms = parseE2eeInstantMs(text);
  if (!Number.isFinite(ms) || ms < MIN_CUTOFF_MS || ms >= MAX_CUTOFF_MS) {
    throw new E2eePqConfigError(
      CUTOFF_ENV,
      text,
      'an ISO 8601 date-time with a zone or unix milliseconds from 2026-12-07 on'
    );
  }
  return ms;
}

/**
 * Strict read of `E2EE_PQ_WALLET_RESET`: true for `on`, false for `off` or
 * unset (case and surrounding spaces ignored); throws on anything else.
 */
export function readE2eePqWalletReset(env: Env = process.env): boolean {
  const text = env[WALLET_RESET_ENV]?.trim().toLowerCase();
  if (!text || text === 'off') return false;
  if (text === 'on') return true;
  throw new E2eePqConfigError(
    WALLET_RESET_ENV,
    env[WALLET_RESET_ENV] ?? '',
    '"on" or "off"'
  );
}

const logger = Logger.get('E2EE_PQ_POLICY');
const reportedConfigErrors = new Set<string>();

/**
 * A malformed setting, once per process and value: an ERROR log and an EMF
 * metric (`6529/E2EE` `PqConfigInvalid`, dimension `Setting`) to alarm on.
 */
function reportConfigError(
  setting: string,
  error: E2eePqConfigError,
  fallback: string
): void {
  if (reportedConfigErrors.has(error.message)) return;
  reportedConfigErrors.add(error.message);
  logger.error(`[E2EE PQ CONFIG INVALID] ${error.message} [USING ${fallback}]`);
  try {
    process.stdout.write(
      `${JSON.stringify({
        _type: '6529.e2ee_pq_config.v1',
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: '6529/E2EE',
              Dimensions: [[], ['Setting']],
              Metrics: [{ Name: 'PqConfigInvalid', Unit: 'Count' }]
            }
          ]
        },
        Setting: setting,
        PqConfigInvalid: 1
      })}\n`
    );
  } catch {
    // Telemetry must never change a request.
  }
}

function readOrDefault<T>(
  setting: string,
  read: () => T,
  fallback: T,
  fallbackLabel: string
): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof E2eePqConfigError)) throw error;
    reportConfigError(setting, error, fallbackLabel);
    return fallback;
  }
}

/**
 * The cutoff the server applies (unix ms), or null. A malformed setting is
 * reported and counts as unset.
 */
export function currentE2eePqCutoffMs(env: Env = process.env): number | null {
  return readOrDefault(CUTOFF_ENV, () => readE2eePqCutoff(env), null, 'UNSET');
}

/**
 * Whether a second wallet-signed enrolment may reset an enrolled profile. A
 * malformed setting is reported and counts as `off`.
 */
export function isE2eePqWalletResetEnabled(env: Env = process.env): boolean {
  return readOrDefault(
    WALLET_RESET_ENV,
    () => readE2eePqWalletReset(env),
    false,
    'OFF'
  );
}

/** Runtime launch gate for first enrolment only. Never controls existing trust. */
export function isE2eePqEnrolmentEnabled(env?: Env): boolean {
  try {
    return (env ?? process.env).E2EE_PQ_ENROLMENT_ENABLED === 'true';
  } catch {
    return false;
  }
}

/** Tests: forget which malformed values were already reported. */
export function resetE2eePqConfigReports(): void {
  reportedConfigErrors.clear();
}
