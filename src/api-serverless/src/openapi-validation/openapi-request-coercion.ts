import type {
  OpenApiCoercionType,
  OpenApiParameterPlan
} from '@/api/openapi-validation/openapi-validation.types';

// Express hands path and query parameters over as strings (or arrays of
// strings). The spec types them, so they are converted to the spec's type on
// a copy before validation. `req` is never touched: handlers keep their own
// parsing. A value that does not convert stays as it is, so the validator
// reports it.

const INTEGER = /^-?\d+$/;
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

function coerceScalar(value: unknown, type: OpenApiCoercionType): unknown {
  if (typeof value !== 'string') return value;
  switch (type) {
    case 'integer':
      return INTEGER.test(value) ? Number(value) : value;
    case 'number':
      return NUMBER.test(value) ? Number(value) : value;
    case 'boolean':
      if (value === 'true') return true;
      if (value === 'false') return false;
      return value;
    default:
      return value;
  }
}

function coerceParameter(value: unknown, plan: OpenApiParameterPlan): unknown {
  if (plan.type !== 'array') {
    return coerceScalar(value, plan.type);
  }
  const itemType = plan.items ?? 'string';
  let values: unknown[];
  if (Array.isArray(value)) {
    values = value;
  } else if (typeof value === 'string') {
    values = plan.explode === false ? value.split(',') : [value];
  } else {
    return value;
  }
  return values.map((item) => coerceScalar(item, itemType));
}

function copyLocation(
  source: unknown,
  plans: ReadonlyArray<OpenApiParameterPlan>
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  if (typeof source !== 'object' || source === null) return copy;
  for (const [name, value] of Object.entries(source)) {
    copy[name] = value;
  }
  for (const plan of plans) {
    if (
      Object.getOwnPropertyDescriptor(copy, plan.name) !== undefined &&
      copy[plan.name] !== undefined
    ) {
      copy[plan.name] = coerceParameter(copy[plan.name], plan);
    }
  }
  return copy;
}

/**
 * A new `{ path, query }` object with documented parameters converted to
 * their spec types. Undocumented parameters are copied unchanged.
 */
export function coerceRequestParameters(
  params: unknown,
  query: unknown,
  plans: ReadonlyArray<OpenApiParameterPlan>
): { path: Record<string, unknown>; query: Record<string, unknown> } {
  return {
    path: copyLocation(
      params,
      plans.filter((plan) => plan.in === 'path')
    ),
    query: copyLocation(
      query,
      plans.filter((plan) => plan.in === 'query')
    )
  };
}
