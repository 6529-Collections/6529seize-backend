// Runtime switches for the OpenAPI contract checks. Both are Lambda
// environment variables managed by the deploy workflow (see the
// `OPENAPI_*` repo variables), so they can be changed on the function
// directly as a kill switch.
//
// OPENAPI_REQUEST_VALIDATION is the master switch: anything other than `log`
// (including a missing key) means nothing is validated at all, requests or
// responses. OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE (0 to 1, default 0) only
// applies in `log` mode.
//
// OPENAPI_DRIFT_SENTRY decides whether drift also goes to Sentry: only `on`
// sends anything; `off`, a missing key or any other value sends nothing, even
// with a Sentry DSN configured. Logs and EMF lines do not depend on it.

export type OpenApiValidationMode = 'off' | 'log';

export interface OpenApiValidationSettings {
  readonly mode: OpenApiValidationMode;
  readonly responseSampleRate: number;
}

const OFF: OpenApiValidationSettings = { mode: 'off', responseSampleRate: 0 };

let cachedKey: string | undefined;
let cachedSettings: OpenApiValidationSettings = OFF;

export function parseSampleRate(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0;
}

export function parseOpenApiValidationSettings(
  requestValidation: string | undefined,
  sampleRate: string | undefined
): OpenApiValidationSettings {
  if (requestValidation?.trim() !== 'log') return OFF;
  return { mode: 'log', responseSampleRate: parseSampleRate(sampleRate) };
}

/** Read on every request; parsed only when the raw values change. */
export function getOpenApiValidationSettings(): OpenApiValidationSettings {
  const requestValidation = process.env.OPENAPI_REQUEST_VALIDATION;
  const sampleRate = process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE;
  const key = `${requestValidation ?? ''}\u0000${sampleRate ?? ''}`;
  if (key !== cachedKey) {
    cachedSettings = parseOpenApiValidationSettings(
      requestValidation,
      sampleRate
    );
    cachedKey = key;
  }
  return cachedSettings;
}

/** Read on every call, so changing the Lambda variable takes effect at once. */
export function isOpenApiDriftSentryEnabled(): boolean {
  return process.env.OPENAPI_DRIFT_SENTRY?.trim() === 'on';
}
