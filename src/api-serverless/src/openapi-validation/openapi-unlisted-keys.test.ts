import fc from 'fast-check';
import {
  KNOWN_UNLISTED_KEYS,
  MAX_UNLISTED_KEY_PATHS,
  type OpenApiKeyShape,
  UNLISTED_KEY_PATH,
  type OpenApiKeyShapes,
  unlistedKeys
} from '@/api/openapi-validation/openapi-unlisted-keys';

const SECRET = 'value-not-for-logs';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function shapes(
  s: OpenApiKeyShape,
  t: Record<string, OpenApiKeyShape> = {}
): OpenApiKeyShapes {
  return { s, t };
}

function sorted(values: string[]): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

/** Listed properties, every child a scalar. */
function listed(...names: string[]): OpenApiKeyShape {
  return { p: Object.fromEntries(names.map((name) => [name, 0])) };
}

describe('unlistedKeys', () => {
  it('reports keys the shape does not list, and nothing for listed ones', () => {
    expect(
      unlistedKeys(shapes(listed('id', 'name')), {
        id: 1,
        name: SECRET,
        extra: SECRET
      })
    ).toEqual(['/extra']);
    expect(unlistedKeys(shapes(listed('id')), { id: 1 })).toEqual([]);
  });

  it('never reports the known, deliberately undocumented xTDH keys', () => {
    expect(Array.from(KNOWN_UNLISTED_KEYS)).toEqual([
      'produced_xtdh',
      'granted_xtdh'
    ]);
    expect(
      unlistedKeys(shapes({ p: { author: listed('id', 'handle') }, i: 0 }), {
        author: {
          id: 1,
          handle: SECRET,
          produced_xtdh: 5,
          granted_xtdh: 2,
          new_field: SECRET
        }
      })
    ).toEqual(['/author/new_field']);
  });

  it('walks nested objects and array items, with * for items', () => {
    const shape = shapes({
      p: {
        data: { i: { p: { id: 0, author: listed('handle') } } },
        count: 0
      }
    });
    expect(
      unlistedKeys(shape, {
        data: [
          { id: 1, author: { handle: 'a', level: 3 } },
          { id: 2, new_field: SECRET, author: null }
        ],
        count: 2
      })
    ).toEqual(['/data/*/author/level', '/data/*/new_field']);
    expect(unlistedKeys(shapes({ i: listed('a') }), [{ a: 1, b: 2 }])).toEqual([
      '/*/b'
    ]);
  });

  it('does not walk into unlisted keys', () => {
    expect(
      unlistedKeys(shapes(listed('a')), { extra: { deep: { deeper: 1 } } })
    ).toEqual(['/extra']);
  });

  it('checks no keys of a free object, but walks its listed values', () => {
    const shape = shapes({ p: { a: listed('b') }, f: 1 });
    expect(
      unlistedKeys(shape, { a: { b: 1, c: 2 }, anything: { d: 1 } })
    ).toEqual(['/a/c']);
  });

  it('ignores values whose type the shape does not describe', () => {
    expect(unlistedKeys(shapes(listed('a')), [{ b: 1 }])).toEqual([]);
    expect(unlistedKeys(shapes({ i: 0 }), { b: 1 })).toEqual([]);
    expect(unlistedKeys(shapes(listed('a')), 'text')).toEqual([]);
    expect(unlistedKeys(shapes(listed('a')), null)).toEqual([]);
    expect(unlistedKeys(shapes(0), { b: 1 })).toEqual([]);
  });

  it('follows named shapes, recursive ones included, and treats a missing name as unchecked', () => {
    const tree = shapes('Node', {
      Node: { p: { name: 0, children: { i: 'Node' } } }
    });
    expect(
      unlistedKeys(tree, {
        name: 'root',
        children: [
          { name: 'a', children: [{ name: 'b', children: [], x: SECRET }] }
        ]
      })
    ).toEqual(['/children/*/children/*/x']);
    expect(unlistedKeys(shapes('Missing'), { b: 1 })).toEqual([]);
    expect(
      unlistedKeys(shapes('A', { A: 'B', B: listed('a') }), { b: 1 })
    ).toEqual([]);
  });

  it('writes keys that are not identifiers as <key>', () => {
    expect(
      unlistedKeys(shapes({ p: { 'x-y': listed('a') } }), {
        'x-y': { a: 1, b: 2 },
        [SECRET]: 1,
        '0x123': 1,
        ['a'.repeat(65)]: 1,
        _ok_1: 1,
        '*': 1,
        'a/b': 1
      })
    ).toEqual(['/<key>/b', '/<key>', '/_ok_1']);
  });

  it('checks own keys only, so prototype names are reported, not trusted', () => {
    const value = JSON.parse('{"constructor":1,"__proto__":{"a":1},"id":1}');
    expect(sorted(unlistedKeys(shapes(listed('id')), value))).toEqual([
      '/__proto__',
      '/constructor'
    ]);
    const shape = JSON.parse('{"s":{"p":{"__proto__":{"p":{"a":0}}}},"t":{}}');
    expect(
      unlistedKeys(shape, JSON.parse('{"__proto__":{"a":1,"b":2}}'))
    ).toEqual(['/__proto__/b']);
  });

  it('reports a path once, however many items repeat it', () => {
    const items = Array.from({ length: 100 }, (_, id) => ({ id, extra: id }));
    expect(unlistedKeys(shapes({ i: listed('id') }), items)).toEqual([
      '/*/extra'
    ]);
  });

  it(`returns at most ${MAX_UNLISTED_KEY_PATHS} paths`, () => {
    const value = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`k${index}`, index])
    );
    const paths = unlistedKeys(shapes(listed()), value);
    expect(paths).toHaveLength(MAX_UNLISTED_KEY_PATHS);
    expect(paths[0]).toBe('/k0');
  });

  it('never returns a value', () => {
    const value = {
      [SECRET]: SECRET,
      a: { [SECRET]: [SECRET], b: SECRET },
      list: [{ [SECRET]: SECRET }]
    };
    const paths = unlistedKeys(
      shapes({ p: { a: listed('b'), list: { i: listed() } } }),
      value
    );
    expect(paths).toEqual(['/<key>', '/a/<key>', '/list/*/<key>']);
    expect(JSON.stringify(paths)).not.toContain(SECRET);
  });
});

/** Every unlisted key path, uncapped: the walker's specification. */
function allUnlistedPaths(
  table: Record<string, OpenApiKeyShape>,
  shape: OpenApiKeyShape,
  value: unknown,
  path: string
): string[] {
  const resolved = typeof shape === 'string' ? (table[shape] ?? 0) : shape;
  if (resolved === 0 || typeof resolved === 'string') return [];
  if (typeof value !== 'object' || value === null) return [];
  if (Array.isArray(value)) {
    return resolved.i === undefined
      ? []
      : value.flatMap((item) =>
          allUnlistedPaths(table, resolved.i!, item, `${path}/*`)
        );
  }
  const properties = resolved.p;
  if (!properties) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const segment = IDENTIFIER.test(key) ? key : '<key>';
    if (!Object.keys(properties).includes(key)) {
      return resolved.f === 1 ? [] : [`${path}/${segment}`];
    }
    return allUnlistedPaths(
      table,
      properties[key],
      child,
      `${path}/${segment}`
    );
  });
}

describe('unlistedKeys properties', () => {
  const names = ['id', 'name', 'items', 'child', 'meta'];
  const key = fc.oneof(fc.constantFrom(...names), fc.string({ maxLength: 8 }));

  const valueArbitrary = fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.jsonValue({ maxDepth: 1 }),
      fc.array(tie('value'), { maxLength: 4 }),
      fc.dictionary(key, tie('value'), { maxKeys: 6 })
    )
  })).value;

  const shapeArbitrary = fc.letrec<{ shape: OpenApiKeyShape }>((tie) => ({
    shape: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.constant<OpenApiKeyShape>(0),
      fc.constant<OpenApiKeyShape>('Self'),
      fc
        .record(
          {
            p: fc.dictionary(fc.constantFrom(...names), tie('shape'), {
              maxKeys: names.length
            }),
            f: fc.constant<1>(1),
            i: tie('shape')
          },
          { requiredKeys: [] }
        )
        .map((shape) => shape as OpenApiKeyShape)
    )
  })).shape;

  it('reports only unlisted keys, in walk order, at most the cap', () => {
    fc.assert(
      fc.property(shapeArbitrary, valueArbitrary, (shape, value) => {
        const table = { Self: shape };
        const expected = Array.from(
          new Set(allUnlistedPaths(table, shape, value, ''))
        );
        const actual = unlistedKeys({ s: shape, t: table }, value);
        expect(actual.length).toBeLessThanOrEqual(MAX_UNLISTED_KEY_PATHS);
        for (const path of actual) {
          expect(expected).toContain(path);
          // The reporter drops anything else; the walker must never need it.
          expect(path).toMatch(UNLISTED_KEY_PATH);
        }
        // The first distinct paths in walk order: all of them up to the cap.
        expect(actual).toEqual(expected.slice(0, MAX_UNLISTED_KEY_PATHS));
      }),
      { numRuns: 500 }
    );
  });

  it('never reports a listed key, whatever the values', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...names)),
        fc.dictionary(key, fc.jsonValue({ maxDepth: 2 })),
        (listedNames, value) => {
          const actual = unlistedKeys(shapes(listed(...listedNames)), value);
          for (const path of actual) {
            expect(listedNames.map((name) => `/${name}`)).not.toContain(path);
          }
          const unlisted = Object.keys(value).filter(
            (name) => !listedNames.includes(name)
          );
          expect(actual.length).toBe(
            Math.min(
              new Set(
                unlisted.map((name) => (IDENTIFIER.test(name) ? name : '<key>'))
              ).size,
              MAX_UNLISTED_KEY_PATHS
            )
          );
        }
      )
    );
  });
});
