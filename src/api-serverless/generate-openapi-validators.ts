import Ajv, { _ } from 'ajv';
import { fullFormats } from 'ajv-formats/dist/formats';
import standaloneCode from 'ajv/dist/standalone';

// Generates the runtime contract validators for the x-6529-router operations:
// Ajv standalone code for request parameters and JSON bodies (first error
// only, since the input is untrusted) and for 200 JSON responses (all
// errors), plus a TypeScript file with each operation's documented status
// codes and parameter coercion plan. OpenAPI 3.0 schemas are converted to
// JSON Schema draft-07 first. Keywords the converter does not know fail
// generation, and so do formats Ajv does not know, anywhere in the spec.

type JsonObject = Record<string, unknown>;

export type ValidatedOperationSource = {
  readonly operationId: string;
  readonly method: string;
  readonly openApiPath: string;
  readonly responseMode: 'json' | 'raw';
  readonly operation: {
    readonly parameters?: ReadonlyArray<unknown>;
    readonly requestBody?: unknown;
    readonly responses?: Record<string, unknown>;
  };
};

export type GeneratedValidationFile = {
  relativePath: string;
  content: string;
};

type CoercionType = 'integer' | 'number' | 'boolean' | 'string';

type ParameterPlan = {
  readonly name: string;
  readonly in: 'path' | 'query';
  readonly type: CoercionType | 'array';
  readonly items?: CoercionType;
  readonly explode?: false;
};

const COMPONENT_REF_PREFIX = '#/components/schemas/';
const SPEC_SCHEMA_ID = 'spec';
const SPEC_REF_PREFIX = `${SPEC_SCHEMA_ID}#/definitions/`;
const FORMATS_MODULE = 'ajv-formats/dist/formats';
export const REQUEST_VALIDATORS_MODULE = 'openapi-request-validators';
export const RESPONSE_VALIDATORS_MODULE = 'openapi-response-validators';
export const OPERATION_CONTRACTS_MODULE = 'openapi-operation-contracts';

/** Keywords kept as they are (their values are not schemas). */
const VALUE_KEYWORDS = new Set([
  'type',
  'format',
  'enum',
  'required',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties'
]);

/**
 * Annotations, dropped. `discriminator` is dropped too: its `mapping` is not
 * supported by Ajv, and the `oneOf` it annotates still validates.
 */
const DROPPED_KEYWORDS = new Set([
  'title',
  'description',
  'example',
  'examples',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'xml',
  'externalDocs',
  'discriminator'
]);

const SCHEMA_ARRAY_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf']);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(pointer: string, message: string): never {
  throw new Error(`OpenAPI validation generation: ${message} at ${pointer}`);
}

function convertRef(ref: unknown, pointer: string): string {
  if (typeof ref !== 'string' || !ref.startsWith(COMPONENT_REF_PREFIX)) {
    fail(pointer, `unsupported $ref ${JSON.stringify(ref)}`);
  }
  return `${SPEC_REF_PREFIX}${ref.substring(COMPONENT_REF_PREFIX.length)}`;
}

function withNullable(schema: JsonObject): JsonObject {
  const type = schema.type;
  if (typeof type === 'string') {
    const nullable: JsonObject = { ...schema, type: [type, 'null'] };
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) {
      nullable.enum = [...schema.enum, null];
    }
    return nullable;
  }
  return { anyOf: [schema, { type: 'null' }] };
}

/**
 * Converts an OpenAPI 3.0 schema object to JSON Schema draft-07. `nullable`
 * also admits null in an `enum`, which is how the generated types read it.
 * Siblings of `$ref` are ignored, as OpenAPI 3.0 says, except `nullable`.
 */
export function convertOpenApiSchema(
  schema: unknown,
  pointer: string,
  propertyNames?: Set<string>
): JsonObject | boolean {
  if (typeof schema === 'boolean') {
    return schema;
  }
  if (!isObject(schema)) {
    fail(pointer, 'schema must be an object');
  }
  if (schema.$ref !== undefined) {
    const ref: JsonObject = { $ref: convertRef(schema.$ref, pointer) };
    return schema.nullable === true ? withNullable(ref) : ref;
  }
  const converted: JsonObject = {};
  for (const [keyword, value] of Object.entries(schema)) {
    const at = `${pointer}/${keyword}`;
    if (keyword.startsWith('x-') || DROPPED_KEYWORDS.has(keyword)) {
      continue;
    }
    if (keyword === 'nullable') {
      if (typeof value !== 'boolean') fail(at, 'nullable must be a boolean');
      continue;
    }
    if (VALUE_KEYWORDS.has(keyword)) {
      if (keyword === 'type' && typeof value !== 'string') {
        fail(at, 'type must be a single string in OpenAPI 3.0');
      }
      converted[keyword] = value;
    } else if (SCHEMA_ARRAY_KEYWORDS.has(keyword)) {
      if (!Array.isArray(value)) fail(at, `${keyword} must be an array`);
      converted[keyword] = value.map((item, index) =>
        convertOpenApiSchema(item, `${at}/${index}`, propertyNames)
      );
    } else if (keyword === 'items' || keyword === 'not') {
      converted[keyword] = convertOpenApiSchema(value, at, propertyNames);
    } else if (keyword === 'additionalProperties') {
      converted[keyword] =
        typeof value === 'boolean'
          ? value
          : convertOpenApiSchema(value, at, propertyNames);
    } else if (keyword === 'properties') {
      if (!isObject(value)) fail(at, 'properties must be an object');
      const properties: JsonObject = {};
      for (const [name, propertySchema] of Object.entries(value)) {
        propertyNames?.add(name);
        properties[name] = convertOpenApiSchema(
          propertySchema,
          `${at}/${name}`,
          propertyNames
        );
      }
      converted[keyword] = properties;
    } else {
      fail(at, `unsupported keyword ${keyword}`);
    }
  }
  return schema.nullable === true ? withNullable(converted) : converted;
}

/** Fails on any format Ajv does not know, wherever it appears in the spec. */
export function assertKnownFormats(document: unknown): void {
  const unknown: string[] = [];
  const visit = (value: unknown, pointer: string) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${pointer}/${index}`));
      return;
    }
    if (!isObject(value)) {
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'example' || key === 'examples' || key.startsWith('x-')) {
        continue;
      }
      if (
        key === 'format' &&
        typeof child === 'string' &&
        !Object.prototype.hasOwnProperty.call(fullFormats, child)
      ) {
        unknown.push(`${child} at ${pointer}/format`);
      }
      visit(child, `${pointer}/${key}`);
    }
  };
  visit(document, '#');
  if (unknown.length) {
    throw new Error(
      `OpenAPI validation generation: unknown formats: ${unknown.join(', ')}`
    );
  }
}

function createAjv(allErrors: boolean): Ajv {
  const ajv = new Ajv({
    allErrors,
    messages: false,
    inlineRefs: false,
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    allowUnionTypes: true,
    formats: fullFormats,
    code: {
      source: true,
      lines: true,
      formats: _`require(${FORMATS_MODULE}).fullFormats`
    }
  });
  return ajv;
}

function resolveComponent(
  schemas: JsonObject,
  schema: unknown,
  pointer: string
): JsonObject {
  let current = schema;
  for (let depth = 0; depth < 10; depth++) {
    if (!isObject(current)) fail(pointer, 'parameter schema must be an object');
    if (current.$ref === undefined) return current;
    const ref = current.$ref;
    if (typeof ref !== 'string' || !ref.startsWith(COMPONENT_REF_PREFIX)) {
      fail(pointer, `unsupported $ref ${JSON.stringify(ref)}`);
    }
    current = schemas[ref.substring(COMPONENT_REF_PREFIX.length)];
  }
  fail(pointer, 'parameter schema $ref chain is too deep');
}

function scalarCoercion(
  schemas: JsonObject,
  schema: unknown,
  pointer: string
): CoercionType {
  const resolved = resolveComponent(schemas, schema, pointer);
  const type = resolved.type;
  if (type === 'integer' || type === 'number' || type === 'boolean') {
    return type;
  }
  return 'string';
}

function parameterPlan(
  schemas: JsonObject,
  parameter: JsonObject,
  pointer: string
): ParameterPlan {
  const name = parameter.name as string;
  const location = parameter.in as 'path' | 'query';
  const schema = resolveComponent(schemas, parameter.schema ?? {}, pointer);
  if (schema.type === 'array') {
    return {
      name,
      in: location,
      type: 'array',
      items: scalarCoercion(schemas, schema.items ?? {}, `${pointer}/items`),
      ...(parameter.explode === false ? { explode: false as const } : {})
    };
  }
  return {
    name,
    in: location,
    type: scalarCoercion(schemas, schema, pointer)
  };
}

function parametersSchema(
  parameters: JsonObject[],
  pointer: string,
  propertyNames: Set<string>
): JsonObject | undefined {
  const groups: JsonObject = {};
  for (const location of ['path', 'query'] as const) {
    const inLocation = parameters.filter((param) => param.in === location);
    if (!inLocation.length) continue;
    const properties: JsonObject = {};
    const required: string[] = [];
    for (const param of inLocation) {
      const name = param.name as string;
      propertyNames.add(name);
      properties[name] = convertOpenApiSchema(
        param.schema ?? {},
        `${pointer}/${name}/schema`,
        propertyNames
      );
      if (param.required) required.push(name);
    }
    groups[location] = {
      type: 'object',
      properties,
      ...(required.length ? { required } : {})
    };
  }
  return Object.keys(groups).length
    ? { type: 'object', properties: groups }
    : undefined;
}

function jsonContentSchema(content: unknown): unknown {
  return isObject(content) && isObject(content['application/json'])
    ? content['application/json'].schema
    : undefined;
}

function exportName(kind: 'p' | 'b' | 'r', operationId: string): string {
  return `${kind}_${operationId}`;
}

export type OperationContract = {
  method: string;
  route: string;
  statusCodes: string[];
  params: ParameterPlan[];
  validatesParams: boolean;
  body?: { required: boolean };
  validatesResponse: boolean;
};

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b);
}

function renderContractsFile(
  contracts: Record<string, OperationContract>,
  propertyNames: Set<string>
): string {
  const entries = Object.keys(contracts)
    .sort(compareStrings)
    .map(
      (operationId) =>
        `  ${JSON.stringify(operationId)}: ${JSON.stringify(
          contracts[operationId]
        )}`
    );
  const names = Array.from(propertyNames)
    .sort(compareStrings)
    .map((name) => `  ${JSON.stringify(name)}`);
  return [
    '// This file is auto-generated by generate-openapi-routes.ts. Do not edit manually.',
    'import type {',
    '  OpenApiOperationContract,',
    '  OpenApiValidatorModules',
    "} from '@/api/openapi-validation/openapi-validation.types';",
    '',
    'export const openApiOperationContracts: Readonly<',
    '  Record<string, OpenApiOperationContract>',
    '> = {',
    entries.join(',\n'),
    '};',
    '',
    '/** Property and parameter names the spec defines; other keys are redacted in logs. */',
    'export const openApiPropertyNames: ReadonlySet<string> = new Set([',
    names.join(',\n'),
    ']);',
    '',
    '/** Loaded on first use, so a container that never validates never loads them. */',
    'export function loadOpenApiValidators(): OpenApiValidatorModules {',
    '  return {',
    `    request: require('./${REQUEST_VALIDATORS_MODULE}'),`,
    `    response: require('./${RESPONSE_VALIDATORS_MODULE}')`,
    '  };',
    '}',
    ''
  ].join('\n');
}

function standaloneModule(ajv: Ajv, names: string[]): string {
  const exports: Record<string, string> = {};
  for (const name of [...names].sort(compareStrings)) {
    exports[name] = name;
  }
  return [
    '// This file is auto-generated by generate-openapi-routes.ts. Do not edit manually.',
    '/* eslint-disable */',
    standaloneCode(ajv, exports),
    ''
  ].join('\n');
}

export type OpenApiValidationBuild = {
  readonly contracts: Record<string, OperationContract>;
  readonly propertyNames: Set<string>;
  readonly requestValidatorsCode: string;
  readonly responseValidatorsCode: string;
};

/** Converts the spec and compiles the validators for the given operations. */
export function buildOpenApiValidation(
  document: { components?: { schemas?: JsonObject } },
  operations: ReadonlyArray<ValidatedOperationSource>
): OpenApiValidationBuild {
  assertKnownFormats(document);
  const componentSchemas = document.components?.schemas ?? {};
  const propertyNames = new Set<string>();
  const definitions: JsonObject = {};
  for (const [name, schema] of Object.entries(componentSchemas)) {
    definitions[name] = convertOpenApiSchema(
      schema,
      `#/components/schemas/${name}`,
      propertyNames
    );
  }
  const requestAjv = createAjv(false);
  const responseAjv = createAjv(true);
  for (const ajv of [requestAjv, responseAjv]) {
    ajv.addSchema({ $id: SPEC_SCHEMA_ID, definitions });
  }

  const contracts: Record<string, OperationContract> = {};
  const requestExports: string[] = [];
  const responseExports: string[] = [];
  for (const source of operations) {
    const { operationId, operation } = source;
    if (!/^[A-Za-z_$][\w$]*$/.test(operationId)) {
      throw new Error(
        `OpenAPI validation generation: operationId ${operationId} is not a valid identifier`
      );
    }
    if (contracts[operationId]) {
      throw new Error(
        `OpenAPI validation generation: duplicate operationId ${operationId}`
      );
    }
    const pointer = `#/paths/${source.openApiPath}/${source.method}`;
    const parameters = (operation.parameters ?? []).filter(
      (param): param is JsonObject =>
        isObject(param) && (param.in === 'path' || param.in === 'query')
    );
    const paramsSchema = parametersSchema(
      parameters,
      `${pointer}/parameters`,
      propertyNames
    );
    if (paramsSchema) {
      const name = exportName('p', operationId);
      requestAjv.addSchema(paramsSchema, name);
      requestExports.push(name);
    }

    const requestBody = isObject(operation.requestBody)
      ? operation.requestBody
      : undefined;
    const bodySchema = jsonContentSchema(requestBody?.content);
    if (bodySchema !== undefined) {
      const name = exportName('b', operationId);
      requestAjv.addSchema(
        convertOpenApiSchema(
          bodySchema,
          `${pointer}/requestBody`,
          propertyNames
        ) as JsonObject,
        name
      );
      requestExports.push(name);
    }

    const responses = operation.responses ?? {};
    const successResponse = isObject(responses['200'])
      ? responses['200']
      : undefined;
    const responseSchema =
      source.responseMode === 'json'
        ? jsonContentSchema(successResponse?.content)
        : undefined;
    if (responseSchema !== undefined) {
      const name = exportName('r', operationId);
      responseAjv.addSchema(
        convertOpenApiSchema(
          responseSchema,
          `${pointer}/responses/200`,
          propertyNames
        ) as JsonObject,
        name
      );
      responseExports.push(name);
    }

    contracts[operationId] = {
      method: source.method.toUpperCase(),
      route: source.openApiPath,
      statusCodes: Object.keys(responses).sort(compareStrings),
      params: parameters.map((param, index) =>
        parameterPlan(componentSchemas, param, `${pointer}/parameters/${index}`)
      ),
      validatesParams: !!paramsSchema,
      ...(bodySchema !== undefined
        ? { body: { required: requestBody?.required === true } }
        : {}),
      validatesResponse: responseSchema !== undefined
    };
  }

  return {
    contracts,
    propertyNames,
    requestValidatorsCode: standaloneModule(requestAjv, requestExports),
    responseValidatorsCode: standaloneModule(responseAjv, responseExports)
  };
}

export function generateOpenApiValidationFiles(
  document: { components?: { schemas?: JsonObject } },
  operations: ReadonlyArray<ValidatedOperationSource>
): GeneratedValidationFile[] {
  const build = buildOpenApiValidation(document, operations);
  return [
    {
      relativePath: `${REQUEST_VALIDATORS_MODULE}.js`,
      content: build.requestValidatorsCode
    },
    {
      relativePath: `${RESPONSE_VALIDATORS_MODULE}.js`,
      content: build.responseValidatorsCode
    },
    {
      relativePath: `${OPERATION_CONTRACTS_MODULE}.ts`,
      content: renderContractsFile(build.contracts, build.propertyNames)
    }
  ];
}
