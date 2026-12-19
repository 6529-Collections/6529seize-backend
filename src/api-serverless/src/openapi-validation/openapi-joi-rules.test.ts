import fc from 'fast-check';
import * as Joi from 'joi';
import {
  isLogOnlyJoiRejection,
  isRefusedUnknownQueryKey,
  LOG_ONLY_JOI_TYPES,
  normalizeJoiPath,
  reviewedJoiRuleKeys
} from '@/api/openapi-validation/openapi-joi-rules';

describe('normalizeJoiPath', () => {
  it('turns array indices into *', () => {
    expect(normalizeJoiPath('string.max', ['items', 3, 'code'])).toBe(
      'items.*.code'
    );
  });

  it('hides the key the client named in object.unknown', () => {
    expect(normalizeJoiPath('object.unknown', ['meta', 'clientKey'])).toBe(
      'meta.<key>'
    );
  });

  it('hides segments that do not look like schema keys', () => {
    expect(
      normalizeJoiPath('number.base', ['scores', '0xABCDEF', 'a b', '12', 'ok'])
    ).toBe('scores.<key>.<key>.*.ok');
  });

  it('is empty without a path', () => {
    expect(normalizeJoiPath('object.missing', [])).toBe('');
    expect(normalizeJoiPath('object.missing', undefined)).toBe('');
  });

  it('never lets an arbitrary key through unless it looks like a schema key', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.string(), fc.nat()), { maxLength: 5 }),
        (path) => {
          for (const segment of normalizeJoiPath('any.invalid', path).split(
            '.'
          )) {
            expect(segment).toMatch(/^(?:\*|<key>|[A-Za-z_][\w-]{0,63}|)$/);
          }
        }
      )
    );
  });

  it('matches what Joi reports', () => {
    const { error } = Joi.object({
      items: Joi.array().items(Joi.object({ code: Joi.string().max(1) }))
    }).validate({ items: [{ code: 'ok' }] });
    const detail = error!.details[0];
    expect(normalizeJoiPath(detail.type, detail.path)).toBe('items.*.code');
  });
});

describe('isLogOnlyJoiRejection', () => {
  it.each(Array.from(LOG_ONLY_JOI_TYPES))('treats %s as log only', (type) => {
    expect(isLogOnlyJoiRejection('anyOperation', type, 'a')).toBe(true);
  });

  it.each(['any.required', 'string.max', 'any.invalid', 'string.pattern.base'])(
    'treats %s as possible drift',
    (type) => {
      expect(isLogOnlyJoiRejection('anyOperation', type, 'a')).toBe(false);
    }
  );

  it('treats reviewed (operation, type, path) entries as log only', () => {
    const reviewed = reviewedJoiRuleKeys([
      {
        operationId: 'createThing',
        type: 'any.required',
        path: 'items.*.code',
        reason: '.when() conditional'
      }
    ]);
    expect(
      isLogOnlyJoiRejection(
        'createThing',
        'any.required',
        'items.*.code',
        reviewed
      )
    ).toBe(true);
    expect(
      isLogOnlyJoiRejection(
        'createThing',
        'any.required',
        'items.*.name',
        reviewed
      )
    ).toBe(false);
    expect(
      isLogOnlyJoiRejection(
        'otherThing',
        'any.required',
        'items.*.code',
        reviewed
      )
    ).toBe(false);
  });
});

describe('isRefusedUnknownQueryKey', () => {
  it('is a top-level object.unknown on a request without a body, and nothing else', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('object.unknown', 'object.missing', 'string.max'),
        fc.constantFrom('<key>', 'filter.<key>', 'items.*.<key>', ''),
        fc.constantFrom(true, false, undefined),
        (type, path, bodyless) => {
          expect(isRefusedUnknownQueryKey({ type, path, bodyless })).toBe(
            type === 'object.unknown' && path === '<key>' && bodyless === true
          );
        }
      )
    );
  });
});
