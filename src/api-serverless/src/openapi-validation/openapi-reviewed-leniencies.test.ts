import * as fs from 'node:fs';
import * as path from 'node:path';
import fc from 'fast-check';
import * as yaml from 'js-yaml';
import {
  isReviewedLeniency,
  MAX_REVIEWED_LENIENCIES,
  REVIEWED_LENIENCIES,
  reviewedLeniencyKeys
} from '@/api/openapi-validation/openapi-reviewed-leniencies';

type Spec = {
  paths: Record<string, Record<string, unknown>>;
  components: Record<string, Record<string, unknown>>;
};

type Parameter = {
  name: string;
  in: string;
  required?: boolean;
  schema?: Record<string, unknown>;
};

const METHODS = ['get', 'put', 'post', 'delete', 'patch'];

const spec = yaml.load(
  fs.readFileSync(path.join(__dirname, '..', '..', 'openapi.yaml'), 'utf8')
) as Spec;

function resolve<T>(value: unknown): T {
  const ref = (value as { $ref?: string } | undefined)?.$ref;
  if (!ref) return value as T;
  const [, , section, name] = ref.split('/');
  return resolve<T>(spec.components[section]?.[name]);
}

function operationParameters(operationId: string): Parameter[] | undefined {
  for (const item of Object.values(spec.paths)) {
    for (const method of METHODS) {
      const operation = item[method] as
        | {
            operationId?: string;
            parameters?: unknown[];
            'x-6529-router'?: { enabled?: boolean };
          }
        | undefined;
      if (operation?.operationId !== operationId) continue;
      if (operation['x-6529-router']?.enabled !== true) return undefined;
      const shared = (item.parameters as unknown[] | undefined) ?? [];
      return [...shared, ...(operation.parameters ?? [])].map((parameter) =>
        resolve<Parameter>(parameter)
      );
    }
  }
  return undefined;
}

describe('REVIEWED_LENIENCIES', () => {
  it.each(REVIEWED_LENIENCIES.map((entry) => [entry.operationId, entry]))(
    '%s names an optional query parameter whose schema has the keyword',
    (_operationId, entry) => {
      const parameters = operationParameters(entry.operationId);
      expect(parameters).toBeDefined();
      const name = /^\/([^/]+)$/.exec(entry.path)?.[1];
      const parameter = parameters?.find(
        (candidate) => candidate.in === 'query' && candidate.name === name
      );
      expect(parameter).toBeDefined();
      // Setting a parameter aside must not make the request invalid again.
      expect(parameter?.required).not.toBe(true);
      const schema = resolve<Record<string, unknown>>(parameter?.schema);
      expect(schema?.[entry.keyword]).toBeDefined();
      expect(entry.reason.trim().length).toBeGreaterThan(20);
    }
  );

  it('lists each leniency once', () => {
    expect(reviewedLeniencyKeys(REVIEWED_LENIENCIES).size).toBe(
      REVIEWED_LENIENCIES.length
    );
  });

  it('lists no more parameters per operation than one request sets aside', () => {
    const parameters = new Map<string, Set<string>>();
    for (const entry of REVIEWED_LENIENCIES) {
      const names = parameters.get(entry.operationId) ?? new Set<string>();
      names.add(entry.path);
      parameters.set(entry.operationId, names);
    }
    const over = Array.from(parameters)
      .filter(([, names]) => names.size > MAX_REVIEWED_LENIENCIES)
      .map(([operationId]) => operationId);
    expect(over).toEqual([]);
  });
});

describe('isReviewedLeniency', () => {
  const reviewed = reviewedLeniencyKeys([
    {
      operationId: 'getThings',
      location: 'query',
      path: '/page_size',
      keyword: 'maximum',
      reason: 'clamped to the maximum by the handler'
    }
  ]);

  it('matches operation, location, path and keyword exactly', () => {
    const mismatch = {
      location: 'query',
      path: '/page_size',
      keyword: 'maximum'
    };
    expect(isReviewedLeniency('getThings', mismatch, reviewed)).toBe(true);
    fc.assert(
      fc.property(
        fc.record({
          operationId: fc.constantFrom('getThings', 'getOther'),
          location: fc.constantFrom('query', 'path', 'body'),
          path: fc.constantFrom('/page_size', '/page', '/page_size/*'),
          keyword: fc.constantFrom('maximum', 'minimum', 'type')
        }),
        ({ operationId, ...candidate }) => {
          const exact =
            operationId === 'getThings' &&
            candidate.location === 'query' &&
            candidate.path === '/page_size' &&
            candidate.keyword === 'maximum';
          expect(isReviewedLeniency(operationId, candidate, reviewed)).toBe(
            exact
          );
        }
      )
    );
  });
});
