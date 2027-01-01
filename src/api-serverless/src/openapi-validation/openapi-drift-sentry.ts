import { createHash } from 'node:crypto';
import * as Sentry from '@sentry/serverless';
import { isOpenApiDriftSentryEnabled } from '@/api/openapi-validation/openapi-validation-config';
import { redisSetIfAbsent } from '@/redis';
import { isConfigured as isSentryConfigured } from '@/sentry.context';
import { Time } from '@/time';

// Drift goes to Sentry only with OPENAPI_DRIFT_SENTRY=on, and then at most
// once per issue (its Sentry fingerprint) per window across all containers:
// whichever container first creates the issue's Redis key (SET NX EX) sends
// the event. This runs in the response's `finish` listener, so the Redis call
// is started and never awaited there; the event goes out when the reply comes
// back. A missing client, an unavailable Redis, a timeout or any other error
// sends nothing and never throws. A key whose event was then lost (a container
// frozen for good before the reply) keeps that issue out of Sentry for the
// rest of the window; logs and EMF lines still have it.

export const DRIFT_SENTRY_WINDOW = Time.hours(24);
const KEY_PREFIX = 'openapi_drift_sentry:v1:';

export interface DriftSentryEvent {
  readonly message: string;
  readonly fingerprint: string[];
  readonly tags: Record<string, string>;
  readonly context: Record<string, unknown>;
}

export interface DriftSentryDeps {
  enabled(): boolean;
  sentryConfigured(): boolean;
  /** SET NX for the window: true only when this call created the key. */
  claim(key: string): Promise<boolean | null>;
  capture(event: DriftSentryEvent): void;
}

/** The issue's Redis key; the fingerprint holds spec names only. */
export function driftSentryKey(fingerprint: ReadonlyArray<string>): string {
  const digest = createHash('sha256')
    .update(fingerprint.join('\u0000'))
    .digest('hex');
  return `${KEY_PREFIX}${digest}`;
}

/** A warning without request data, named by the route template. */
export function captureDriftInSentry(event: DriftSentryEvent): void {
  Sentry.withScope((scope) => {
    scope.setLevel('warning');
    scope.setFingerprint(event.fingerprint);
    scope.setTags(event.tags);
    scope.setContext('openapi_contract', event.context);
    // The request URL and query can hold values; the route template
    // (a tag) identifies the endpoint instead.
    scope.addEventProcessor((sentryEvent) => {
      const { request: _request, ...rest } = sentryEvent;
      return { ...rest, transaction: String(event.tags.route ?? '') };
    });
    Sentry.captureMessage(event.message);
  });
}

export const defaultDriftSentryDeps: DriftSentryDeps = {
  enabled: isOpenApiDriftSentryEnabled,
  sentryConfigured: isSentryConfigured,
  claim: (key) => redisSetIfAbsent(key, DRIFT_SENTRY_WINDOW),
  capture: captureDriftInSentry
};

/** Synchronous and fire-and-forget: never throws, never rejects. */
export function sendDriftToSentry(
  event: DriftSentryEvent,
  deps: DriftSentryDeps = defaultDriftSentryDeps
): void {
  try {
    if (!deps.enabled() || !deps.sentryConfigured()) return;
    deps
      .claim(driftSentryKey(event.fingerprint))
      .then((claimed) => {
        if (claimed === true) deps.capture(event);
      })
      .catch(() => undefined);
  } catch {
    // Reporting must never reach the request path.
  }
}
