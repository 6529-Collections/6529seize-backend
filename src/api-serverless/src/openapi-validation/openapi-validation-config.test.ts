import { isOpenApiDriftSentryEnabled } from '@/api/openapi-validation/openapi-validation-config';

describe('isOpenApiDriftSentryEnabled', () => {
  const previous = process.env.OPENAPI_DRIFT_SENTRY;

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.OPENAPI_DRIFT_SENTRY;
    } else {
      process.env.OPENAPI_DRIFT_SENTRY = previous;
    }
  });

  it('is off when the variable is missing', () => {
    delete process.env.OPENAPI_DRIFT_SENTRY;
    expect(isOpenApiDriftSentryEnabled()).toBe(false);
  });

  it.each([
    ['on', true],
    [' on ', true],
    ['off', false],
    ['', false],
    ['ON', false],
    ['true', false],
    ['log', false]
  ])('reads %j as %j, on every call', (value, enabled) => {
    process.env.OPENAPI_DRIFT_SENTRY = 'off';
    expect(isOpenApiDriftSentryEnabled()).toBe(false);
    process.env.OPENAPI_DRIFT_SENTRY = value;
    expect(isOpenApiDriftSentryEnabled()).toBe(enabled);
  });
});
