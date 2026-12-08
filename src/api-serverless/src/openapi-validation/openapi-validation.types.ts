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

/** Request modules export `p` (path and query) and `b` (body), response modules `r`. */
export type OpenApiValidatorKind = 'request' | 'response';

export type OpenApiValidatorName = 'p' | 'b' | 'r';

/** One operation's module of one kind. */
export type OpenApiOperationValidators = Readonly<
  Partial<Record<OpenApiValidatorName, OpenApiValidateFunction>>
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
