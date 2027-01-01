import fc from 'fast-check';
import { coerceRequestParameters } from '@/api/openapi-validation/openapi-request-coercion';
import type { OpenApiParameterPlan } from '@/api/openapi-validation/openapi-validation.types';

const plans: OpenApiParameterPlan[] = [
  { name: 'id', in: 'path', type: 'integer' },
  { name: 'page', in: 'query', type: 'integer' },
  { name: 'ratio', in: 'query', type: 'number' },
  { name: 'fresh', in: 'query', type: 'boolean' },
  { name: 'name', in: 'query', type: 'string' },
  { name: 'ids', in: 'query', type: 'array', items: 'integer' },
  { name: 'csv', in: 'query', type: 'array', items: 'string', explode: false }
];

describe('coerceRequestParameters', () => {
  it('converts documented parameters to their spec types', () => {
    expect(
      coerceRequestParameters(
        { id: '12' },
        {
          page: '-3',
          ratio: '1.5e2',
          fresh: 'false',
          name: '7',
          ids: ['1', '2'],
          csv: 'a,b',
          other: '5'
        },
        plans
      )
    ).toEqual({
      path: { id: 12 },
      query: {
        page: -3,
        ratio: 150,
        fresh: false,
        name: '7',
        ids: [1, 2],
        csv: ['a', 'b'],
        other: '5'
      }
    });
  });

  it('wraps a single value of an exploded array parameter', () => {
    expect(coerceRequestParameters({}, { ids: '4' }, plans).query).toEqual({
      ids: [4]
    });
  });

  it.each([
    ['page', '1.5'],
    ['page', '1e3'],
    ['page', ''],
    ['page', ' 1'],
    ['ratio', 'NaN'],
    ['ratio', 'Infinity'],
    ['fresh', 'TRUE'],
    ['fresh', '1']
  ])('leaves %s=%j as it is for the validator to report', (name, value) => {
    expect(coerceRequestParameters({}, { [name]: value }, plans).query).toEqual(
      { [name]: value }
    );
  });

  it('leaves values Express parsed into objects as they are', () => {
    const nested = { a: '1' };
    expect(
      coerceRequestParameters({}, { page: nested }, plans).query.page
    ).toBe(nested);
  });

  it('never changes its input', () => {
    const value = fc.oneof(
      fc.string(),
      fc.array(fc.string(), { maxLength: 3 }),
      fc.dictionary(fc.string(), fc.string(), { maxKeys: 2 })
    );
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom('id', 'other'), fc.string()),
        fc.dictionary(
          fc.constantFrom('page', 'ratio', 'fresh', 'ids', 'csv', 'name', 'x'),
          value
        ),
        (params, query) => {
          const before = structuredClone({ params, query });
          const coerced = coerceRequestParameters(params, query, plans);
          expect({ params, query }).toEqual(before);
          expect(coerced.path).not.toBe(params);
          expect(coerced.query).not.toBe(query);
        }
      )
    );
  });

  it('copies nothing from a missing location', () => {
    expect(coerceRequestParameters(undefined, null, plans)).toEqual({
      path: {},
      query: {}
    });
  });
});
