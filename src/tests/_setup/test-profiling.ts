type DatabasePhase = 'databaseReset' | 'databaseSeed';

interface TestProfile {
  now: () => number;
  phases: Record<
    DatabasePhase,
    { count: number; wallMs: number; failures: number }
  >;
  resetTablesSelected: number;
}

function currentProfile(): TestProfile | undefined {
  return (
    globalThis as typeof globalThis & {
      __PR_CI_TEST_PROFILE__?: TestProfile;
    }
  ).__PR_CI_TEST_PROFILE__;
}

/** The CI environment owns the counters; ordinary Jest runs have none. */
export async function profileDatabasePhase<T>(
  phase: DatabasePhase,
  operation: () => Promise<T>
): Promise<T> {
  const profile = currentProfile();
  if (!profile) return operation();

  const startedAt = profile.now();
  const metric = profile.phases[phase];
  metric.count++;
  try {
    return await operation();
  } catch (error) {
    metric.failures++;
    throw error;
  } finally {
    metric.wallMs += profile.now() - startedAt;
  }
}

export function profileResetTables(count: number): void {
  const profile = currentProfile();
  if (profile) profile.resetTablesSelected += count;
}
