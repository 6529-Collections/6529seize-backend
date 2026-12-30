import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  OpenApiModuleExport,
  OpenApiOperationContract,
  OpenApiOperationValidators,
  OpenApiValidatorKind,
  OpenApiValidatorSet
} from '@/api/openapi-validation/openapi-validation.types';

// The generated validators live in a directory outside the bundle, one
// CommonJS module per operation and kind (`<operationId>.request.js`,
// `<operationId>.response.js`), so the API's cold start does not parse them
// and a container loads only the operations it validates. `manifest.json`
// lists what each module exports; it must match the bundle's contracts. A
// response module exports `r` and `k` (its unlisted response keys).

export const OPENAPI_VALIDATORS_MANIFEST = 'manifest.json';
/** What the generator allows as an operationId, so it is safe as a file name. */
const OPERATION_ID = /^[A-Za-z_$][\w$]*$/;

type ManifestOperation = Readonly<
  Record<OpenApiValidatorKind, ReadonlyArray<OpenApiModuleExport>>
>;

/** What the generator writes to `manifest.json`. */
export type OpenApiValidatorsManifest = {
  readonly operations: Readonly<Record<string, ManifestOperation>>;
};

/** What each kind of module must export for a contract. */
export function expectedValidators(
  contract: OpenApiOperationContract
): ManifestOperation {
  const request: OpenApiModuleExport[] = [];
  if (contract.validatesParams) request.push('p');
  if (contract.body) request.push('b');
  return { request, response: contract.validatesResponse ? ['r', 'k'] : [] };
}

/** `k` lists keys and is not counted as a validator. */
function validatorCount(names: ReadonlyArray<OpenApiModuleExport>): number {
  return names.filter((name) => name !== 'k').length;
}

function sameNames(
  actual: unknown,
  expected: ReadonlyArray<OpenApiModuleExport>
): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((name) => actual.includes(name))
  );
}

function readManifest(directory: string): OpenApiValidatorsManifest {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, OPENAPI_VALIDATORS_MANIFEST), 'utf8')
  ) as Partial<OpenApiValidatorsManifest> | null;
  if (typeof manifest?.operations !== 'object' || !manifest.operations) {
    throw new Error('OpenAPI validators manifest has no operations');
  }
  return manifest as OpenApiValidatorsManifest;
}

/**
 * Reads the manifest and checks it against the contracts. Modules are
 * required on `load`, one at a time. Throws when the directory or the
 * manifest is missing or does not match the contracts.
 */
export function openOpenApiValidators(
  directory: string,
  contracts: Readonly<Record<string, OpenApiOperationContract>>,
  requireModule: (file: string) => unknown = (file) => require(file)
): OpenApiValidatorSet {
  const manifest = readManifest(directory);
  const operationIds = Object.keys(contracts);
  if (Object.keys(manifest.operations).length !== operationIds.length) {
    throw new Error('OpenAPI validators do not match the operation contracts');
  }
  const expected = new Map<string, ManifestOperation>();
  let requestValidators = 0;
  let responseValidators = 0;
  for (const operationId of operationIds) {
    if (!OPERATION_ID.test(operationId)) {
      throw new Error('OpenAPI validators: invalid operationId in contracts');
    }
    const names = expectedValidators(contracts[operationId]);
    const listed = Object.getOwnPropertyDescriptor(
      manifest.operations,
      operationId
    )?.value as ManifestOperation | undefined;
    if (
      !sameNames(listed?.request, names.request) ||
      !sameNames(listed?.response, names.response)
    ) {
      throw new Error(
        'OpenAPI validators do not match the operation contracts'
      );
    }
    expected.set(operationId, names);
    requestValidators += validatorCount(names.request);
    responseValidators += validatorCount(names.response);
  }
  return {
    requestValidators,
    responseValidators,
    load(kind, operationId) {
      // Only operations from the contracts ever become a file name.
      const names = expected.get(operationId)?.[kind];
      if (!names?.length) {
        throw new Error(`OpenAPI validators: no ${kind} module`);
      }
      const exports = requireModule(
        path.join(directory, `${operationId}.${kind}.js`)
      ) as OpenApiOperationValidators;
      if (!names.every((name) => typeof exports?.[name] === 'function')) {
        throw new Error(`OpenAPI validators: incomplete ${kind} module`);
      }
      return exports;
    }
  };
}
