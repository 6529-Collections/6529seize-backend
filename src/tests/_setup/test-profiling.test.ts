import {
  profileDatabasePhase,
  profileResetTables
} from '@/tests/_setup/test-profiling';

type Metric = { count: number; wallMs: number; failures: number };
type Profile = {
  now: () => number;
  phases: { databaseReset: Metric; databaseSeed: Metric };
  resetTablesSelected: number;
};
const host = globalThis as typeof globalThis & {
  __PR_CI_TEST_PROFILE__?: Profile;
};
const original = host.__PR_CI_TEST_PROFILE__;
const now = jest.fn<number, []>();

afterEach(() => {
  host.__PR_CI_TEST_PROFILE__ = original;
  now.mockReset();
});

function enableProfiling(): Profile {
  const metric = () => ({ count: 0, wallMs: 0, failures: 0 });
  const profile = {
    now,
    phases: { databaseReset: metric(), databaseSeed: metric() },
    resetTablesSelected: 0
  };
  host.__PR_CI_TEST_PROFILE__ = profile;
  return profile;
}

it('leaves normal runs unprofiled and returns the operation result', async () => {
  delete host.__PR_CI_TEST_PROFILE__;
  await expect(
    profileDatabasePhase('databaseSeed', async () => 42)
  ).resolves.toBe(42);
  profileResetTables(7);
  expect(now).not.toHaveBeenCalled();
  expect(host.__PR_CI_TEST_PROFILE__).toBeUndefined();
});

it('records independent reset and seed durations and selected table counts', async () => {
  const profile = enableProfiling();
  now
    .mockReturnValueOnce(100)
    .mockReturnValueOnce(150)
    .mockReturnValueOnce(200)
    .mockReturnValueOnce(220);
  await profileDatabasePhase('databaseReset', async () =>
    profileResetTables(12)
  );
  await profileDatabasePhase('databaseSeed', async () => undefined);
  expect(profile).toEqual({
    now,
    phases: {
      databaseReset: { count: 1, wallMs: 50, failures: 0 },
      databaseSeed: { count: 1, wallMs: 20, failures: 0 }
    },
    resetTablesSelected: 12
  });
});

it('records a failed operation and rethrows the identical error', async () => {
  const profile = enableProfiling();
  now.mockReturnValueOnce(100).mockReturnValueOnce(130);
  const failure = new Error('fixture failed');
  await expect(
    profileDatabasePhase('databaseReset', async () => {
      throw failure;
    })
  ).rejects.toBe(failure);
  expect(profile.phases.databaseReset).toEqual({
    count: 1,
    wallMs: 30,
    failures: 1
  });
});
