import {
  assertNamesResolve,
  OpenApiKeyShapeBuilder
} from './generate-openapi-key-shapes';
import { convertOpenApiSchema } from './generate-openapi-validators';
import {
  type OpenApiKeyShapes,
  unlistedKeys
} from '@/api/openapi-validation/openapi-unlisted-keys';

type Schemas = Record<string, unknown>;

/** Key shapes of an OpenAPI 3.0 response schema, converted as the generator does. */
function keyShapes(
  schema: unknown,
  components: Schemas = {}
): OpenApiKeyShapes {
  const definitions = Object.fromEntries(
    Object.entries(components).map(([name, component]) => [
      name,
      convertOpenApiSchema(component, `#/components/schemas/${name}`)
    ])
  );
  return new OpenApiKeyShapeBuilder(definitions).build(
    convertOpenApiSchema(schema, '#')
  );
}

/** What `k` reports for `value` under the response schema. */
function unlisted(
  schema: unknown,
  value: unknown,
  components: Schemas = {}
): string[] {
  // Through JSON, as the generated module carries its shapes.
  const shapes = JSON.parse(JSON.stringify(keyShapes(schema, components)));
  return unlistedKeys(shapes, value);
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const object = (properties: Schemas, extra: Schemas = {}) => ({
  type: 'object',
  properties,
  ...extra
});

const string = { type: 'string' };

describe('OpenApiKeyShapeBuilder', () => {
  it('lists properties, and reports keys that are not listed', () => {
    const schema = object({ id: { type: 'integer' }, name: string });
    expect(keyShapes(schema)).toEqual({ s: { p: { id: 0, name: 0 } }, t: {} });
    expect(unlisted(schema, { id: 1, name: 'a', extra: 'b' })).toEqual([
      '/extra'
    ]);
    expect(unlisted(schema, { id: 1 })).toEqual([]);
  });

  it('walks nested objects and arrays', () => {
    const schema = object({
      data: {
        type: 'array',
        items: object({ id: string, author: object({ handle: string }) })
      }
    });
    expect(
      unlisted(schema, {
        data: [{ id: 'a', author: { handle: 'h', level: 1 }, new_field: 1 }],
        next: true
      })
    ).toEqual(['/data/*/author/level', '/data/*/new_field', '/next']);
    expect(
      unlisted({ type: 'array', items: object({ a: string }) }, [{ b: 1 }])
    ).toEqual(['/*/b']);
  });

  it('reads nullable objects and nullable refs like the plain ones', () => {
    const components = { Thing: object({ a: string }) };
    for (const schema of [
      object({ a: string }, { nullable: true }),
      { ...ref('Thing'), nullable: true },
      { allOf: [ref('Thing')], nullable: true }
    ]) {
      expect(unlisted(schema, { a: 'x', b: 'y' }, components)).toEqual(['/b']);
      expect(unlisted(schema, null, components)).toEqual([]);
    }
  });

  it('takes the union of allOf branches, own properties included', () => {
    const components = {
      Base: object({ id: string }),
      Extended: {
        type: 'object',
        allOf: [ref('Base')],
        properties: { extra: string }
      }
    };
    expect(
      unlisted(ref('Extended'), { id: 1, extra: 2, other: 3 }, components)
    ).toEqual(['/other']);
    expect(
      unlisted(
        { allOf: [ref('Base'), object({ more: string })] },
        { id: 1, more: 2, other: 3 },
        components
      )
    ).toEqual(['/other']);
    // An object type without properties does not free its allOf.
    expect(
      unlisted(
        { type: 'object', allOf: [ref('Base')] },
        { id: 1, other: 3 },
        components
      )
    ).toEqual(['/other']);
  });

  it('takes the union of oneOf and anyOf branches, merging same-named keys', () => {
    const components = {
      A: object({ kind: string, child: object({ a: string }) }),
      B: object({ kind: string, child: object({ b: string }) })
    };
    for (const keyword of ['oneOf', 'anyOf']) {
      expect(
        unlisted(
          { [keyword]: [ref('A'), ref('B')] },
          { kind: 'A', child: { a: 1, b: 2, c: 3 }, other: 4 },
          components
        )
      ).toEqual(['/child/c', '/other']);
    }
    expect(
      unlisted(
        { oneOf: [string, object({ a: string })] },
        { a: 1, b: 2 },
        components
      )
    ).toEqual(['/b']);
  });

  it('frees an object with additionalProperties true or a schema, but walks its listed values', () => {
    for (const additionalProperties of [true, { type: 'integer' }, {}]) {
      const schema = object(
        { a: object({ b: string }) },
        { additionalProperties }
      );
      expect(
        unlisted(schema, { a: { b: 1, c: 2 }, anything: { d: 1 } })
      ).toEqual(['/a/c']);
    }
    expect(
      keyShapes(object({ a: string }, { additionalProperties: true })).s
    ).toBe(0);
  });

  it('frees an object without properties, and a union with a free branch', () => {
    const components = { A: object({ a: string }) };
    expect(keyShapes({ type: 'object' }).s).toBe(0);
    expect(unlisted({ type: 'object' }, { anything: 1 })).toEqual([]);
    expect(
      unlisted(
        { oneOf: [{ type: 'object' }, ref('A')] },
        { a: 1, b: 2 },
        components
      )
    ).toEqual([]);
    expect(
      unlisted(
        { anyOf: [object({}, { additionalProperties: true }), ref('A')] },
        { a: 1, b: 2 },
        components
      )
    ).toEqual([]);
  });

  it('frees a union with an unconstrained anyOf or oneOf branch, but not allOf or required-only branches', () => {
    const components = { A: object({ a: string }) };
    for (const keyword of ['oneOf', 'anyOf']) {
      for (const open of [{}, { description: 'Anything' }]) {
        expect(
          unlisted({ [keyword]: [ref('A'), open] }, { a: 1, b: 2 }, components)
        ).toEqual([]);
      }
    }
    expect(
      unlisted(
        { allOf: [ref('A'), { description: 'Annotated' }] },
        { a: 1, b: 2 },
        components
      )
    ).toEqual(['/b']);
    expect(
      unlisted(
        {
          ...object({ a: string, c: string }),
          oneOf: [{ required: ['a'] }, { required: ['c'] }]
        },
        { a: 'x', b: 2 }
      )
    ).toEqual(['/b']);
  });

  it('lists no keys for scalars and untyped values', () => {
    for (const schema of [string, { type: 'integer' }, {}, { enum: ['a'] }]) {
      expect(keyShapes(schema)).toEqual({ s: 0, t: {} });
    }
  });

  it('names recursive components once, and only what the response reaches', () => {
    const components = {
      Node: object({
        name: string,
        children: { type: 'array', items: ref('Node') },
        parent: { ...ref('Node'), nullable: true }
      }),
      Unused: object({ x: string })
    };
    const shapes = keyShapes(ref('Node'), components);
    expect(shapes).toEqual({
      s: 'Node',
      t: {
        Node: { p: { name: 0, children: { i: 'Node' }, parent: 'Node' } }
      }
    });
    expect(
      unlisted(
        ref('Node'),
        {
          name: 'root',
          parent: { name: 'p', extra: 1 },
          children: [{ name: 'a', children: [{ name: 'b', x: 1 }] }]
        },
        components
      )
    ).toEqual(['/parent/extra', '/children/*/children/*/x']);
  });

  it('ends on mutually recursive components and on recursive unions', () => {
    const components = {
      A: object({ a: string, next: ref('B') }),
      B: object({ b: string, next: ref('A') }),
      C: object({ c: string, next: { oneOf: [ref('C'), ref('D')] } }),
      D: object({ d: string, next: { oneOf: [ref('D'), ref('C')] } }),
      Loop: { allOf: [ref('Loop')] }
    };
    expect(
      unlisted(
        ref('A'),
        { a: 1, next: { b: 1, next: { a: 1, x: 1 } } },
        components
      )
    ).toEqual(['/next/next/x']);
    expect(
      unlisted(
        ref('C'),
        { c: 1, next: { d: 1, c: 1, next: { c: 1, d: 1, x: 1 } } },
        components
      )
    ).toEqual(['/next/next/x']);
    // The union of C and D refers to itself, so it gets a name.
    const names = Object.keys(keyShapes(ref('C'), components).t);
    expect(names).toContain('C');
    expect(names.filter((name) => name.startsWith('~'))).toHaveLength(1);
    expect(keyShapes(ref('Loop'), components)).toEqual({ s: 0, t: {} });
  });

  it('writes keys that are not identifiers as <key>, listed or not', () => {
    const schema = object({
      'x-y': object({ a: string }),
      ok_name: object({ a: string })
    });
    expect(
      unlisted(schema, {
        'x-y': { a: 1, b: 2 },
        ok_name: { c: 3 },
        'bad key': 1,
        '0x1': 1
      })
    ).toEqual(['/<key>/b', '/ok_name/c', '/<key>']);
  });

  it('fails on a ref it cannot resolve', () => {
    expect(() =>
      new OpenApiKeyShapeBuilder({}).build({ $ref: 'other.json#/X' })
    ).toThrow('unsupported $ref other.json#/X');
  });
});

describe('assertNamesResolve', () => {
  it('accepts shapes whose names are all in the table', () => {
    expect(() =>
      assertNamesResolve({
        s: { p: { a: 'A', list: { i: 'A' } } },
        t: { A: { p: { self: 'A', x: 0 } } }
      })
    ).not.toThrow();
  });

  it('fails on a name the table does not hold, at the root, in a property, in items or in the table', () => {
    for (const shapes of [
      { s: 'Missing', t: {} },
      { s: { p: { a: 'Missing' } }, t: {} },
      { s: { i: 'Missing' }, t: {} },
      { s: 'A', t: { A: { p: { b: 'Missing' } } } },
      { s: 'toString', t: {} }
    ] as OpenApiKeyShapes[]) {
      expect(() => assertNamesResolve(shapes)).toThrow(/unresolved name/);
    }
  });
});
