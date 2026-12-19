import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  generateOpenApiValidationFiles,
  VALIDATORS_DIRECTORY
} from './generate-openapi-validators';
import {
  getRouteMiddleware,
  hasCustomCache,
  renderRouteMiddlewareType,
  RouteHeadersConfig,
  RouteMiddleware,
  RouteMiddlewareConfig,
  RouteMiddlewareStagesConfig
} from './generate-openapi-route-middleware';

type HttpMethod =
  | 'get'
  | 'put'
  | 'post'
  | 'delete'
  | 'patch'
  | 'options'
  | 'head';

type OpenApiSchema = {
  type?: string;
  format?: string;
  enum?: string[];
  $ref?: string;
  items?: OpenApiSchema;
  nullable?: boolean;
  allOf?: unknown[];
  anyOf?: unknown[];
  oneOf?: unknown[];
  const?: unknown;
  properties?: Record<string, unknown>;
  additionalProperties?: unknown;
};

type OpenApiParameter = {
  name: string;
  in: 'query' | 'path' | 'header' | 'cookie';
  required?: boolean;
  schema?: OpenApiSchema;
};

type OpenApiParameterRef = { $ref: string };

type OpenApiParameterOrRef = OpenApiParameter | OpenApiParameterRef;

type OpenApiResponse = {
  content?: Record<string, { schema?: OpenApiSchema }>;
};

type OpenApiRequestBody = {
  content?: Record<string, { schema?: OpenApiSchema }>;
};

type RouteHandlerConfig = {
  import: string;
  name: string;
};

type RouteCacheConfig =
  | boolean
  | {
      enabled?: boolean;
      ttlSeconds?: number;
      authDependent?: boolean;
      methods?: string[];
      middleware?: RouteMiddlewareConfig;
    };

type RouteGenerationConfig = {
  enabled?: boolean;
  auth?: 'optional' | 'required' | 'none';
  cache?: RouteCacheConfig;
  headers?: RouteHeadersConfig;
  middleware?: RouteMiddlewareStagesConfig;
  handler?: RouteHandlerConfig;
  typeImportGroup?: string;
  responseMode?: 'raw';
  registerAfter?: string[];
};

type SecurityRequirement = Record<string, string[]>;

type RouterAuth = 'optional' | 'required' | 'none';

type OpenApiOperation = {
  operationId?: string;
  parameters?: OpenApiParameterOrRef[];
  requestBody?: OpenApiRequestBody;
  responses?: Record<string, OpenApiResponse>;
  security?: SecurityRequirement[];
  'x-6529-router'?: RouteGenerationConfig;
};

type OpenApiPathItem = Partial<Record<HttpMethod, OpenApiOperation>> & {
  /** Applies to every operation of the path item (OpenAPI 3). */
  parameters?: OpenApiParameterOrRef[];
};

export type OpenApiDocument = {
  paths?: Record<string, OpenApiPathItem>;
  security?: SecurityRequirement[];
  components?: {
    schemas?: Record<string, unknown>;
    parameters?: Record<string, OpenApiParameterOrRef>;
  };
};

export type GeneratedOpenApiRouteFile = {
  relativePath: string;
  content: string;
};

type GeneratedOperation = {
  auth: 'optional' | 'required' | 'none';
  cache?: NormalizedRouteCacheConfig;
  routeMiddleware: RouteMiddleware;
  expressPath: string;
  handlerImport: string;
  handlerName: string;
  method: HttpMethod;
  operationId: string;
  pathParamsTypeName: string;
  queryTypeName: string;
  requestBodyModelImports: string[];
  requestBodyTypeExpression: string;
  requestTypeName: string;
  responseMode: 'json' | 'raw';
  /** Raw because `x-6529-router.responseMode` says so, not because of CSV. */
  declaredRawResponse: boolean;
  responseModelImports: string[];
  responseTypeExpression: string;
  responseTypeName: string;
  successStatus: string;
  typeImportGroup?: string;
  pathParams: OpenApiParameter[];
  queryParams: OpenApiParameter[];
  openApiPath: string;
  operation: OpenApiOperation;
  /** Operation ids this route is registered after; see `orderGeneratedRoutes`. */
  registerAfter: string[];
};

/** What the registration order of a generated route depends on. */
export type RouteOrderEntry = Pick<
  GeneratedOperation,
  'expressPath' | 'method' | 'operationId' | 'registerAfter'
>;

type JsonResponseType = {
  modelImports: string[];
  responseMode: 'json' | 'raw';
  typeExpression: string;
};

type NormalizedRouteCacheConfig = {
  ttlSeconds?: number;
  authDependent?: boolean;
  methods?: string[];
};

const ROUTER_EXTENSION = 'x-6529-router';
const BEARER_AUTH = 'bearerAuth';
const SUPPORTED_METHODS: HttpMethod[] = [
  'get',
  'put',
  'post',
  'delete',
  'patch',
  'options',
  'head'
];

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b);
}

function compareGeneratedOperations(
  a: RouteOrderEntry,
  b: RouteOrderEntry
): number {
  const aSegments = a.expressPath.split('/');
  const bSegments = b.expressPath.split('/');
  const sharedLength = Math.min(aSegments.length, bSegments.length);

  for (let index = 0; index < sharedLength; index++) {
    const aSegment = aSegments[index];
    const bSegment = bSegments[index];
    if (aSegment === bSegment) {
      continue;
    }

    const aIsParameter = aSegment?.startsWith(':') ?? false;
    const bIsParameter = bSegment?.startsWith(':') ?? false;
    if (aIsParameter !== bIsParameter) {
      return aIsParameter ? 1 : -1;
    }

    return compareStrings(aSegment ?? '', bSegment ?? '');
  }

  if (aSegments.length !== bSegments.length) {
    return aSegments.length - bSegments.length;
  }
  return compareStrings(a.method, b.method);
}

/**
 * The order the generated routes are registered in. Express answers a request
 * from the first route that matches it, so this decides which route wins when
 * two of them match the same request.
 *
 * Literal segments come before parameters (`compareGeneratedOperations`).
 * A route that declares `x-6529-router.registerAfter` then moves down to just
 * after the last route it names; every other route keeps its place. Without
 * any declaration the order is exactly the sorted order.
 */
export function orderGeneratedRoutes<T extends RouteOrderEntry>(
  operations: readonly T[]
): T[] {
  const sorted = [...operations].sort(compareGeneratedOperations);
  if (!sorted.some((operation) => operation.registerAfter.length)) {
    return sorted;
  }
  const placed = new Set<string>();
  const ordered: T[] = [];
  while (ordered.length < sorted.length) {
    const next = sorted.find(
      (operation) =>
        !placed.has(operation.operationId) &&
        operation.registerAfter.every((id) => placed.has(id))
    );
    if (!next) {
      const waiting = sorted
        .filter((operation) => !placed.has(operation.operationId))
        .filter((operation) => operation.registerAfter.length)
        .map(
          (operation) =>
            `- ${operation.operationId} after ${operation.registerAfter.join(', ')}`
        );
      throw new Error(
        [
          'x-6529-router.registerAfter forms a cycle, so no order satisfies it:',
          ...waiting
        ].join('\n')
      );
    }
    placed.add(next.operationId);
    ordered.push(next);
  }
  return ordered;
}

/**
 * Whether one request can match both routes: the same method (a GET route
 * also answers HEAD) and a path each of them matches. Express compares literal
 * segments without case; a segment with a parameter in it matches anything.
 */
function canMatchSameRequest(a: RouteOrderEntry, b: RouteOrderEntry): boolean {
  const methods = new Set([a.method, b.method]);
  if (a.method !== b.method && !(methods.has('get') && methods.has('head'))) {
    return false;
  }
  const aSegments = a.expressPath.split('/');
  const bSegments = b.expressPath.split('/');
  return (
    aSegments.length === bSegments.length &&
    aSegments.every((aSegment, index) => {
      const bSegment = bSegments[index] ?? '';
      return (
        aSegment.includes(':') ||
        bSegment.includes(':') ||
        aSegment.toLowerCase() === bSegment.toLowerCase()
      );
    })
  );
}

function normalizeRegisterAfter(
  registerAfter: unknown,
  operationId: string
): string[] {
  if (registerAfter === undefined) {
    return [];
  }
  if (
    !Array.isArray(registerAfter) ||
    !registerAfter.length ||
    registerAfter.some((id) => typeof id !== 'string' || !id.trim())
  ) {
    throw new Error(
      `Cannot generate route for ${operationId}: registerAfter must be a non-empty list of operationIds`
    );
  }
  const ids = registerAfter as string[];
  if (new Set(ids).size !== ids.length) {
    throw new Error(
      `Cannot generate route for ${operationId}: registerAfter names an operation twice`
    );
  }
  if (ids.includes(operationId)) {
    throw new Error(
      `Cannot generate route for ${operationId}: registerAfter names the operation itself`
    );
  }
  return [...ids];
}

function describeRegisterAfterProblem(
  operation: GeneratedOperation,
  id: string,
  generated: Map<string, GeneratedOperation>,
  specOperationIds: Set<string>
): string | null {
  const named = generated.get(id);
  if (named) {
    return canMatchSameRequest(operation, named)
      ? null
      : `${operation.operationId}: no request matches both ${operation.method.toUpperCase()} ${operation.expressPath} and ${named.method.toUpperCase()} ${named.expressPath}, so registering it after ${id} changes nothing`;
  }
  return specOperationIds.has(id)
    ? `${operation.operationId}: ${id} is not on the generated router, and registerAfter orders generated routes only`
    : `${operation.operationId}: ${id} is not an operationId in the spec`;
}

function specOperationIdsOf(document: OpenApiDocument): Set<string> {
  return new Set(
    Object.values(document.paths ?? {}).flatMap((pathItem) =>
      SUPPORTED_METHODS.map((method) => pathItem[method]?.operationId).filter(
        (id): id is string => typeof id === 'string'
      )
    )
  );
}

/**
 * Operations that declare `registerAfter` but are not on the generated
 * router: the key would do nothing until the route moves, and is checked only
 * then.
 */
function describeRegisterAfterOffRouter(document: OpenApiDocument): string[] {
  return Object.entries(document.paths ?? {}).flatMap(
    ([openApiPath, pathItem]) =>
      SUPPORTED_METHODS.flatMap((method) => {
        const operation = pathItem[method];
        const config = operation?.[ROUTER_EXTENSION];
        return config && !config.enabled && config.registerAfter !== undefined
          ? [
              `${operation.operationId ?? `${method.toUpperCase()} ${openApiPath}`}: declares registerAfter but is not on the generated router; add it when the route moves`
            ]
          : [];
      })
  );
}

/** Fails generation on a `registerAfter` that is wrong or changes nothing. */
function checkRegisterAfter(
  operations: GeneratedOperation[],
  document: OpenApiDocument
): void {
  const generated = new Map(
    operations.map((operation) => [operation.operationId, operation])
  );
  const specOperationIds = specOperationIdsOf(document);
  const problems = [
    ...describeRegisterAfterOffRouter(document),
    ...operations.flatMap((operation) =>
      operation.registerAfter
        .map((id) =>
          describeRegisterAfterProblem(
            operation,
            id,
            generated,
            specOperationIds
          )
        )
        .filter((problem): problem is string => problem !== null)
    )
  ];
  if (problems.length) {
    throw new Error(
      [
        `x-6529-router.registerAfter is wrong for ${problems.length} operation(s):`,
        ...problems.map((problem) => `- ${problem}`)
      ].join('\n')
    );
  }
  orderGeneratedRoutes(operations);
}

function getOptedInOperations(document: OpenApiDocument): GeneratedOperation[] {
  const operations: GeneratedOperation[] = [];
  const seenRoutes = new Set<string>();
  const authDisagreements: string[] = [];

  for (const [openApiPath, pathItem] of Object.entries(document.paths ?? {})) {
    for (const method of SUPPORTED_METHODS) {
      const ownOperation = pathItem[method];
      const config = ownOperation?.[ROUTER_EXTENSION];
      if (!ownOperation || !config?.enabled) {
        continue;
      }
      const componentParameters = document.components?.parameters ?? {};
      const operation = withPathItemParameters(
        ownOperation,
        pathItem.parameters,
        componentParameters
      );
      const generated = toGeneratedOperation({
        componentParameters,
        componentSchemas: document.components?.schemas ?? {},
        config,
        method,
        openApiPath,
        operation,
        seenRoutes
      });
      const disagreement = describeAuthDisagreement(
        generated,
        operation.security ?? document.security ?? []
      );
      if (disagreement) {
        authDisagreements.push(disagreement);
      }
      operations.push(generated);
    }
  }

  checkRegisterAfter(operations, document);

  if (authDisagreements.length) {
    throw new Error(
      [
        `x-6529-router.auth and security disagree for ${authDisagreements.length} operation(s).`,
        'The router enforces auth; security documents it. Make security match:',
        '  required: [{ bearerAuth: [] }] (or the global security)',
        '  optional: [{ bearerAuth: [] }, {}]',
        '  none: no bearerAuth requirement, for example security: []',
        ...authDisagreements.map((line) => `- ${line}`)
      ].join('\n')
    );
  }

  return operations.sort((a, b) =>
    `${a.expressPath}:${a.method}`.localeCompare(`${b.expressPath}:${b.method}`)
  );
}

/**
 * The router auth that an operation's effective `security` documents, or
 * null when it documents none of them. Only `bearerAuth`, the token the
 * router checks, counts: other schemes (such as `cmsAgentGrant`) are checked
 * by the handler, so an operation that names only those is `none` here.
 */
export function routerAuthOfSecurity(
  security: SecurityRequirement[]
): RouterAuth | null {
  const withBearer = security.filter((requirement) =>
    Object.prototype.hasOwnProperty.call(requirement, BEARER_AUTH)
  ).length;
  const anonymous = security.filter(
    (requirement) => Object.keys(requirement).length === 0
  ).length;
  if (withBearer === 0) {
    return 'none';
  }
  if (anonymous > 0) {
    return withBearer + anonymous === security.length ? 'optional' : null;
  }
  return withBearer === security.length ? 'required' : null;
}

function describeAuthDisagreement(
  operation: GeneratedOperation,
  security: SecurityRequirement[]
): string | null {
  const documented = routerAuthOfSecurity(security);
  if (documented === operation.auth) {
    return null;
  }
  return `${operation.method.toUpperCase()} ${operation.expressPath} (${
    operation.operationId
  }): x-6529-router.auth is ${operation.auth}, security ${
    documented === null
      ? `${JSON.stringify(security)} is none of them`
      : `says ${documented}`
  }`;
}

const COMPONENT_PARAMETER_REF_PREFIX = '#/components/parameters/';

/** `in` and `name` of a parameter, or of the component parameter it refers to. */
function parameterKey(
  param: OpenApiParameterOrRef,
  componentParameters: Record<string, OpenApiParameterOrRef>
): string {
  if (!('$ref' in param)) {
    return `${param.in}:${param.name}`;
  }
  const resolved = param.$ref.startsWith(COMPONENT_PARAMETER_REF_PREFIX)
    ? componentParameters[
        param.$ref.substring(COMPONENT_PARAMETER_REF_PREFIX.length)
      ]
    : undefined;
  return resolved && !('$ref' in resolved)
    ? `${resolved.in}:${resolved.name}`
    : param.$ref;
}

/**
 * The operation with its path item's `parameters` added, as OpenAPI applies
 * them to every operation of the path. An operation's own parameter with the
 * same `in` and `name` takes the place of the path item's.
 */
export function withPathItemParameters(
  operation: OpenApiOperation,
  pathItemParameters: OpenApiParameterOrRef[] | undefined,
  componentParameters: Record<string, OpenApiParameterOrRef>
): OpenApiOperation {
  if (!pathItemParameters?.length) {
    return operation;
  }
  const ownParameters = operation.parameters ?? [];
  const ownKeys = new Set(
    ownParameters.map((param) => parameterKey(param, componentParameters))
  );
  return {
    ...operation,
    parameters: [
      ...pathItemParameters.filter(
        (param) => !ownKeys.has(parameterKey(param, componentParameters))
      ),
      ...ownParameters
    ]
  };
}

/** The operation's parameters, with `#/components/parameters` refs resolved. */
function resolveParameters(
  operation: OpenApiOperation,
  componentParameters: Record<string, OpenApiParameterOrRef>
): OpenApiParameter[] {
  return (operation.parameters ?? []).map((param) => {
    if (!('$ref' in param)) {
      return param;
    }
    const resolved = param.$ref.startsWith(COMPONENT_PARAMETER_REF_PREFIX)
      ? componentParameters[
          param.$ref.substring(COMPONENT_PARAMETER_REF_PREFIX.length)
        ]
      : undefined;
    if (!resolved || '$ref' in resolved) {
      throw new Error(
        `Cannot generate route for ${operation.operationId}: parameter $ref ${param.$ref} does not resolve to a parameter`
      );
    }
    return resolved;
  });
}

function toGeneratedOperation({
  componentParameters,
  componentSchemas,
  config,
  method,
  openApiPath,
  operation,
  seenRoutes
}: {
  componentParameters: Record<string, OpenApiParameterOrRef>;
  componentSchemas: Record<string, unknown>;
  config: RouteGenerationConfig;
  method: HttpMethod;
  openApiPath: string;
  operation: OpenApiOperation;
  seenRoutes: Set<string>;
}): GeneratedOperation {
  if (!operation.operationId) {
    throw new Error(
      `Cannot generate route for ${method.toUpperCase()} ${openApiPath}: missing operationId`
    );
  }
  const auth = config.auth ?? 'none';
  if (!['optional', 'required', 'none'].includes(auth)) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: unsupported auth "${auth}"`
    );
  }
  if (!config.handler?.import || !config.handler.name) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: missing handler import/name`
    );
  }
  if (
    config.typeImportGroup !== undefined &&
    (!config.typeImportGroup.trim() || config.typeImportGroup.includes('\n'))
  ) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: typeImportGroup must be a non-empty single-line string`
    );
  }

  const expressPath = toExpressPath(openApiPath);
  const routeKey = `${method.toUpperCase()} ${expressPath}`;
  if (seenRoutes.has(routeKey)) {
    throw new Error(`Duplicate generated route ${routeKey}`);
  }
  seenRoutes.add(routeKey);

  const declaredRawResponse = config.responseMode !== undefined;
  const successStatus = declaredRawResponse
    ? getRawSuccessStatus(operation, config.responseMode)
    : getSuccessStatus(operation);
  const responseType = declaredRawResponse
    ? getDeclaredRawResponseType(operation, componentSchemas, successStatus)
    : getSuccessResponseType(operation, componentSchemas, successStatus);
  const requestBodyType = getRequestBodyType(operation);
  const typePrefix = toPascalCase(operation.operationId);
  const parameters = resolveParameters(operation, componentParameters);
  const unsupportedParameters = parameters.filter(
    // Header parameters remain on Express Request.headers/get; handlers validate
    // their values (including content-version and idempotency requirements).
    (param) =>
      param.in !== 'path' && param.in !== 'query' && param.in !== 'header'
  );
  if (unsupportedParameters.length) {
    throw new Error(
      `Cannot generate route for ${
        operation.operationId
      }: unsupported parameter locations ${unsupportedParameters
        .map((param) => param.in)
        .join(', ')}`
    );
  }

  return {
    auth,
    cache: normalizeCacheConfig(config.cache, operation.operationId),
    routeMiddleware: getRouteMiddleware(config, operation.operationId),
    expressPath,
    handlerImport: config.handler.import,
    handlerName: config.handler.name,
    method,
    operationId: operation.operationId,
    pathParamsTypeName: `${typePrefix}PathParams`,
    queryTypeName: `${typePrefix}Query`,
    requestBodyModelImports: requestBodyType.modelImports,
    requestBodyTypeExpression: requestBodyType.typeExpression,
    requestTypeName: `${typePrefix}Request`,
    responseMode: responseType.responseMode,
    declaredRawResponse,
    responseModelImports: responseType.modelImports,
    responseTypeExpression: responseType.typeExpression,
    responseTypeName: `${typePrefix}Response`,
    successStatus,
    typeImportGroup: config.typeImportGroup,
    pathParams: parameters.filter((param) => param.in === 'path'),
    queryParams: parameters.filter((param) => param.in === 'query'),
    openApiPath,
    operation,
    registerAfter: normalizeRegisterAfter(
      config.registerAfter,
      operation.operationId
    )
  };
}

function normalizeCacheConfig(
  cache: RouteCacheConfig | undefined,
  operationId: string
): NormalizedRouteCacheConfig | undefined {
  if (!cache) {
    return undefined;
  }
  if (cache === true) {
    return {};
  }
  // A custom cache middleware takes the ttl cache's place (getRouteMiddleware).
  if (hasCustomCache(cache)) {
    return undefined;
  }
  if (typeof cache !== 'object') {
    throw new TypeError(
      `Cannot generate route for ${operationId}: cache must be true or an options object`
    );
  }
  const supportedKeys = new Set([
    'enabled',
    'ttlSeconds',
    'authDependent',
    'methods'
  ]);
  const unsupportedKeys = Object.keys(cache).filter(
    (key) => !supportedKeys.has(key)
  );
  if (unsupportedKeys.length) {
    throw new Error(
      `Cannot generate route for ${operationId}: unsupported cache options ${unsupportedKeys.join(
        ', '
      )}`
    );
  }
  if (cache.enabled === false) {
    return undefined;
  }
  if (
    cache.ttlSeconds !== undefined &&
    (!Number.isFinite(cache.ttlSeconds) || cache.ttlSeconds <= 0)
  ) {
    throw new Error(
      `Cannot generate route for ${operationId}: cache.ttlSeconds must be a positive number`
    );
  }
  if (
    cache.authDependent !== undefined &&
    typeof cache.authDependent !== 'boolean'
  ) {
    throw new Error(
      `Cannot generate route for ${operationId}: cache.authDependent must be a boolean`
    );
  }
  if (
    cache.methods !== undefined &&
    (!Array.isArray(cache.methods) ||
      cache.methods.length === 0 ||
      cache.methods.some((method) => typeof method !== 'string' || !method))
  ) {
    throw new Error(
      `Cannot generate route for ${operationId}: cache.methods must be a non-empty string array`
    );
  }
  return {
    ttlSeconds: cache.ttlSeconds,
    authDependent: cache.authDependent,
    methods: cache.methods
  };
}

function getRefModelName(ref: string): string {
  return ref.substring(ref.lastIndexOf('/') + 1);
}

const PRIMITIVE_TYPE_EXPRESSIONS: Record<string, string> = {
  string: 'string',
  boolean: 'boolean',
  number: 'number',
  integer: 'number'
};

// Keys that make a schema more than a plain primitive.
const NON_PRIMITIVE_KEYS = [
  '$ref',
  'enum',
  'allOf',
  'anyOf',
  'oneOf',
  'const'
] as const;

function withNull(typeExpression: string, schema: OpenApiSchema): string {
  return schema.nullable === true ? `${typeExpression} | null` : typeExpression;
}

function getPrimitiveTypeExpression(
  schema: OpenApiSchema | undefined
): string | null {
  if (!schema?.type || NON_PRIMITIVE_KEYS.some((key) => key in schema)) {
    return null;
  }
  const typeExpression = PRIMITIVE_TYPE_EXPRESSIONS[schema.type];
  return typeExpression ? withNull(typeExpression, schema) : null;
}

/**
 * The keys an empty object may carry. Any other keyword (patternProperties,
 * not, if/then, a composition) may let it hold something, so such a schema
 * stays on the model path.
 */
const EMPTY_OBJECT_KEYS = new Set([
  'type',
  'additionalProperties',
  'properties',
  'nullable',
  'description',
  'title',
  'example'
]);

/**
 * An inline object that may hold nothing: no properties and
 * `additionalProperties: false`, the `{}` some writes send. openapi-generator
 * makes no model for it, so it is typed here. Null for every other schema.
 */
function getEmptyObjectTypeExpression(
  schema: OpenApiSchema | undefined
): string | null {
  if (
    schema?.type !== 'object' ||
    schema.additionalProperties !== false ||
    Object.keys(schema.properties ?? {}).length > 0 ||
    Object.keys(schema).some((key) => !EMPTY_OBJECT_KEYS.has(key))
  ) {
    return null;
  }
  return withNull('Record<string, never>', schema);
}

/**
 * The TypeScript type of a schema that has no generated model: a plain
 * primitive (`string`, `boolean`, `number`, `integer`) or an array whose
 * items are one, either `nullable`. Used for an inline 200 schema and for a
 * `$ref` to a named one. Null for every other schema, including enums and
 * composed schemas.
 */
function getAliasTypeExpression(
  schema: OpenApiSchema | undefined
): string | null {
  if (schema?.type !== 'array') {
    return getPrimitiveTypeExpression(schema);
  }
  if (NON_PRIMITIVE_KEYS.some((key) => key in schema)) {
    return null;
  }
  const itemType = getPrimitiveTypeExpression(schema.items);
  if (!itemType) {
    return null;
  }
  const items = schema.items?.nullable === true ? `(${itemType})` : itemType;
  return withNull(`${items}[]`, schema);
}

function getResponseType(
  operation: OpenApiOperation,
  componentSchemas: Record<string, unknown>,
  successStatus: string
): JsonResponseType {
  const successResponse = operation.responses?.[successStatus];
  const jsonSchema = successResponse?.content?.['application/json']?.schema;
  const ref = jsonSchema?.$ref;
  if (ref) {
    const modelName = getRefModelName(ref);
    const aliasType = getAliasTypeExpression(
      componentSchemas[modelName] as OpenApiSchema | undefined
    );
    if (aliasType) {
      return {
        modelImports: [],
        responseMode: 'json',
        typeExpression: aliasType
      };
    }
    return {
      modelImports: [modelName],
      responseMode: 'json',
      typeExpression: modelName
    };
  }

  const arrayItemRef =
    jsonSchema?.type === 'array' ? jsonSchema.items?.$ref : undefined;
  if (arrayItemRef) {
    const modelName = getRefModelName(arrayItemRef);
    return {
      modelImports: [modelName],
      responseMode: 'json',
      typeExpression: `${modelName}[]`
    };
  }

  const csvSchema = successResponse?.content?.['text/csv']?.schema;
  const textSchema = successResponse?.content?.['text/plain']?.schema;
  if (csvSchema?.type === 'string' || textSchema?.type === 'string') {
    return {
      modelImports: [],
      responseMode: 'raw',
      typeExpression: 'string'
    };
  }

  // An inline primitive or array of primitives has no model to import.
  // Checked after text/csv, so a route that also documents CSV stays raw.
  const inlineType =
    getAliasTypeExpression(jsonSchema) ??
    getEmptyObjectTypeExpression(jsonSchema);
  if (inlineType) {
    return {
      modelImports: [],
      responseMode: 'json',
      typeExpression: inlineType
    };
  }

  throw new Error(
    `Cannot generate route for ${operation.operationId}: expected a ${successStatus} application/json $ref, array of $ref, inline primitive or array of primitives, inline empty object, or text/csv string response`
  );
}

const SUCCESS_STATUS_PATTERN = /^2\d\d$/;
const DEFAULT_SUCCESS_STATUS = '200';
const NO_CONTENT_STATUS = '204';
const OTHER_SUCCESS_STATUSES = new Set(['201', '202', NO_CONTENT_STATUS]);

/**
 * The status the route sends: the documented 200, as before, or else the
 * operation's one documented 2xx (201, 202 or 204). Next to a 200, another
 * documented 2xx stays the handler's to set itself, as before.
 */
function getSuccessStatus(operation: OpenApiOperation): string {
  const documented = Object.keys(operation.responses ?? {});
  if (documented.includes(DEFAULT_SUCCESS_STATUS)) {
    return DEFAULT_SUCCESS_STATUS;
  }
  const statuses = documented
    .filter((status) => SUCCESS_STATUS_PATTERN.test(status))
    .sort(compareStrings);
  if (statuses.length !== 1) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: expected a documented 200, or else exactly one documented 2xx response, found ${
        statuses.length ? statuses.join(', ') : 'none'
      }`
    );
  }
  if (!OTHER_SUCCESS_STATUSES.has(statuses[0])) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: a ${statuses[0]} success response is not supported; use 200, 201, 202 or 204`
    );
  }
  return statuses[0];
}

/**
 * The response type for the operation's documented success status. A 204
 * has no content and its handler returns nothing; any other status takes
 * the same content as a 200, except text/csv: a raw handler writes its own
 * response, so the route cannot send another status for it.
 */
function getSuccessResponseType(
  operation: OpenApiOperation,
  componentSchemas: Record<string, unknown>,
  successStatus: string
): JsonResponseType {
  if (successStatus === NO_CONTENT_STATUS) {
    if (
      Object.keys(operation.responses?.[successStatus]?.content ?? {}).length
    ) {
      throw new Error(
        `Cannot generate route for ${operation.operationId}: a 204 response has no content`
      );
    }
    return {
      modelImports: [],
      responseMode: 'json',
      typeExpression: 'void'
    };
  }
  const responseType = getResponseType(
    operation,
    componentSchemas,
    successStatus
  );
  if (
    responseType.responseMode === 'raw' &&
    successStatus !== DEFAULT_SUCCESS_STATUS
  ) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: a text/csv response must be a 200, not a ${successStatus}`
    );
  }
  return responseType;
}

const RAW_RESPONSE_MODE = 'raw';
const JSON_MEDIA_TYPE = 'application/json';

/**
 * The success status of a route declared with `x-6529-router.responseMode:
 * raw`: its one documented 2xx. The route sets no status, the handler sends
 * it itself, and this response's JSON body is the one validated. Unlike
 * `getSuccessStatus`, a 200 next to another 2xx is refused, and any 2xx goes.
 */
function getRawSuccessStatus(
  operation: OpenApiOperation,
  responseMode: unknown
): string {
  if (responseMode !== RAW_RESPONSE_MODE) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: unsupported responseMode ${JSON.stringify(
        responseMode
      )}, the only one is raw`
    );
  }
  const statuses = Object.keys(operation.responses ?? {})
    .filter((status) => SUCCESS_STATUS_PATTERN.test(status))
    .sort(compareStrings);
  if (statuses.length !== 1) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: a raw response needs exactly one documented 2xx, found ${
        statuses.join(', ') || 'none'
      }`
    );
  }
  return statuses[0];
}

/**
 * `x-6529-router.responseMode: raw`: the handler gets `(req, res)` and sends
 * the whole response itself (status, headers, body), while the responses stay
 * declared in the spec. The response type is what the success status holds:
 * its JSON body, typed as a JSON route types it, and `string` for a text body
 * such as `text/csv`, in a union when it documents both; `void` for a `204`.
 */
function getDeclaredRawResponseType(
  operation: OpenApiOperation,
  componentSchemas: Record<string, unknown>,
  successStatus: string
): JsonResponseType {
  const content = operation.responses?.[successStatus]?.content ?? {};
  if (successStatus === NO_CONTENT_STATUS) {
    if (Object.keys(content).length) {
      throw new Error(
        `Cannot generate route for ${operation.operationId}: a 204 response has no content`
      );
    }
    return { modelImports: [], responseMode: 'raw', typeExpression: 'void' };
  }
  const jsonContent = content[JSON_MEDIA_TYPE];
  // Only the JSON part, so a text body next to it does not make it raw.
  const jsonType = jsonContent
    ? getResponseType(
        {
          operationId: operation.operationId,
          responses: {
            [successStatus]: { content: { [JSON_MEDIA_TYPE]: jsonContent } }
          }
        },
        componentSchemas,
        successStatus
      )
    : undefined;
  const typeExpressions = [
    jsonType?.typeExpression,
    getRawTextResponseType(operation, content)
  ].filter((value): value is string => !!value);
  if (!typeExpressions.length) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: the ${successStatus} response documents no content`
    );
  }
  return {
    modelImports: jsonType?.modelImports ?? [],
    responseMode: 'raw',
    typeExpression: typeExpressions.join(' | ')
  };
}

/** `string` when the response documents a body other than JSON; it must be a string. */
function getRawTextResponseType(
  operation: OpenApiOperation,
  content: Record<string, { schema?: OpenApiSchema }>
): string | undefined {
  const mediaTypes = Object.keys(content).filter(
    (mediaType) => mediaType !== JSON_MEDIA_TYPE
  );
  const notString = mediaTypes.find(
    (mediaType) => content[mediaType]?.schema?.type !== 'string'
  );
  if (notString) {
    throw new Error(
      `Cannot generate route for ${operation.operationId}: a raw ${notString} response needs schema type: string`
    );
  }
  return mediaTypes.length ? 'string' : undefined;
}

function getRequestBodyType(operation: OpenApiOperation): {
  modelImports: string[];
  typeExpression: string;
} {
  if (!operation.requestBody) {
    return {
      modelImports: [],
      typeExpression: 'never'
    };
  }

  const jsonSchema =
    operation.requestBody.content?.['application/json']?.schema;
  const ref = jsonSchema?.$ref;
  if (ref) {
    const modelName = getRefModelName(ref);
    return {
      modelImports: [modelName],
      typeExpression: modelName
    };
  }

  throw new Error(
    `Cannot generate route for ${operation.operationId}: expected an application/json requestBody $ref`
  );
}

function toExpressPath(openApiPath: string): string {
  return openApiPath.replace(/{([^}]+)}/g, ':$1');
}

function toPascalCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('');
}

function getParameterType(param: OpenApiParameter): string {
  const schema = param.schema ?? {};
  if (schema.enum?.length) {
    return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  }
  switch (schema.type) {
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return `${getParameterType({
        ...param,
        schema: schema.items ?? { type: 'string' }
      })}[]`;
    case 'string':
    default:
      return 'string';
  }
}

function renderParameterInterface(
  typeName: string,
  parameters: OpenApiParameter[]
): string {
  if (!parameters.length) {
    return `export type ${typeName} = Record<string, never>;\n`;
  }
  const fields = parameters
    .map((param) => {
      const optional = param.required ? '' : '?';
      return `  ${JSON.stringify(param.name)}${optional}: ${getParameterType(
        param
      )};`;
    })
    .join('\n');
  return `export interface ${typeName} {\n${fields}\n}\n`;
}

/**
 * Local names for the models operations.ts imports. A model named like one
 * of the file's own types (an inline request body named `<OperationId>Request`
 * by openapi-generator, say) is imported as `<Model>Model`.
 */
function getModelImportNames(
  operations: GeneratedOperation[],
  modelImports: string[]
): Map<string, string> {
  const typeNames = new Set(
    operations.flatMap((operation) => [
      operation.pathParamsTypeName,
      operation.queryTypeName,
      operation.responseTypeName,
      operation.requestTypeName
    ])
  );
  const takenNames = new Set(modelImports);
  typeNames.forEach((typeName) => takenNames.add(typeName));
  const names = new Map<string, string>();
  for (const modelName of modelImports) {
    if (!typeNames.has(modelName)) {
      names.set(modelName, modelName);
      continue;
    }
    const alias = `${modelName}Model`;
    if (takenNames.has(alias)) {
      throw new Error(
        `Cannot generate operation types: model ${modelName} is named like a generated type, and its alias ${alias} is taken too`
      );
    }
    takenNames.add(alias);
    names.set(modelName, alias);
  }
  return names;
}

function withModelImportNames(
  typeExpression: string,
  names: Map<string, string>
): string {
  // One callback replacement: the tests compile without String#replaceAll.
  return typeExpression.replace(
    /\b[A-Za-z_]\w*\b/g,
    (identifier: string) => names.get(identifier) ?? identifier
  );
}

function renderModelImport(modelName: string, localName: string): string {
  const imported =
    localName === modelName ? modelName : `${modelName} as ${localName}`;
  return `import { ${imported} } from '@/api/generated/models/${modelName}';`;
}

function renderOperationsFile(operations: GeneratedOperation[]): string {
  const modelImports = Array.from(
    new Set(
      operations.flatMap((operation) => [
        ...operation.responseModelImports,
        ...operation.requestBodyModelImports
      ])
    )
  ).sort(compareStrings);
  const modelImportNames = getModelImportNames(operations, modelImports);
  const importsApiResponse = operations.some(
    (operation) => operation.responseMode === 'json'
  );
  const blocks = operations
    .map((operation) => {
      const responseBodyType =
        operation.responseMode === 'json'
          ? `ApiResponse<${operation.responseTypeName}>`
          : operation.responseTypeName;
      return [
        renderParameterInterface(
          operation.pathParamsTypeName,
          operation.pathParams
        ).trimEnd(),
        renderParameterInterface(
          operation.queryTypeName,
          operation.queryParams
        ).trimEnd(),
        `export type ${operation.responseTypeName} = ${withModelImportNames(
          operation.responseTypeExpression,
          modelImportNames
        )};`,
        `export type ${operation.requestTypeName} = Request<\n  ${operation.pathParamsTypeName},\n  ${responseBodyType},\n  ${withModelImportNames(
          operation.requestBodyTypeExpression,
          modelImportNames
        )},\n  ${operation.queryTypeName},\n  Record<string, never>\n>;`
      ].join('\n\n');
    })
    .join('\n\n');

  return [
    '// This file is auto-generated by generate-openapi-routes.ts. Do not edit manually.',
    "import { Request } from 'express';",
    importsApiResponse
      ? "import { ApiResponse } from '@/api/api-response';"
      : '',
    ...modelImports.map((modelName) =>
      renderModelImport(modelName, modelImportNames.get(modelName) ?? modelName)
    ),
    '',
    blocks,
    ''
  ].join('\n');
}

function renderRoutesFile(operations: GeneratedOperation[]): string {
  const handlerImports = renderHandlerImports(operations);
  const typeImportsByGroup = new Map<string, string[]>();
  for (const operation of operations) {
    const group = operation.typeImportGroup ?? '';
    const typeImports = typeImportsByGroup.get(group) ?? [];
    typeImports.push(operation.requestTypeName, operation.responseTypeName);
    typeImportsByGroup.set(group, typeImports);
  }
  const authImports = Array.from(
    new Set(
      operations
        .map((operation) => operation.auth)
        .filter((auth) => auth !== 'none')
        .map((auth) =>
          auth === 'optional'
            ? 'maybeAuthenticatedUser'
            : 'needsAuthenticatedUser'
        )
    )
  ).sort(compareStrings);
  const importsCacheRequest = operations.some((operation) => operation.cache);
  const importsTime = operations.some(
    (operation) => operation.cache?.ttlSeconds !== undefined
  );
  const importsApiResponse = operations.some(
    (operation) => operation.responseMode === 'json'
  );
  const routeBlocks = orderGeneratedRoutes(operations)
    .map(renderRouteBlock)
    .join('\n\n');
  const typeImportLinesByGroup = Array.from(typeImportsByGroup.entries())
    .sort(([a], [b]) => {
      if (!a) return -1;
      if (!b) return 1;
      return compareStrings(a, b);
    })
    .map(([group, typeImports]) => {
      const sortedTypeImports = typeImports.sort(compareStrings);
      return {
        group,
        line: `import { ${sortedTypeImports.join(', ')} } from './operations';`
      };
    });
  const defaultTypeImportLines = typeImportLinesByGroup
    .filter(({ group }) => !group)
    .map(({ line }) => line);
  const groupedTypeImportLines = typeImportLinesByGroup
    .filter(({ group }) => group)
    .map(({ line }) => line);

  return [
    '// This file is auto-generated by generate-openapi-routes.ts. Do not edit manually.',
    "import { asyncRouter } from '@/api/async.router';",
    importsApiResponse
      ? "import { ApiResponse } from '@/api/api-response';"
      : '',
    authImports.length
      ? `import { ${authImports.join(', ')} } from '@/api/auth/auth';`
      : '',
    importsCacheRequest
      ? "import { cacheRequest } from '@/api/request-cache';"
      : '',
    importsTime ? "import { Time } from '@/time';" : '',
    renderValidationImport(operations),
    "import { Response } from 'express';",
    ...groupedTypeImportLines,
    ...handlerImports,
    ...defaultTypeImportLines,
    renderRouteMiddlewareType(operations.map((op) => op.routeMiddleware)),
    '',
    'const router = asyncRouter();',
    '',
    routeBlocks,
    '',
    'export default router;',
    ''
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function renderHandlerImports(operations: GeneratedOperation[]): string[] {
  const handlerNamesByImport = new Map<string, Set<string>>();
  const importPathByName = new Map<string, string>();
  const operationTypeNames = new Set(
    operations.flatMap((operation) => [
      operation.requestTypeName,
      operation.responseTypeName
    ])
  );
  for (const { importPath, name } of operations.flatMap(importedNamesOf)) {
    if (operationTypeNames.has(name)) {
      throw new Error(
        `Cannot generate routes: ${name} from ${importPath} has the name of an operation type the routes file imports`
      );
    }
    const importedFrom = importPathByName.get(name) ?? importPath;
    if (importedFrom !== importPath) {
      throw new Error(
        `Cannot generate routes: ${name} is imported from both ${importedFrom} and ${importPath}`
      );
    }
    importPathByName.set(name, importPath);
    const handlerNames =
      handlerNamesByImport.get(importPath) ?? new Set<string>();
    handlerNames.add(name);
    handlerNamesByImport.set(importPath, handlerNames);
  }
  return Array.from(handlerNamesByImport.entries())
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([importPath, handlerNames]) => {
      const sortedHandlerNames = Array.from(handlerNames).sort(compareStrings);
      return `import { ${sortedHandlerNames.join(
        ', '
      )} } from '${importPath}';`;
    });
}

/** The handler and the route middleware an operation's route imports. */
function importedNamesOf(
  operation: GeneratedOperation
): { importPath: string; name: string }[] {
  return [
    { importPath: operation.handlerImport, name: operation.handlerName },
    ...operation.routeMiddleware.imports
  ];
}

function renderValidationImport(operations: GeneratedOperation[]): string {
  if (!operations.length) {
    return '';
  }
  const names = ['openApiOperation'];
  if (operations.some((operation) => operation.responseMode === 'json')) {
    names.push('runOpenApiOperation');
  }
  if (operations.some((operation) => operation.responseMode === 'raw')) {
    names.push('runOpenApiRawOperation');
  }
  return `import { ${names.join(
    ', '
  )} } from '@/api/openapi-validation/openapi-route-validation';`;
}

function renderRouteBlock(operation: GeneratedOperation): string {
  // The contract-check middleware comes first, before auth and cache, so a
  // 401 from auth is still checked against the documented status codes.
  const middleware = [
    `openApiOperation('${operation.operationId}')`,
    ...operation.routeMiddleware.beforeAuth,
    renderAuthMiddleware(operation),
    ...operation.routeMiddleware.afterAuth,
    operation.routeMiddleware.cache ?? renderCacheMiddleware(operation.cache)
  ].filter((value): value is string => !!value);
  const middlewareLines = `\n  ${middleware.join(',\n  ')},`;
  if (operation.responseMode === 'raw') {
    return `router.${operation.method}(\n  '${operation.expressPath}',${middlewareLines}\n  async (\n    req: ${operation.requestTypeName},\n    res: Response<${operation.responseTypeName}>\n  ) => {\n    await runOpenApiRawOperation(req, res, () =>\n      ${operation.handlerName}(req, res)\n    );\n  }\n);`;
  }
  const successStatusArg =
    operation.successStatus === DEFAULT_SUCCESS_STATUS
      ? ''
      : `, ${operation.successStatus}`;
  return `router.${operation.method}(\n  '${operation.expressPath}',${middlewareLines}\n  async (\n    req: ${operation.requestTypeName},\n    res: Response<ApiResponse<${operation.responseTypeName}>>\n  ) => {\n    await runOpenApiOperation(req, res, () => ${operation.handlerName}(req)${successStatusArg});\n  }\n);`;
}

function renderAuthMiddleware(
  operation: GeneratedOperation
): string | undefined {
  if (operation.auth === 'none') {
    return undefined;
  }
  return `${
    operation.auth === 'optional'
      ? 'maybeAuthenticatedUser'
      : 'needsAuthenticatedUser'
  }()`;
}

function renderCacheMiddleware(
  cache: NormalizedRouteCacheConfig | undefined
): string | undefined {
  if (!cache) {
    return undefined;
  }
  const options: string[] = [];
  if (cache.ttlSeconds !== undefined) {
    options.push(`ttl: Time.seconds(${cache.ttlSeconds})`);
  }
  if (cache.authDependent !== undefined) {
    options.push(`authDependent: ${cache.authDependent}`);
  }
  if (cache.methods !== undefined) {
    options.push(
      `methods: [${cache.methods
        .map((method) => JSON.stringify(method))
        .join(', ')}]`
    );
  }
  if (!options.length) {
    return 'cacheRequest()';
  }
  return `cacheRequest({ ${options.join(', ')} })`;
}

function renderIndexFile(): string {
  return [
    '// This file is auto-generated by generate-openapi-routes.ts. Do not edit manually.',
    "export { default } from './openapi-generated.routes';",
    ''
  ].join('\n');
}

export function generateOpenApiRouteFiles(
  document: OpenApiDocument
): GeneratedOpenApiRouteFile[] {
  const operations = getOptedInOperations(document);
  return [
    {
      relativePath: 'operations.ts',
      content: renderOperationsFile(operations)
    },
    {
      relativePath: 'openapi-generated.routes.ts',
      content: renderRoutesFile(operations)
    },
    {
      relativePath: 'index.ts',
      content: renderIndexFile()
    }
  ];
}

export function generateOpenApiRoutes({
  inputPath = './openapi.yaml',
  outputDir = './src/generated/routes'
}: {
  inputPath?: string;
  outputDir?: string;
} = {}): void {
  const fileContents = fs.readFileSync(inputPath, 'utf8');
  const document = yaml.load(fileContents) as OpenApiDocument;
  const files = [
    ...generateOpenApiRouteFiles(document),
    ...generateOpenApiValidationFiles(document, getOptedInOperations(document))
  ];

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });

  for (const file of files) {
    const target = path.join(outputDir, file.relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, 'utf8');
  }
}

/**
 * The validator directory, which is not committed: Ajv numbers its shared
 * functions by position, so any spec change would rewrite most of it. The
 * API build's `prebuild` (`6529 run generate`) writes it, and the build
 * copies it next to the bundle.
 */
export function renderOpenApiValidatorFiles(
  document: OpenApiDocument
): GeneratedOpenApiRouteFile[] {
  return generateOpenApiValidationFiles(
    document,
    getOptedInOperations(document)
  ).filter((file) => file.relativePath.startsWith(`${VALIDATORS_DIRECTORY}/`));
}

if (require.main === module) {
  generateOpenApiRoutes();
}
