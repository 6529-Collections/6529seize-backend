import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

type JsonNode = unknown;

type SchemaLike = {
  $ref?: unknown;
  properties?: unknown;
  allOf?: unknown;
  required?: unknown;
};

type UndeclaredRequired = {
  pointer: string;
  names: string[];
};

const SKIPPED_KEYS = new Set(['example', 'examples']);

function isRecord(value: JsonNode): value is Record<string, JsonNode> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~[01]/g, (escape) => (escape === '~1' ? '/' : '~'));
}

function resolveRef(document: JsonNode, ref: string): JsonNode {
  return ref
    .replace(/^#\//, '')
    .split('/')
    .map(decodePointerSegment)
    .reduce<JsonNode>(
      (node, key) => (isRecord(node) ? node[key] : undefined),
      document
    );
}

function collectDeclaredNames(
  document: JsonNode,
  schema: JsonNode,
  visitedRefs: Set<string>,
  names: Set<string>
): Set<string> {
  if (!isRecord(schema)) {
    return names;
  }
  const { $ref, properties, allOf } = schema as SchemaLike;
  if (typeof $ref === 'string') {
    if (!visitedRefs.has($ref)) {
      visitedRefs.add($ref);
      collectDeclaredNames(
        document,
        resolveRef(document, $ref),
        visitedRefs,
        names
      );
    }
    return names;
  }
  if (isRecord(properties)) {
    Object.keys(properties).forEach((name) => names.add(name));
  }
  if (Array.isArray(allOf)) {
    allOf.forEach((member) =>
      collectDeclaredNames(document, member, visitedRefs, names)
    );
  }
  return names;
}

function getUndeclaredRequired(
  document: JsonNode,
  schema: Record<string, JsonNode>
): string[] {
  const { required } = schema as SchemaLike;
  if (!Array.isArray(required)) {
    return [];
  }
  const declared = collectDeclaredNames(document, schema, new Set(), new Set());
  return required.filter(
    (name): name is string => typeof name === 'string' && !declared.has(name)
  );
}

/**
 * Walks every schema in the document (component schemas and inline schemas in
 * paths, properties, items and allOf members) and reports `required` names
 * that are not declared under `properties`, directly or through `allOf`.
 * Boolean `required` flags on parameters and request bodies are ignored.
 */
function findUndeclaredRequired(document: JsonNode): UndeclaredRequired[] {
  const findings: UndeclaredRequired[] = [];
  const visit = (node: JsonNode, pointer: string) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${pointer}/${index}`));
      return;
    }
    if (!isRecord(node)) {
      return;
    }
    const names = getUndeclaredRequired(document, node);
    if (names.length > 0) {
      findings.push({ pointer, names });
    }
    Object.entries(node)
      .filter(([key]) => !SKIPPED_KEYS.has(key) && !key.startsWith('x-'))
      .forEach(([key, value]) => visit(value, `${pointer}/${key}`));
  };
  visit(document, '#');
  return findings;
}

describe('OpenAPI required properties', () => {
  it('detects undeclared required names in component and inline schemas', () => {
    const document = {
      paths: {
        '/things': {
          post: {
            parameters: [{ name: 'id', in: 'query', required: true }],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['inline_missing'],
                    properties: { present: { type: 'string' } }
                  }
                }
              }
            }
          }
        }
      },
      components: {
        schemas: {
          Base: {
            type: 'object',
            properties: { inherited: { type: 'string' } }
          },
          Child: {
            type: 'object',
            required: ['own', 'inherited', 'phantom'],
            allOf: [{ $ref: '#/components/schemas/Base' }],
            properties: {
              own: { type: 'string' },
              nested: {
                type: 'object',
                required: ['deep'],
                properties: {}
              }
            },
            example: { required: ['ignored'] }
          }
        }
      }
    };

    expect(findUndeclaredRequired(document)).toEqual([
      {
        pointer:
          '#/paths//things/post/requestBody/content/application/json/schema',
        names: ['inline_missing']
      },
      { pointer: '#/components/schemas/Child', names: ['phantom'] },
      {
        pointer: '#/components/schemas/Child/properties/nested',
        names: ['deep']
      }
    ]);
  });

  it('declares every required name in openapi.yaml', () => {
    const openapi: JsonNode = parse(
      readFileSync(resolve(__dirname, 'openapi.yaml'), 'utf8')
    );

    expect(findUndeclaredRequired(openapi)).toEqual([]);
  });
});
