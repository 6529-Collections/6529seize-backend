import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

/**
 * A parameter or property whose description says it also takes a chain id
 * must have a schema that accepts one: a spec-driven client or validator
 * goes by the schema, not the description. The API's own validators see the
 * request after `chainIdInputs` has rewritten it, and the handlers still
 * check the 6529.io id they expect.
 */

const CHAIN_ID = `0x${'ab'.repeat(32)}`;
const SAYS_CHAIN_ID = /also takes the chain id/i;

interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly format?: string;
  readonly pattern?: string;
  readonly maxLength?: number;
  readonly items?: Schema;
  readonly description?: string;
  readonly properties?: Record<string, Schema>;
}
interface Parameter {
  readonly $ref?: string;
  readonly name: string;
  readonly in: string;
  readonly description?: string;
  readonly schema?: Schema;
}
interface Spec {
  readonly paths: Record<
    string,
    Record<string, { parameters?: Parameter[] }> & { parameters?: Parameter[] }
  >;
  readonly components: { readonly schemas: Record<string, Schema> };
}

const spec = yaml.load(
  readFileSync(path.join(__dirname, '..', '..', 'openapi.yaml'), 'utf8')
) as Spec;

function resolved<T extends { $ref?: string }>(node: T): T {
  let current: any = node;
  while (current?.$ref) {
    current = current.$ref
      .split('/')
      .slice(1)
      .reduce((parent: any, key: string) => parent[key], spec);
  }
  return current;
}

/** Why the schema rejects a chain id, or null when it takes one. */
function rejection(schema: Schema): string | null {
  const s = resolved(schema);
  if (s.type === 'array' && s.items) return rejection(s.items);
  if (s.format === 'uuid') return 'format: uuid';
  if (s.pattern && !new RegExp(s.pattern).test(CHAIN_ID)) {
    return `pattern ${s.pattern}`;
  }
  if (s.maxLength !== undefined && s.maxLength < CHAIN_ID.length) {
    return `maxLength ${s.maxLength}`;
  }
  return null;
}

/** Each parameter and schema property that says it takes a chain id. */
function describedSlots(): { where: string; schema: Schema }[] {
  const slots: { where: string; schema: Schema }[] = [];
  for (const [route, item] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (method === 'parameters' || !operation || !('parameters' in operation))
        continue;
      const parameters = [
        ...(item.parameters ?? []),
        ...(operation.parameters ?? [])
      ].map(resolved);
      for (const parameter of parameters) {
        if (!SAYS_CHAIN_ID.test(parameter.description ?? '')) continue;
        slots.push({
          where: `${method.toUpperCase()} ${route} ${parameter.in}:${parameter.name}`,
          schema: parameter.schema ?? {}
        });
      }
    }
  }
  for (const [name, schema] of Object.entries(spec.components.schemas)) {
    for (const [property, value] of Object.entries(schema.properties ?? {})) {
      if (!SAYS_CHAIN_ID.test(value.description ?? '')) continue;
      slots.push({ where: `${name}.${property}`, schema: value });
    }
  }
  return slots;
}

describe('openapi.yaml slots that take a chain id', () => {
  const slots = describedSlots();

  it('finds the described slots', () => {
    expect(slots.length).toBeGreaterThan(200);
  });

  it('accept one in their schema', () => {
    const rejecting = slots.flatMap(({ where, schema }) => {
      const why = rejection(schema);
      return why ? [`${where}: ${why}`] : [];
    });
    expect(rejecting).toEqual([]);
  });

  it('would catch a schema that rejects one', () => {
    expect(rejection({ type: 'string', format: 'uuid' })).toBe('format: uuid');
    expect(
      rejection({ type: 'array', items: { type: 'string', maxLength: 36 } })
    ).toBe('maxLength 36');
    expect(rejection({ type: 'string', pattern: '^[0-9a-f-]{36}$' })).toBe(
      'pattern ^[0-9a-f-]{36}$'
    );
  });
});
