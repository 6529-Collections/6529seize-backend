import fc from 'fast-check';
import {
  getLogsErrorCategory,
  isGetLogsRangeError,
  LiveTailWindows,
  MIN_LIVE_TAIL_RANGE,
  RANGE_GROWTH_STREAK,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  STUCK_AFTER_FAILURES
} from './live-tail-windows';

const P = 'partition-1';
const MAX = 2000;

describe('getLogs error categories', () => {
  it.each([
    'Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range',
    'query returned more than 10000 results',
    'exceed maximum block range: 5000',
    'block range too large',
    'eth_getLogs is limited to a 10,000 range',
    'query timeout exceeded'
  ])('takes "%s" for a too-wide window', (message) => {
    expect(isGetLogsRangeError(new Error(message))).toBe(true);
    expect(getLogsErrorCategory({ error: { code: -32602, message } })).toBe(
      'RANGE'
    );
  });

  it.each([
    [{ code: 429, message: 'rate limit exceeded' }],
    [{ error: { code: 429, message: 'Too Many Requests' } }],
    [
      {
        error: {
          code: -32005,
          message: 'project ID request rate exceeded'
        }
      }
    ],
    [
      new Error(
        'Your app has exceeded its compute units per second capacity, limit exceeded'
      )
    ],
    [
      {
        info: { responseStatus: 429 },
        message: 'query returned more than 10000 results'
      }
    ],
    // A 429 status wins over range wording, wherever it is carried.
    [{ error: { status: 429, message: 'block range too large' } }],
    [{ status: 429, message: 'block range too large' }],
    [{ statusCode: 429, message: 'block range too large' }],
    [{ response: { status: 429 }, message: 'block range too large' }],
    [
      {
        code: 'SERVER_ERROR',
        info: { responseStatus: '429 Too Many Requests' },
        message: 'block range too large'
      }
    ]
  ])(
    'takes throttling %j for no range refusal: backoff, no shrinking',
    (error) => {
      expect(isGetLogsRangeError(error)).toBe(false);
      expect(getLogsErrorCategory(error)).not.toBe('RANGE');
    }
  );

  it('keeps other failures apart, by code only', () => {
    const leaky = Object.assign(
      new Error('missing response (url="https://rpc.example.invalid/key")'),
      { code: 'TIMEOUT' }
    );
    expect(isGetLogsRangeError(leaky)).toBe(false);
    expect(getLogsErrorCategory(leaky)).toBe('TIMEOUT');
    expect(getLogsErrorCategory({ error: { code: 429 } })).toBe('RPC_429');
    expect(getLogsErrorCategory(new Error('boom'))).toBe('UNKNOWN');
    expect(getLogsErrorCategory(null)).toBe('UNKNOWN');
  });

  it('never returns more than a short code', () => {
    fc.assert(
      fc.property(fc.anything(), (error) => {
        expect(getLogsErrorCategory(error)).toMatch(/^[A-Z_]+$|^RPC_-?\d+$/);
      })
    );
  });
});

describe('LiveTailWindows', () => {
  function windows() {
    let now = 1_000_000;
    const w = new LiveTailWindows(() => now);
    return {
      w,
      advance: (ms: number) => {
        now += ms;
      },
      now: () => now
    };
  }

  it('starts each partition at the configured range', () => {
    const { w } = windows();
    expect(w.range(P, MAX)).toBe(MAX);
    expect(w.range(P, 500)).toBe(500);
  });

  it('keeps a halved range, and doubles it back after a streak of good windows', () => {
    const { w } = windows();
    w.record(P, MAX, { rangeLimitedTo: 250 });
    expect(w.range(P, MAX)).toBe(250);

    for (let i = 0; i < RANGE_GROWTH_STREAK - 1; i++) w.record(P, MAX, {});
    expect(w.range(P, MAX)).toBe(250);
    w.record(P, MAX, {});
    expect(w.range(P, MAX)).toBe(500);
    for (let i = 0; i < 3 * RANGE_GROWTH_STREAK; i++) w.record(P, MAX, {});
    expect(w.range(P, MAX)).toBe(MAX);
  });

  it('never goes below the smallest window', () => {
    const { w } = windows();
    w.record(P, MAX, { failure: 'RANGE', rangeLimitedTo: 1 });
    expect(w.range(P, MAX)).toBe(MIN_LIVE_TAIL_RANGE);
  });

  it('backs a failing partition off, doubling up to its cap, and reports it stuck', () => {
    const { w, advance } = windows();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      w.record(P, MAX, { failure: 'TIMEOUT' });
      expect(w.isBackingOff(P)).toBe(true);
      let waited = 0;
      while (w.isBackingOff(P)) {
        advance(1000);
        waited += 1000;
      }
      delays.push(waited);
      expect(w.stuck(P) !== null).toBe(i + 1 >= STUCK_AFTER_FAILURES);
    }
    expect(delays).toEqual([
      RETRY_BASE_MS,
      2 * RETRY_BASE_MS,
      4 * RETRY_BASE_MS,
      8 * RETRY_BASE_MS,
      16 * RETRY_BASE_MS,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
      RETRY_MAX_MS
    ]);
    expect(w.allStuck()).toEqual([
      expect.objectContaining({
        partition: P,
        failures: 8,
        category: 'TIMEOUT'
      })
    ]);

    w.record(P, MAX, {});
    expect(w.isBackingOff(P)).toBe(false);
    expect(w.stuck(P)).toBeNull();
    expect(w.allStuck()).toEqual([]);
  });

  it('keeps partitions apart', () => {
    const { w } = windows();
    w.record('a', MAX, { failure: 'TIMEOUT', rangeLimitedTo: 100 });
    expect(w.isBackingOff('a')).toBe(true);
    expect(w.isBackingOff('b')).toBe(false);
    expect(w.range('b', MAX)).toBe(MAX);
  });
});
