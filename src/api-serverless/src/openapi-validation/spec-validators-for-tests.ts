import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildOpenApiValidation,
  type ValidatedOperationSource
} from '../../generate-openapi-validators';
import type {
  OpenApiOperationValidators,
  OpenApiValidatorSet
} from '@/api/openapi-validation/openapi-validation.types';

// For tests only. The API loads its validators from
// `generated/routes/openapi-validators`, which is build output: gitignored,
// and not generated in the CI test job. Route tests that check request or
// response drift through the generated router build the same validators in
// memory from the real openapi.yaml instead:
//
//   jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
//     ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
//     loadOpenApiValidators: () =>
//       jest
//         .requireActual('@/api/openapi-validation/spec-validators-for-tests')
//         .specValidatorSet(['getSomething'])
//   }));

const yaml = require('js-yaml') as { load(value: string): unknown };

type SpecOperation = ValidatedOperationSource['operation'] & {
  readonly operationId?: string;
  readonly 'x-6529-router'?: { readonly responseMode?: string };
};

type Spec = {
  readonly paths: Record<string, Record<string, SpecOperation | undefined>>;
};

const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch']);

/** Evaluates a generated validator module; `./runtime` is its only require. */
function evaluateModule(code: string, runtime?: unknown): unknown {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    (id: string) => {
      if (id !== './runtime') throw new Error(`unexpected require ${id}`);
      return runtime;
    }
  );
  return module.exports;
}

/** The named operations' validators, as the route generator builds them. */
export function specValidatorSet(
  operationIds: ReadonlyArray<string>
): OpenApiValidatorSet {
  const spec = yaml.load(
    readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
  ) as Spec;
  const sources: ValidatedOperationSource[] = [];
  for (const [openApiPath, item] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      const operationId = operation?.operationId;
      if (!METHODS.has(method) || !operationId) continue;
      if (!operationIds.includes(operationId)) continue;
      const raw = operation['x-6529-router']?.responseMode !== undefined;
      sources.push({
        operationId,
        method,
        openApiPath,
        responseMode: raw ? 'raw' : 'json',
        declaredRawResponse: raw,
        operation
      });
    }
  }
  const missing = operationIds.filter(
    (id) => !sources.some((source) => source.operationId === id)
  );
  if (missing.length) {
    throw new Error(
      `No such operations in openapi.yaml: ${missing.join(', ')}`
    );
  }
  const build = buildOpenApiValidation(spec as never, sources);
  const runtime = evaluateModule(build.runtimeCode);
  const listed = Object.values(build.manifest.operations);
  return {
    requestValidators: listed.reduce((n, op) => n + op.request.length, 0),
    responseValidators: listed.reduce((n, op) => n + op.response.length, 0),
    load(kind, operationId) {
      const code = build.modules[operationId]?.[kind];
      if (!code) {
        throw new Error(`OpenAPI validators: no ${kind} module`);
      }
      return evaluateModule(code, runtime) as OpenApiOperationValidators;
    }
  };
}
