import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  type OpenApiDocument,
  withPathItemParameters
} from '../../generate-openapi-routes';
import {
  generateOpenApiValidationFiles,
  VALIDATORS_DIRECTORY,
  type ValidatedOperationSource
} from '../../generate-openapi-validators';
import { openApiOperationContracts } from '@/api/generated/routes/openapi-operation-contracts';
import type {
  OpenApiOperationContract,
  OpenApiOperationValidators,
  OpenApiValidatorKind,
  OpenApiValidatorSet
} from '@/api/openapi-validation/openapi-validation.types';
import {
  expectedValidators,
  openOpenApiValidators
} from '@/api/openapi-validation/openapi-validator-files';
import { newSpecValidatorsDirectory } from '@/api/openapi-validation/spec-validators-directory-for-tests';

// For tests only. The API loads its validators from
// `generated/routes/openapi-validators`, which is build output: gitignored,
// and not generated in the CI test job. Route tests that check request or
// response drift through the generated router build the named operations'
// validators from the real openapi.yaml instead, and load them with the
// API's own loader:
//
//   jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
//     ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
//     loadOpenApiValidators: () =>
//       jest
//         .requireActual('@/api/openapi-validation/spec-validators-for-tests')
//         .specValidatorSet(['getSomething'])
//   }));
//
// `lazySpecValidatorSet()` does the same for every operation, building each
// one's validators the first time a request reaches it.
//
// The modules stay on disk until the test run ends
// (`spec-validators-directory-for-tests.ts`): the walk for unlisted response
// keys requires `./runtime` the first time it runs, after loading.

const yaml = require('js-yaml') as { load(value: string): unknown };

type Spec = OpenApiDocument;

const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;
const KINDS: ReadonlyArray<OpenApiValidatorKind> = ['request', 'response'];

function operationSources(
  spec: Spec,
  operationIds: ReadonlyArray<string>
): ValidatedOperationSource[] {
  const sources: ValidatedOperationSource[] = [];
  const componentParameters = spec.components?.parameters ?? {};
  for (const [openApiPath, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      const own = item[method];
      const operationId = own?.operationId;
      if (!own || !operationId || !operationIds.includes(operationId)) continue;
      // As the route generator does: a path item's parameters apply to
      // each of its operations.
      const operation = withPathItemParameters(
        own,
        item.parameters,
        componentParameters
      );
      const raw = operation['x-6529-router']?.responseMode === 'raw';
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
  return sources;
}

function readSpec(): Spec {
  return yaml.load(
    readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
  ) as Spec;
}

/**
 * The named operations' validators, built as `generate` builds them and
 * loaded through `openOpenApiValidators`, which checks them against the
 * generated contracts. Every module is loaded here; the folder is kept for
 * what the modules require later.
 */
export function specValidatorSet(
  operationIds: ReadonlyArray<string>,
  spec: Spec = readSpec()
): OpenApiValidatorSet {
  const sources = operationSources(spec, operationIds);
  const known = new Set(Object.keys(openApiOperationContracts));
  const missing = operationIds.filter(
    (id) =>
      !sources.some((source) => source.operationId === id) || !known.has(id)
  );
  if (missing.length) {
    throw new Error(`Unknown operations: ${missing.join(', ')}`);
  }
  const contracts: Record<string, OpenApiOperationContract> = {};
  for (const id of operationIds) contracts[id] = openApiOperationContracts[id];

  const directory = newSpecValidatorsDirectory();
  const prefix = `${VALIDATORS_DIRECTORY}/`;
  for (const file of generateOpenApiValidationFiles(spec as never, sources)) {
    if (!file.relativePath.startsWith(prefix)) continue;
    const target = join(directory, file.relativePath.slice(prefix.length));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, 'utf8');
  }
  const set = openOpenApiValidators(directory, contracts);
  const loaded = new Map<string, OpenApiOperationValidators>();
  for (const id of operationIds) {
    const names = expectedValidators(contracts[id]);
    for (const kind of KINDS) {
      if (names[kind].length) loaded.set(`${kind}:${id}`, set.load(kind, id));
    }
  }
  return {
    requestValidators: set.requestValidators,
    responseValidators: set.responseValidators,
    load(kind, operationId) {
      const validators = loaded.get(`${kind}:${operationId}`);
      if (!validators) {
        throw new Error(`OpenAPI validators: no ${kind} module`);
      }
      return validators;
    }
  };
}

/**
 * Every operation's validators, each built from openapi.yaml the first time
 * it is loaded, so a route test needs no list of the operations it calls.
 */
export function lazySpecValidatorSet(): OpenApiValidatorSet {
  let spec: Spec | undefined;
  const built = new Map<string, OpenApiValidatorSet>();
  let requestValidators = 0;
  let responseValidators = 0;
  for (const contract of Object.values(openApiOperationContracts)) {
    const names = expectedValidators(contract);
    requestValidators += names.request.length;
    responseValidators += names.response.length;
  }
  return {
    requestValidators,
    responseValidators,
    load(kind, operationId) {
      let set = built.get(operationId);
      if (!set) {
        spec ??= readSpec();
        set = specValidatorSet([operationId], spec);
        built.set(operationId, set);
      }
      return set.load(kind, operationId);
    }
  };
}
