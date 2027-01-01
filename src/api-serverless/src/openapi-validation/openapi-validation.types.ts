/** An Ajv standalone validate function, as generated. */
export interface OpenApiValidateFunction {
  (data: unknown): boolean;
  errors?: ReadonlyArray<OpenApiValidationError> | null;
}

/** The fields of an Ajv error this module reads. */
export interface OpenApiValidationError {
  readonly instancePath: string;
  readonly schemaPath: string;
  readonly keyword: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export type OpenApiCoercionType = 'integer' | 'number' | 'boolean' | 'string';

export interface OpenApiParameterPlan {
  readonly name: string;
  readonly in: 'path' | 'query';
  readonly type: OpenApiCoercionType | 'array';
  readonly items?: OpenApiCoercionType;
  readonly explode?: false;
}

/** What the generator records for each x-6529-router operation. */
export interface OpenApiOperationContract {
  readonly method: string;
  /** The OpenAPI path template, never a real URL. */
  readonly route: string;
  /** Response keys from the spec: status codes, `NXX` ranges or `default`. */
  readonly statusCodes: ReadonlyArray<string>;
  readonly params: ReadonlyArray<OpenApiParameterPlan>;
  readonly validatesParams: boolean;
  readonly body?: { readonly required: boolean };
  readonly validatesResponse: boolean;
}

/**
 * Request modules export `p` (path and query) and `b` (body), response modules
 * `r` and `k`.
 */
export type OpenApiValidatorKind = 'request' | 'response';

export type OpenApiValidatorName = 'p' | 'b' | 'r';

/**
 * A response module's `k`: the paths of keys in a parsed body that the spec
 * does not list (`/data/*\/new_field`), never values. Log-only.
 */
export type OpenApiUnlistedKeysFunction = (data: unknown) => string[];

/** What a module exports: its validators, and `k` for a response module. */
export type OpenApiModuleExport = OpenApiValidatorName | 'k';

/** One operation's module of one kind. */
export type OpenApiOperationValidators = Readonly<
  Partial<Record<OpenApiValidatorName, OpenApiValidateFunction>> & {
    k?: OpenApiUnlistedKeysFunction;
  }
>;

/** The generated validators, one module per operation and kind. */
export interface OpenApiValidatorSet {
  readonly requestValidators: number;
  readonly responseValidators: number;
  /** Loads one operation's module; throws when it cannot. */
  load(
    kind: OpenApiValidatorKind,
    operationId: string
  ): OpenApiOperationValidators;
}
