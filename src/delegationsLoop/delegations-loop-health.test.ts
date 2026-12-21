jest.mock('@/loop-health', () => ({ reportLoopHealth: jest.fn() }));
import { reportLoopHealth } from '@/loop-health';
import { DelegationsLoopHealth } from './delegations-loop-health';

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

it('reports a scheduled run once, complete as of its start, when its steps have finished', () => {
  const health = DelegationsLoopHealth.start(false);
  expect(reportLoopHealth).not.toHaveBeenCalled();

  // The steps took four minutes: what is indexed is what the run started on.
  at(RUN_START + 240);
  health.completed();
  expect(reported()).toEqual([
    {
      operation: 'indexing',
      pending: false,
      progressAt: RUN_START + 240,
      watermarkAt: RUN_START,
      recovery: 'automatic'
    }
  ]);
});

it('reports nothing for scheduled runs that keep failing, so the monitor goes on ageing the last finished run', () => {
  // A new sandbox, then one failed run after another: none reaches
  // completed(). A report here would look like new work to the monitor and
  // reset the age of the watermark it holds.
  for (let minute = 0; minute < 30; minute++) {
    at(RUN_START + minute * 60);
    DelegationsLoopHealth.start(false).failed();
  }
  expect(reportLoopHealth).not.toHaveBeenCalled();

  at(RUN_START + 30 * 60);
  const recovered = DelegationsLoopHealth.start(false);
  at(RUN_START + 30 * 60 + 20);
  recovered.completed();
  expect(reported()).toEqual([
    expect.objectContaining({
      operation: 'indexing',
      pending: false,
      watermarkAt: RUN_START + 30 * 60
    })
  ]);
});

it('tracks the committed stages of maintenance and never reports indexing for it', () => {
  const health = DelegationsLoopHealth.start(true);
  expect(reportLoopHealth).toHaveBeenLastCalledWith({
    operation: 'recalculation',
    pending: true,
    progressAt: undefined,
    recovery: 'automatic'
  });
  at(RUN_START + 30);
  health.committedStage();
  expect(reportLoopHealth).toHaveBeenLastCalledWith({
    operation: 'recalculation',
    pending: true,
    progressAt: RUN_START + 30,
    recovery: 'automatic'
  });
  at(RUN_START + 45);
  health.completed();
  expect(reportLoopHealth).toHaveBeenLastCalledWith({
    operation: 'recalculation',
    pending: false,
    progressAt: RUN_START + 45,
    recovery: 'automatic'
  });
  expect(reported().every((value) => value.operation === 'recalculation')).toBe(
    true
  );
});

it('does not promise automatic replay after synchronous maintenance fails', () => {
  const health = DelegationsLoopHealth.start(true);
  health.failed();
  expect(reportLoopHealth).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: 'recalculation',
      pending: true,
      recovery: 'unavailable'
    })
  );
  expect(reported().every((value) => value.operation === 'recalculation')).toBe(
    true
  );
});
