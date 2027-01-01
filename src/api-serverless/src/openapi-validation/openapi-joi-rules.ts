// Joi rejections of spec-valid requests (`valid -> 400 from request
// validation`) are possible drift: the code rejects what the spec allows.
// Some Joi rules cannot be written in OpenAPI 3.0, so their rejections are
// correct and permanent. Those are logged only, never sent to Sentry.

/**
 * Joi error types the spec cannot express. `custom` comes from a custom
 * validator's `helpers.message(...)`, `any.custom` from a custom function
 * that throws; the `object.*` types are cross-field rules (`.or()` fails as
 * `object.missing`).
 */
export const LOG_ONLY_JOI_TYPES: ReadonlySet<string> = new Set([
  'custom',
  'any.custom',
  'object.xor',
  'object.oxor',
  'object.and',
  'object.nand',
  'object.with',
  'object.without',
  'object.missing'
]);

export interface ReviewedJoiRule {
  readonly operationId: string;
  /** Joi error type, for example `any.required`. */
  readonly type: string;
  /** Normalized Joi path, as logged (indices `*`, client-chosen keys `<key>`). */
  readonly path: string;
  /** Why the rule is correct although the spec cannot express it. */
  readonly reason: string;
}

/**
 * Rejections reviewed and found correct and permanent: `.when(...)`
 * conditionals and custom validators reporting through `helpers.error(...)`,
 * which Joi reports with ordinary types or codes of their own. Add an entry
 * only after reading the rule in the code (and its Sentry issue, if any).
 */
export const REVIEWED_JOI_RULES: ReadonlyArray<ReviewedJoiRule> = [
  {
    operationId: 'getLightDrops',
    type: 'string.guid',
    path: 'wave_id',
    reason:
      'wave_id is a Joi guid() or empty, checked after chainIdInputs() has turned a wave chain id into its UUID; format: uuid would refuse the empty value and the GUID forms Joi takes.'
  },
  {
    operationId: 'getCommunityMetricsSeries',
    type: 'metrics.series.too.large',
    path: '',
    reason:
      'since and to may be at most 365 days apart: a rule across two parameters, which OpenAPI 3.0 cannot express. The 400 description names it.'
  },
  {
    operationId: 'getCommunityMetricsSeries',
    type: 'metrics.series.future',
    path: '',
    reason:
      'to may not be after the server clock: a rule on the time of the request, which OpenAPI 3.0 cannot express. The 400 description names it.'
  },
  {
    operationId: 'getCommunityMetricsSeries',
    type: 'metrics.series.to.not.after.since',
    path: '',
    reason:
      'to must be after since: a rule across two parameters, which OpenAPI 3.0 cannot express. The 400 description names it.'
  },
  {
    operationId: 'getCommunityMetricsSeries',
    type: 'metrics.series.to.too.close',
    path: '',
    reason:
      'to must be at least a day after since: a rule across two parameters, which OpenAPI 3.0 cannot express. The 400 description names it.'
  }
];

const reviewedKeys = reviewedJoiRuleKeys(REVIEWED_JOI_RULES);

/**
 * `object.unknown` at the top level of a request that carried no body: the
 * query schema refused a key it does not list. OpenAPI 3.0 cannot forbid
 * extra query parameters, so this is the code's rule for good. Two cases stay
 * drift because the spec can forbid them: an unknown key inside an object
 * parameter (`filter.<key>`), and any unknown key when a body was sent.
 */
export function isRefusedUnknownQueryKey(rejection: {
  readonly type: string;
  readonly path: string;
  readonly bodyless?: boolean;
}): boolean {
  return (
    rejection.type === 'object.unknown' &&
    rejection.path === '<key>' &&
    rejection.bodyless === true
  );
}

function reviewedKey(rule: {
  operationId: string;
  type: string;
  path: string;
}): string {
  return `${rule.operationId}\u0000${rule.type}\u0000${rule.path}`;
}

export function isLogOnlyJoiRejection(
  operationId: string,
  type: string,
  path: string,
  reviewed: ReadonlySet<string> = reviewedKeys
): boolean {
  return (
    LOG_ONLY_JOI_TYPES.has(type) ||
    reviewed.has(reviewedKey({ operationId, type, path }))
  );
}

/** For tests: the lookup set for a given reviewed list. */
export function reviewedJoiRuleKeys(
  rules: ReadonlyArray<ReviewedJoiRule>
): ReadonlySet<string> {
  return new Set(rules.map((rule) => reviewedKey(rule)));
}

const SCHEMA_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const CLIENT_KEY_TYPES = new Set(['object.unknown']);

/**
 * Joi's error path without anything the client chose: array indices become
 * `*`, and a key the client named (the unknown key of `object.unknown`, or
 * any segment that does not look like a schema key) becomes `<key>`. So
 * input can never inflate the number of Sentry issues or reach the logs.
 */
export function normalizeJoiPath(
  type: string,
  path: ReadonlyArray<string | number> | undefined
): string {
  if (!path?.length) return '';
  const lastIndex = path.length - 1;
  return path
    .map((segment, index) => {
      if (typeof segment === 'number') return '*';
      if (index === lastIndex && CLIENT_KEY_TYPES.has(type)) return '<key>';
      if (/^\d+$/.test(segment)) return '*';
      return SCHEMA_KEY.test(segment) ? segment : '<key>';
    })
    .join('.');
}
