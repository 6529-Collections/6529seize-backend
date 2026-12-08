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

function hasOwn(object: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(object, key) !== undefined;
}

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

function isDroppedKeyword(keyword: string): boolean {
  return keyword.startsWith('x-') || DROPPED_KEYWORDS.has(keyword);
}

type KeywordConverter = (
  value: unknown,
  at: string,
  propertyNames?: Set<string>
) => unknown;

function convertSchemaArray(
  value: unknown,
  at: string,
  propertyNames?: Set<string>
): unknown {
  if (!Array.isArray(value)) fail(at, 'must be an array');
  return value.map((item, index) =>
    convertOpenApiSchema(item, `${at}/${index}`, propertyNames)
  );
}

function convertProperties(
  value: unknown,
  at: string,
  propertyNames?: Set<string>
): unknown {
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
  return properties;
}

/** Keywords whose values are schemas, by how they convert. */
const SCHEMA_KEYWORDS = new Map<string, KeywordConverter>([
  ['allOf', convertSchemaArray],
  ['anyOf', convertSchemaArray],
  ['oneOf', convertSchemaArray],
  ['items', convertOpenApiSchema],
  ['not', convertOpenApiSchema],
  [
    'additionalProperties',
    (value, at, propertyNames) =>
      typeof value === 'boolean'
        ? value
        : convertOpenApiSchema(value, at, propertyNames)
  ],
  ['properties', convertProperties]
]);

function convertValueKeyword(
  keyword: string,
  value: unknown,
  at: string
): unknown {
  if (keyword === 'type' && typeof value !== 'string') {
    fail(at, 'type must be a single string in OpenAPI 3.0');
  }
  return value;
}

/**
 * OpenAPI 3.0 writes an exclusive bound as `minimum: n, exclusiveMinimum:
 * true`; draft-07 writes it as `exclusiveMinimum: n`.
 */
function convertBooleanExclusive(
  schema: JsonObject,
  converted: JsonObject,
  bound: 'minimum' | 'maximum',
  exclusive: 'exclusiveMinimum' | 'exclusiveMaximum',
  pointer: string
): void {
  const flag = schema[exclusive];
  if (typeof flag !== 'boolean') return;
  delete converted[exclusive];
  if (!flag) return;
  if (typeof schema[bound] !== 'number') {
    fail(`${pointer}/${exclusive}`, `${exclusive}: true needs a ${bound}`);
  }
  converted[exclusive] = schema[bound];
  delete converted[bound];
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
  if (schema.nullable !== undefined && typeof schema.nullable !== 'boolean') {
    fail(`${pointer}/nullable`, 'nullable must be a boolean');
  }
  const converted: JsonObject = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === 'nullable' || isDroppedKeyword(keyword)) continue;
    const at = `${pointer}/${keyword}`;
    if (VALUE_KEYWORDS.has(keyword)) {
      converted[keyword] = convertValueKeyword(keyword, value, at);
      continue;
    }
    const convert = SCHEMA_KEYWORDS.get(keyword);
    if (!convert) fail(at, `unsupported keyword ${keyword}`);
    converted[keyword] = convert(value, at, propertyNames);
  }
  convertBooleanExclusive(
    schema,
    converted,
    'minimum',
    'exclusiveMinimum',
    pointer
  );
  convertBooleanExclusive(
    schema,
    converted,
    'maximum',
    'exclusiveMaximum',
    pointer
  );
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
        !hasOwn(fullFormats, child)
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

type OpenApiValidationDocument = {
  components?: { schemas?: JsonObject; parameters?: JsonObject };
};

const COMPONENT_PARAMETER_REF_PREFIX = '#/components/parameters/';

/** Builder state shared by every operation. */
type ValidationBuilder = {
  readonly document: OpenApiValidationDocument;
  readonly componentSchemas: JsonObject;
  readonly propertyNames: Set<string>;
  readonly requestAjv: Ajv;
  readonly responseAjv: Ajv;
  readonly contracts: Record<string, OperationContract>;
  readonly requestExports: string[];
  readonly responseExports: string[];
};

function assertOperationId(
  builder: ValidationBuilder,
  operationId: string
): void {
  if (!/^[A-Za-z_$][\w$]*$/.test(operationId)) {
    throw new Error(
      `OpenAPI validation generation: operationId ${operationId} is not a valid identifier`
    );
  }
  if (builder.contracts[operationId]) {
    throw new Error(
      `OpenAPI validation generation: duplicate operationId ${operationId}`
    );
  }
}

/** Path and query parameters, with `#/components/parameters` refs resolved. */
function operationParameters(
  builder: ValidationBuilder,
  operation: ValidatedOperationSource['operation'],
  pointer: string
): JsonObject[] {
  return (operation.parameters ?? [])
    .map((param, index) => {
      if (!isObject(param) || param.$ref === undefined) return param;
      const ref = param.$ref;
      const at = `${pointer}/${index}`;
      if (
        typeof ref !== 'string' ||
        !ref.startsWith(COMPONENT_PARAMETER_REF_PREFIX)
      ) {
        fail(at, `unsupported parameter $ref ${JSON.stringify(ref)}`);
      }
      const resolved =
        builder.document.components?.parameters?.[
          ref.substring(COMPONENT_PARAMETER_REF_PREFIX.length)
        ];
      if (!isObject(resolved) || resolved.$ref !== undefined) {
        fail(at, `parameter $ref ${ref} does not resolve to a parameter`);
      }
      return resolved;
    })
    .filter(
      (param): param is JsonObject =>
        isObject(param) && (param.in === 'path' || param.in === 'query')
    );
}

function addValidator(
  ajv: Ajv,
  exports: string[],
  name: string,
  schema: JsonObject
): void {
  ajv.addSchema(schema, name);
  exports.push(name);
}

function addOperation(
  builder: ValidationBuilder,
  source: ValidatedOperationSource
): void {
  const { operationId, operation } = source;
  assertOperationId(builder, operationId);
  const pointer = `#/paths/${source.openApiPath}/${source.method}`;
  const parameters = operationParameters(
    builder,
    operation,
    `${pointer}/parameters`
  );
  const paramsSchema = parametersSchema(
    parameters,
    `${pointer}/parameters`,
    builder.propertyNames
  );
  if (paramsSchema) {
    addValidator(
      builder.requestAjv,
      builder.requestExports,
      exportName('p', operationId),
      paramsSchema
    );
  }

  const requestBody = isObject(operation.requestBody)
    ? operation.requestBody
    : undefined;
  const bodySchema = jsonContentSchema(requestBody?.content);
  if (bodySchema !== undefined) {
    addValidator(
      builder.requestAjv,
      builder.requestExports,
      exportName('b', operationId),
      convertOpenApiSchema(
        bodySchema,
        `${pointer}/requestBody`,
        builder.propertyNames
      ) as JsonObject
    );
  }

  const responses = operation.responses ?? {};
  const responseSchema =
    source.responseMode === 'json'
      ? jsonContentSchema(
          isObject(responses['200']) ? responses['200'].content : undefined
        )
      : undefined;
  if (responseSchema !== undefined) {
    addValidator(
      builder.responseAjv,
      builder.responseExports,
      exportName('r', operationId),
      convertOpenApiSchema(
        responseSchema,
        `${pointer}/responses/200`,
        builder.propertyNames
      ) as JsonObject
    );
  }

  builder.contracts[operationId] = {
    method: source.method.toUpperCase(),
    route: source.openApiPath,
    statusCodes: Object.keys(responses).sort(compareStrings),
    params: parameters.map((param, index) =>
      parameterPlan(
        builder.componentSchemas,
        param,
        `${pointer}/parameters/${index}`
      )
    ),
    validatesParams: !!paramsSchema,
    ...(bodySchema !== undefined
      ? { body: { required: requestBody?.required === true } }
      : {}),
    validatesResponse: responseSchema !== undefined
  };
}

function convertComponentSchemas(
  componentSchemas: JsonObject,
  propertyNames: Set<string>
): JsonObject {
  const definitions: JsonObject = {};
  for (const [name, schema] of Object.entries(componentSchemas)) {
    definitions[name] = convertOpenApiSchema(
      schema,
      `#/components/schemas/${name}`,
      propertyNames
    );
  }
  return definitions;
}

/** Converts the spec and compiles the validators for the given operations. */
export function buildOpenApiValidation(
  document: OpenApiValidationDocument,
  operations: ReadonlyArray<ValidatedOperationSource>
): OpenApiValidationBuild {
  assertKnownFormats(document);
  const componentSchemas = document.components?.schemas ?? {};
  const propertyNames = new Set<string>();
  const definitions = convertComponentSchemas(componentSchemas, propertyNames);
  const builder: ValidationBuilder = {
    document,
    componentSchemas,
    propertyNames,
    requestAjv: createAjv(false),
    responseAjv: createAjv(true),
    contracts: {},
    requestExports: [],
    responseExports: []
  };
  for (const ajv of [builder.requestAjv, builder.responseAjv]) {
    ajv.addSchema({ $id: SPEC_SCHEMA_ID, definitions });
  }
  for (const source of operations) {
    addOperation(builder, source);
  }
  return {
    contracts: builder.contracts,
    propertyNames,
    requestValidatorsCode: standaloneModule(
      builder.requestAjv,
      builder.requestExports
    ),
    responseValidatorsCode: standaloneModule(
      builder.responseAjv,
      builder.responseExports
    )
  };
}

export function generateOpenApiValidationFiles(
  document: OpenApiValidationDocument,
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
