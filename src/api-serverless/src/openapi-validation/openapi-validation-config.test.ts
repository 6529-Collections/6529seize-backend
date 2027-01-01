import fc from 'fast-check';
import {
  isOpenApiDriftSentryEnabled,
  isOpenApiUnlistedResponseKeysEnabled,
  parseUnlistedResponseKeysSwitch
} from '@/api/openapi-validation/openapi-validation-config';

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

describe('isOpenApiUnlistedResponseKeysEnabled', () => {
  const previous = process.env.OPENAPI_UNLISTED_RESPONSE_KEYS;

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.OPENAPI_UNLISTED_RESPONSE_KEYS;
    } else {
      process.env.OPENAPI_UNLISTED_RESPONSE_KEYS = previous;
    }
  });

  it('is on when the variable is missing', () => {
    delete process.env.OPENAPI_UNLISTED_RESPONSE_KEYS;
    expect(isOpenApiUnlistedResponseKeysEnabled()).toBe(true);
  });

  it.each([
    ['off', false],
    [' off ', false],
    ['OFF', false],
    ['on', true],
    ['', true],
    ['false', true],
    ['0', true]
  ])('reads %j as %j, on every call', (value, enabled) => {
    process.env.OPENAPI_UNLISTED_RESPONSE_KEYS = 'on';
    expect(isOpenApiUnlistedResponseKeysEnabled()).toBe(true);
    process.env.OPENAPI_UNLISTED_RESPONSE_KEYS = value;
    expect(isOpenApiUnlistedResponseKeysEnabled()).toBe(enabled);
  });

  it('is off for off in any case with spaces around, and on otherwise', () => {
    const space = fc.stringOf(fc.constantFrom(' ', '\t', '\n'));
    const off = fc
      .array(fc.boolean(), { minLength: 3, maxLength: 3 })
      .map((upper) =>
        ['o', 'f', 'f']
          .map((letter, index) =>
            upper[index] ? letter.toUpperCase() : letter
          )
          .join('')
      );
    fc.assert(
      fc.property(space, off, space, (before, word, after) => {
        expect(
          parseUnlistedResponseKeysSwitch(`${before}${word}${after}`)
        ).toBe(false);
      })
    );
    fc.assert(
      fc.property(
        fc.string().filter((raw) => !/^\s*off\s*$/i.test(raw)),
        (raw) => {
          expect(parseUnlistedResponseKeysSwitch(raw)).toBe(true);
        }
      )
    );
    expect(parseUnlistedResponseKeysSwitch(undefined)).toBe(true);
  });
});
