jest.mock('@/loop-health', () => ({ reportLoopHealth: jest.fn() }));
import { reportLoopHealth } from '@/loop-health';

type HealthModule = typeof import('./delegations-loop-health');

/** A fresh copy of the module: a sandbox that has completed no run yet. */
function coldSandbox(): HealthModule['DelegationsLoopHealth'] {
  let isolated: HealthModule | undefined;
  jest.isolateModules(() => {
    isolated = require('./delegations-loop-health');
  });
  return isolated!.DelegationsLoopHealth;
}

const reported = () =>
  jest.mocked(reportLoopHealth).mock.calls.map(([value]) => value);

const RUN_START = 1_900_000_000;
// Only the clock the health reads is set: the shared test hooks keep their
// real timers.
let nowMs = RUN_START * 1000;
let clock: jest.SpyInstance;
const at = (seconds: number) => {
  nowMs = seconds * 1000;
};

beforeEach(() => {
  jest.clearAllMocks();
  at(RUN_START);
  clock = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
});

afterEach(() => {
  clock.mockRestore();
});

it('reports a scheduled run pending at its start and complete, as of its start, once its steps finished', () => {
  const health = coldSandbox().start(false);
  expect(reported()).toEqual([
    {
      operation: 'indexing',
      pending: true,
      progressAt: undefined,
      recovery: 'automatic'
    }
  ]);

  // The steps took four minutes: what is indexed is what the run started on.
  at(RUN_START + 240);
  health.completed();
  expect(reportLoopHealth).toHaveBeenLastCalledWith({
    operation: 'indexing',
    pending: false,
    progressAt: RUN_START + 240,
    watermarkAt: RUN_START,
    recovery: 'automatic'
  });
  expect(reported().every((value) => value.operation === 'indexing')).toBe(
    true
  );
});

it('dates the pending work of a later run from the last run that finished', () => {
  const Health = coldSandbox();
  Health.start(false).completed();

  // A run that fails reports nothing more: the next one still dates its
  // pending work from the run that finished.
  at(RUN_START + 60);
  Health.start(false);
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: 'indexing',
      pending: true,
      oldestPendingAt: RUN_START,
      recovery: 'automatic'
    })
  );

  at(RUN_START + 120);
  const third = Health.start(false);
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({ pending: true, oldestPendingAt: RUN_START })
  );
  third.completed();
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({ pending: false, watermarkAt: RUN_START + 120 })
  );
  expect(reported().at(-1)).not.toHaveProperty('oldestPendingAt');

  at(RUN_START + 180);
  Health.start(false);
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({ pending: true, oldestPendingAt: RUN_START + 120 })
  );
});

it('tracks committed stages and releases maintenance without claiming the scheduled run caught up', () => {
  const health = coldSandbox().start(true);
  expect(reportLoopHealth).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: 'indexing',
      pending: true,
      progressAt: undefined
    })
  );
  at(RUN_START + 30);
  health.committedStage();
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: 'recalculation',
      pending: true,
      progressAt: RUN_START + 30
    })
  );
  health.completed();
  expect(reported()).toContainEqual(
    expect.objectContaining({ operation: 'recalculation', pending: false })
  );
  expect(
    reported()
      .filter((value) => value.operation === 'indexing')
      .every((value) => value.pending && value.watermarkAt === undefined)
  ).toBe(true);
});

it('leaves the last finished scheduled run in place when maintenance completes', () => {
  const Health = coldSandbox();
  Health.start(false).completed();
  at(RUN_START + 60);
  Health.start(true).completed();
  at(RUN_START + 120);
  Health.start(false);
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: 'indexing',
      pending: true,
      oldestPendingAt: RUN_START
    })
  );
});

it('does not promise automatic replay after synchronous maintenance fails', () => {
  const health = coldSandbox().start(true);
  health.failed();
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: 'recalculation',
      pending: true,
      recovery: 'unavailable'
    })
  );
});
