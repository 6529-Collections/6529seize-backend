import { E2eeServiceDeps } from '@/api/e2ee/e2ee-context';
import { E2EE_PQ_CENSUS_SEEN_WINDOW_MS } from '@/e2ee/e2ee.constants';
import { Logger } from '@/logging';

// Daily post-quantum enrolment census (D258(b) section 7): among profiles
// with an E2EE device seen in the last 30 days, how many have an enrolment.
// One EMF line per UTC day across all API instances: a process tries at
// most every CHECK_INTERVAL_MS, and the day is claimed through the E2EE rate
// counter table, so only the first claim of the day emits. No CloudWatch
// API call or IAM change.

const NAMESPACE = '6529/E2EE';
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** The rate-counter row that claims the day's census. */
const CENSUS_COUNTER_KEY = 'pqcensus:daily';
const logger = Logger.get('E2EE_PQ_METRICS');

let lastCheckAt = 0;

export interface E2eePqCensus {
  readonly activeProfiles: number;
  readonly enrolledProfiles: number;
  /** Enrolled share of the active profiles, in percent (0 with none). */
  readonly enrolledPercent: number;
}

export async function takeE2eePqCensus(
  deps: Pick<E2eeServiceDeps, 'db' | 'now'>
): Promise<E2eePqCensus> {
  const row = await deps.db.getPqEnrolmentCensus(
    deps.now() - E2EE_PQ_CENSUS_SEEN_WINDOW_MS
  );
  const activeProfiles = Number(row.active_profiles);
  const enrolledProfiles = Number(row.enrolled_profiles);
  return {
    activeProfiles,
    enrolledProfiles,
    enrolledPercent: activeProfiles
      ? Math.round((enrolledProfiles / activeProfiles) * 10000) / 100
      : 0
  };
}

function emit(census: E2eePqCensus, timestamp: number): void {
  try {
    process.stdout.write(
      `${JSON.stringify({
        _type: '6529.e2ee_pq_census.v1',
        _aws: {
          Timestamp: timestamp,
          CloudWatchMetrics: [
            {
              Namespace: NAMESPACE,
              Dimensions: [[]],
              Metrics: [
                { Name: 'PqActiveProfiles', Unit: 'Count' },
                { Name: 'PqEnrolledProfiles', Unit: 'Count' },
                { Name: 'PqEnrolledShare', Unit: 'Percent' }
              ]
            }
          ]
        },
        PqActiveProfiles: census.activeProfiles,
        PqEnrolledProfiles: census.enrolledProfiles,
        PqEnrolledShare: census.enrolledPercent
      })}\n`
    );
  } catch {
    // Telemetry must never change a request.
  }
}

/**
 * On the opportunistic write path: at most every ten minutes per process,
 * claims today's census; the first claim of the UTC day counts and emits.
 * Never throws.
 */
export async function maybeRecordE2eePqCensus(
  deps: Pick<E2eeServiceDeps, 'db' | 'now'>
): Promise<void> {
  const nowMs = deps.now();
  if (nowMs - lastCheckAt < CHECK_INTERVAL_MS) return;
  lastCheckAt = nowMs;
  try {
    const dayStart = nowMs - (nowMs % DAY_MS);
    const hits = await deps.db.hitRateCounters([
      { key: CENSUS_COUNTER_KEY, windowStart: dayStart }
    ]);
    if (hits.get(CENSUS_COUNTER_KEY) !== 1) return;
    const census = await takeE2eePqCensus(deps);
    emit(census, nowMs);
    logger.info(
      `[E2EE PQ CENSUS] [ACTIVE ${census.activeProfiles}] [ENROLLED ${census.enrolledProfiles}] [SHARE ${census.enrolledPercent}%]`
    );
  } catch (error) {
    logger.warn(
      `E2EE PQ census failed: ${(error as Error)?.message ?? 'unknown'}`
    );
  }
}

/** Tests: forget the last check time. */
export function resetE2eePqCensusClock(): void {
  lastCheckAt = 0;
}
