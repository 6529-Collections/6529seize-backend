import { ETHEREUM_RPC_ENV_NAMES } from '@/ethereum-rpc/ethereum-rpc.config';

/**
 * Provider credentials can reach error text: ethers puts the full RPC URL,
 * whose path or query may carry the key, into its error messages and stacks.
 * Text bound for logs, error reports or alerts passes through here first.
 */
export const REDACTED = '[redacted]';

/** Environment keys whose values are provider keys or tokens themselves. */
const KEY_ENV_NAMES: readonly string[] = [
  'ALCHEMY_API_KEY',
  'OPENSEA_API_KEY',
  'RAPID_API_KEY',
  'OPEN_AI_API_KEY',
  'FINDIP_API_TOKEN'
];
/** Environment keys whose values are RPC URLs that may embed credentials. */
const URL_ENV_NAMES: readonly string[] = [
  ...ETHEREUM_RPC_ENV_NAMES,
  'NFT_INDEXER_RPC'
];
const WATCHED_ENV_NAMES = [...KEY_ENV_NAMES, ...URL_ENV_NAMES];

/** Shorter values are too likely to be ordinary words to remove everywhere. */
const MIN_SECRET_LENGTH = 8;
/** RPC path words (`v2`, `mainnet`, `eth`) are short; keys are not. */
const MIN_PATH_SECRET_LENGTH = 12;
/** How long one read of the watched environment is reused. */
const ENV_RECHECK_MS = 1000;
/** Sentry normalizes event data to depth 3; this leaves room for SDK hooks. */
const MAX_DEPTH = 10;
/** Values examined per deep redaction; beyond it, data passes unchanged. */
const MAX_NODES = 5000;

/**
 * A URL, with or without a word glued in front. Plain URLs end at whitespace,
 * quotes, angle brackets or a backslash; JSON-escaped ones (`https:\/\/`)
 * contain only `\/` escapes. Each branch is unambiguous, so matching is linear.
 */
const URL_TOKEN =
  /(?:https?|wss?):(?:\/\/[^\s"'`<>\\]+|\\\/\\\/(?:[^\s"'`<>\\/]|\\\/)+)/gi;
const ESCAPED_SLASH = String.raw`\/`;
const SCHEME_SEPARATOR = '://';
const AUTHORITY_END = /[/?#]/;
const KEY_IN_PATH_HOST = /(?:^|\.)(?:alchemy\.com|alchemyapi\.io|infura\.io)$/i;
/** `/v2/<key>`, `/nft/v3/<key>`, `/ws/v3/<key>`, `/prices/v1/<key>`, `//v2/<key>`. */
const KEY_IN_PATH = /^(\/+(?:(?:nft|ws|prices)\/+)?v\d+\/+)[^/?#]+/i;
const SECRET_QUERY_PARAM =
  /([?&](?:api[_-]?key|key|access[_-]?token|auth[_-]?token|token|secret|password)=)([^&#]+)/gi;
/** Contract and wallet addresses are public; they often appear as `token=`. */
const PUBLIC_ADDRESS = /^0x[\da-f]{40}$/i;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
/** Fields an Error keeps as own, often non-enumerable, properties. */
const ERROR_TEXT_FIELDS = ['message', 'stack', 'shortMessage'];
const ERROR_NESTED_FIELDS = ['cause', 'errors'];

let configured:
  | { signature: string; pattern: RegExp | null; checkedAt: number }
  | undefined;

/**
 * Removes provider credentials from free text: configured provider keys and
 * the credentials inside configured RPC URLs (never logged), plus URL user
 * info, Alchemy/Infura path keys and key-like query values in any URL. Text
 * without such values is returned unchanged; applying it twice gives the same
 * result as applying it once.
 */
export function redactProviderSecrets(text: string): string {
  if (!text) return text;
  const pattern = configuredSecretPattern();
  const withoutConfigured = pattern ? text.replace(pattern, REDACTED) : text;
  return withoutConfigured.replace(URL_TOKEN, redactUrlToken);
}

/**
 * For stored error text the API serves. Rows written before redaction was in
 * place may still hold provider credentials, so they are redacted on output.
 */
export function redactStoredText(
  value: string | null | undefined
): string | null {
  return value ? redactProviderSecrets(value) : (value ?? null);
}

/** For a bare query string such as Sentry's `http.query` (with or without `?`). */
export function redactQueryString(query: string): string {
  const text = redactProviderSecrets(query);
  if (!text) return text;
  const bare = !text.startsWith('?');
  const safe = (bare ? `?${text}` : text).replace(
    SECRET_QUERY_PARAM,
    redactQueryValue
  );
  return bare ? safe.slice(1) : safe;
}

/**
 * Redacts strings in arrays and plain objects, returning redacted copies (the
 * same reference when nothing changed). Bounded: cycles and shared references
 * are visited once and at most MAX_NODES values are examined. If anything
 * goes wrong the value is returned as it was.
 */
export function redactProviderSecretsDeep<T>(value: T): T {
  try {
    return walk(value, newWalk(false), 0);
  } catch {
    return value;
  }
}

/**
 * Redacts a thrown value before a runtime logs it: message, stack, ethers'
 * `shortMessage` and `info`, other own fields and the cause chain. Error
 * objects (and the thrown object itself) are changed in place so callers keep
 * the same object; arrays and plain data are replaced with redacted copies,
 * never mutated. A thrown string is returned redacted. Bounded like
 * redactProviderSecretsDeep, and it never throws: on any failure the original
 * value is returned, so error handling is never worse than without it.
 */
export function redactErrorInPlace<T>(error: T): T {
  try {
    if (typeof error === 'string') {
      return redactProviderSecrets(error) as unknown as T;
    }
    if (error && typeof error === 'object') {
      redactOwnFields(error, newWalk(true), 0);
    }
  } catch {
    // Keep the original value; redaction must not replace the error.
  }
  return error;
}

/** Re-reads the watched environment on the next call (tests, secret reloads). */
export function reloadProviderSecrets(): void {
  configured = undefined;
}

function configuredSecretPattern(): RegExp | null {
  const now = Date.now();
  // While nothing is configured (before secrets load), check on every call.
  if (configured?.pattern && now - configured.checkedAt < ENV_RECHECK_MS) {
    return configured.pattern;
  }
  const signature = WATCHED_ENV_NAMES.map(
    (name) => process.env[name] ?? ''
  ).join('\u0000');
  if (configured?.signature === signature) {
    configured.checkedAt = now;
  } else {
    configured = { signature, pattern: buildSecretPattern(), checkedAt: now };
  }
  return configured.pattern;
}

function buildSecretPattern(): RegExp | null {
  const secrets: string[] = [];
  for (const name of KEY_ENV_NAMES) {
    addSecret(secrets, process.env[name]?.trim(), MIN_SECRET_LENGTH);
  }
  for (const name of URL_ENV_NAMES) {
    for (const [value, minLength] of urlCredentials(process.env[name])) {
      addSecret(secrets, value, minLength);
    }
  }
  if (!secrets.length) return null;
  // Longest first, so a secret that contains another is removed whole.
  secrets.sort((a, b) => b.length - a.length || a.localeCompare(b));
  return new RegExp(
    secrets.map((it) => it.replace(REGEX_SPECIAL, String.raw`\$&`)).join('|'),
    'g'
  );
}

function addSecret(
  secrets: string[],
  value: string | undefined,
  minLength: number
): void {
  if (!value) return;
  const decoded = safeDecode(value);
  for (const form of [value, decoded, safeEncode(decoded)]) {
    if (form.length >= minLength && !secrets.includes(form)) {
      secrets.push(form);
    }
  }
}

/** The user info, key-like path segments and query values of an RPC URL. */
function urlCredentials(value: string | undefined): Array<[string, number]> {
  if (!value?.trim()) return [];
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return [];
  }
  const credentials: Array<[string, number]> = [
    [url.username, MIN_SECRET_LENGTH],
    [url.password, MIN_SECRET_LENGTH]
  ];
  for (const segment of url.pathname.split('/')) {
    credentials.push([segment, MIN_PATH_SECRET_LENGTH]);
  }
  for (const pair of url.search.replace(/^\?/, '').split('&')) {
    credentials.push([pair.slice(pair.indexOf('=') + 1), MIN_SECRET_LENGTH]);
  }
  return credentials;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeEncode(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return value;
  }
}

function redactUrlToken(token: string): string {
  if (!token.includes(ESCAPED_SLASH)) return redactUrl(token);
  const plain = token.split(ESCAPED_SLASH).join('/');
  const safe = redactUrl(plain);
  return safe === plain ? token : safe.split('/').join(ESCAPED_SLASH);
}

/** Splits a URL into scheme, authority and path/query/fragment. */
function urlParts(url: string): [string, string, string] {
  const authorityStart =
    url.indexOf(SCHEME_SEPARATOR) + SCHEME_SEPARATOR.length;
  const afterScheme = url.slice(authorityStart);
  const authorityLength = afterScheme.search(AUTHORITY_END);
  return authorityLength < 0
    ? [url.slice(0, authorityStart), afterScheme, '']
    : [
        url.slice(0, authorityStart),
        afterScheme.slice(0, authorityLength),
        afterScheme.slice(authorityLength)
      ];
}

function redactUrl(url: string): string {
  const [scheme, authority, rest] = urlParts(url);
  const at = authority.lastIndexOf('@');
  // Host without port; an IPv6 literal is never a provider host.
  const host = withoutTrailingDots(authority.slice(at + 1).split(':')[0]);
  const safeAuthority =
    at >= 0 ? `${REDACTED}${authority.slice(at)}` : authority;
  const safePath = KEY_IN_PATH_HOST.test(host)
    ? rest.replace(KEY_IN_PATH, `$1${REDACTED}`)
    : rest;
  return `${scheme}${safeAuthority}${safePath.replace(
    SECRET_QUERY_PARAM,
    redactQueryValue
  )}`;
}

/** `name` is the matched `?token=` / `&apikey=` prefix. */
function redactQueryValue(match: string, name: string, value: string): string {
  const publicToken =
    name.slice(1).toLowerCase() === 'token=' && PUBLIC_ADDRESS.test(value);
  return publicToken ? match : `${name}${REDACTED}`;
}

/** `example.com.` names the same host as `example.com`. */
function withoutTrailingDots(host: string): string {
  let end = host.length;
  while (end > 0 && host.charAt(end - 1) === '.') end--;
  return host.slice(0, end);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** One redaction pass: a shared work budget and the objects already seen. */
interface Walk {
  budget: number;
  /** Array or plain object -> its result (a redacted copy, or itself). */
  readonly results: WeakMap<object, unknown>;
  /** Errors already redacted in place. */
  readonly errors: WeakSet<object>;
  readonly redactErrors: boolean;
}

function newWalk(redactErrors: boolean): Walk {
  return {
    budget: MAX_NODES,
    results: new WeakMap(),
    errors: new WeakSet(),
    redactErrors
  };
}

function walk<T>(value: T, state: Walk, depth: number): T {
  if (state.budget <= 0) return value;
  if (typeof value === 'string') {
    state.budget--;
    return redactProviderSecrets(value) as unknown as T;
  }
  if (!value || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (value instanceof Error) {
    if (state.redactErrors) redactOwnFields(value, state, depth);
    return value;
  }
  const known = state.results.get(value);
  if (known !== undefined) return known as T;
  if (Array.isArray(value)) {
    return copyIfChanged(value, [], state, depth) as unknown as T;
  }
  return isPlainObject(value)
    ? (copyIfChanged(value, {}, state, depth) as unknown as T)
    : value;
}

/**
 * Fills `copy` from `source`. The copy is registered first, so a cycle back to
 * `source` resolves to the copy; `source` itself is kept when nothing changed.
 */
function copyIfChanged(
  source: object,
  copy: Record<string, unknown> | unknown[],
  state: Walk,
  depth: number
): object {
  state.budget--;
  state.results.set(source, copy);
  const to = copy as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(source)) {
    const field = readField(source, key);
    let safe = field;
    try {
      safe = walk(field, state, depth + 1);
    } catch {
      // An exotic value (for example a revoked proxy) is kept as it is.
    }
    to[key] = safe;
    changed ||= safe !== field;
  }
  if (changed) return copy;
  state.results.set(source, source);
  return source;
}

/** Changes the target's own fields in place; a failing field is skipped. */
function redactOwnFields(target: object, state: Walk, depth: number): void {
  if (state.errors.has(target)) return;
  state.errors.add(target);
  state.budget--;
  for (const key of ownFieldNames(target)) {
    if (state.budget <= 0) return;
    try {
      const field = readField(target, key);
      writeField(target, key, field, walk(field, state, depth + 1));
    } catch {
      // An exotic field (for example a revoked proxy) stays as it is.
    }
  }
}

/** Message and stack first, so the work budget always covers them. */
function ownFieldNames(target: object): string[] {
  const own = (name: string) =>
    // Enumerable or not (the lib target has no Object.hasOwn).
    Object.getOwnPropertyDescriptor(target, name) !== undefined;
  const keys = Object.keys(target);
  const first = ERROR_TEXT_FIELDS.filter(own);
  const last = ERROR_NESTED_FIELDS.filter(
    (name) => own(name) && !keys.includes(name)
  );
  return [...first, ...keys.filter((name) => !first.includes(name)), ...last];
}

function readField(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

/** Read-only fields (ethers defines some) are replaced when configurable. */
function writeField(
  target: object,
  key: string,
  before: unknown,
  after: unknown
): void {
  if (after === before) return;
  try {
    (target as Record<string, unknown>)[key] = after;
  } catch {
    // Non-writable: redefine it below when allowed.
  }
  if (readField(target, key) === after) return;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor?.configurable && 'value' in descriptor) {
      Object.defineProperty(target, key, { ...descriptor, value: after });
    }
  } catch {
    // A sealed or exotic object keeps its field; logging must not throw.
  }
}
