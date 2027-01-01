import fc from 'fast-check';
import * as Sentry from '@sentry/serverless';
import {
  captureDriftInSentry,
  defaultDriftSentryDeps,
  DRIFT_SENTRY_WINDOW,
  driftSentryKey,
  type DriftSentryDeps,
  type DriftSentryEvent,
  sendDriftToSentry
} from '@/api/openapi-validation/openapi-drift-sentry';
import { redisSetIfAbsent } from '@/redis';

jest.mock('@sentry/serverless', () => ({
  withScope: jest.fn(),
  captureMessage: jest.fn()
}));
jest.mock('@/redis', () => ({ redisSetIfAbsent: jest.fn() }));

function event(fingerprint: string[]): DriftSentryEvent {
  return {
    message: `OpenAPI drift ${fingerprint.join(' ')}`,
    fingerprint,
    tags: { route: 'GET /things/{id}' },
    context: { operationId: fingerprint[0] }
  };
}

/** A Redis shared by every container: SET NX semantics. */
function sharedRedis() {
  const keys = new Set<string>();
  return {
    keys,
    claim: jest.fn(async (key: string) => {
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    })
  };
}

function deps(overrides: Partial<DriftSentryDeps> = {}) {
  const captured: DriftSentryEvent[] = [];
  const value: DriftSentryDeps = {
    enabled: () => true,
    sentryConfigured: () => true,
    claim: async () => true,
    capture: (sent) => captured.push(sent),
    ...overrides
  };
  return { value, captured };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('sendDriftToSentry', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it('sends nothing and touches no Redis while the switch is off, DSN or not', async () => {
    const redis = sharedRedis();
    const { value, captured } = deps({
      enabled: () => false,
      claim: redis.claim
    });
    sendDriftToSentry(event(['getThing', 'response']), value);
    await flush();
    expect(redis.claim).not.toHaveBeenCalled();
    expect(captured).toEqual([]);
  });

  it('sends nothing and touches no Redis without a DSN', async () => {
    const redis = sharedRedis();
    const { value, captured } = deps({
      sentryConfigured: () => false,
      claim: redis.claim
    });
    sendDriftToSentry(event(['getThing', 'response']), value);
    await flush();
    expect(redis.claim).not.toHaveBeenCalled();
    expect(captured).toEqual([]);
  });

  it('sends each issue once across all containers', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            container: fc.nat({ max: 4 }),
            issue: fc.constantFrom('a', 'b', 'c', 'd')
          }),
          { maxLength: 60 }
        ),
        async (reports) => {
          const redis = sharedRedis();
          const captured: DriftSentryEvent[] = [];
          const containers = Array.from({ length: 5 }, () => ({
            enabled: () => true,
            sentryConfigured: () => true,
            claim: redis.claim,
            capture: (sent: DriftSentryEvent) => captured.push(sent)
          }));
          for (const { container, issue } of reports) {
            sendDriftToSentry(
              event(['getThing', 'response', issue]),
              containers[container]
            );
          }
          await flush();
          const sent = captured.map((sentEvent) => sentEvent.fingerprint[2]);
          const distinct = Array.from(
            new Set(reports.map((report) => report.issue))
          );
          expect([...sent].sort((a, b) => a.localeCompare(b))).toEqual(
            distinct.sort((a, b) => a.localeCompare(b))
          );
        }
      )
    );
  });

  it.each([
    ['Redis is missing or unavailable', async () => null],
    ['the key already exists', async () => false],
    [
      'the Redis call rejects',
      () => Promise.reject(new Error('READONLY replica'))
    ],
    [
      'the Redis call throws',
      () => {
        throw new Error('client closed');
      }
    ]
  ])(
    'sends nothing and never throws when %s',
    async (_case, claim: () => Promise<boolean | null>) => {
      const { value, captured } = deps({ claim });
      expect(() =>
        sendDriftToSentry(event(['getThing', 'response']), value)
      ).not.toThrow();
      await flush();
      expect(captured).toEqual([]);
      expect(unhandled).toEqual([]);
    }
  );

  it('never throws or rejects when Sentry itself fails', async () => {
    const { value } = deps({
      capture: () => {
        throw new Error('sentry');
      }
    });
    expect(() =>
      sendDriftToSentry(event(['getThing', 'response']), value)
    ).not.toThrow();
    await flush();
    expect(unhandled).toEqual([]);
  });

  it('never throws when reading the switch fails', () => {
    const { value, captured } = deps({
      enabled: () => {
        throw new Error('env');
      }
    });
    expect(() =>
      sendDriftToSentry(event(['getThing', 'response']), value)
    ).not.toThrow();
    expect(captured).toEqual([]);
  });
});

describe('driftSentryKey', () => {
  it('is fixed per fingerprint and never holds the fingerprint itself', () => {
    const fingerprint = ['getThing', 'response', 'response_mismatch', 'type'];
    const key = driftSentryKey(fingerprint);
    expect(key).toMatch(/^openapi_drift_sentry:v1:[0-9a-f]{64}$/);
    expect(driftSentryKey([...fingerprint])).toBe(key);
    expect(driftSentryKey([...fingerprint, '/id'])).not.toBe(key);
    // Joined with a separator, so ['ab', 'c'] and ['a', 'bc'] differ.
    expect(driftSentryKey(['ab', 'c'])).not.toBe(driftSentryKey(['a', 'bc']));
  });
});

describe('defaultDriftSentryDeps', () => {
  it('claims the key with SET NX for 24 hours', async () => {
    jest.mocked(redisSetIfAbsent).mockResolvedValue(true);
    await expect(defaultDriftSentryDeps.claim('key')).resolves.toBe(true);
    expect(redisSetIfAbsent).toHaveBeenCalledWith('key', DRIFT_SENTRY_WINDOW);
    expect(DRIFT_SENTRY_WINDOW.toSeconds()).toBe(24 * 60 * 60);
  });
});

describe('captureDriftInSentry', () => {
  it('sends a warning without request data, named by the route template', () => {
    const scope = {
      setLevel: jest.fn(),
      setFingerprint: jest.fn(),
      setTags: jest.fn(),
      setContext: jest.fn(),
      addEventProcessor: jest.fn()
    };
    jest
      .mocked(Sentry.withScope)
      .mockImplementation((callback: any) => callback(scope));
    captureDriftInSentry({
      message: 'message',
      fingerprint: ['getThing', 'request'],
      tags: { route: 'GET /things/{id}' },
      context: { path: '/id' }
    });
    expect(Sentry.captureMessage).toHaveBeenCalledWith('message');
    expect(scope.setLevel).toHaveBeenCalledWith('warning');
    expect(scope.setFingerprint).toHaveBeenCalledWith(['getThing', 'request']);
    expect(scope.setContext).toHaveBeenCalledWith('openapi_contract', {
      path: '/id'
    });
    const processor = scope.addEventProcessor.mock.calls[0][0];
    expect(
      processor({
        message: 'message',
        transaction: 'GET /things/value-not-for-logs?x=value-not-for-logs',
        request: { url: 'https://api/things/value-not-for-logs' }
      })
    ).toEqual({ message: 'message', transaction: 'GET /things/{id}' });
  });
});
