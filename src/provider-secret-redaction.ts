import { ETHEREUM_RPC_ENV_NAMES } from '@/ethereum-rpc/ethereum-rpc.config';

/**
 * Provider credentials can reach error text: ethers puts the full RPC URL,
 * whose path or query may carry the key, into its error messages and stacks.
 * Text bound for logs, error reports or alerts passes through here first.
 */
export const REDACTED = '[redacted]';

/** Environment keys whose values are provider keys themselves. */
const KEY_ENV_NAMES: readonly string[] = ['ALCHEMY_API_KEY'];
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

const URL_TOKEN = /\b(?:https?|wss?):\/\/[^\s"'`<>\\]+/gi;
const SCHEME_SEPARATOR = '://';
const AUTHORITY_END = /[/?#]/;
const KEY_IN_PATH_HOST = /(?:^|\.)(?:alchemy\.com|alchemyapi\.io|infura\.io)$/i;
const KEY_IN_PATH = /^(\/(?:nft\/)?v\d+\/)[^/?#]+/i;
const SECRET_QUERY_PARAM =
  /([?&](?:api[_-]?key|key|access[_-]?token|auth[_-]?token|token|secret|password)=)[^&#]+/gi;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

let configured: { signature: string; pattern: RegExp | null } | undefined;

/**
 * Removes provider credentials from free text: the configured key and the
 * credentials inside configured RPC URLs (read when called, never logged),
 * plus URL user info, Alchemy/Infura path keys and key-like query values in
 * any URL. Text without such values is returned unchanged; applying it twice
 * gives the same result as applying it once.
 */
export function redactProviderSecrets(text: string): string {
  if (!text) return text;
  const pattern = configuredSecretPattern();
  const withoutConfigured = pattern ? text.replace(pattern, REDACTED) : text;
  return withoutConfigured.replace(URL_TOKEN, redactUrl);
}

function configuredSecretPattern(): RegExp | null {
  const signature = WATCHED_ENV_NAMES.map(
    (name) => process.env[name] ?? ''
  ).join('\u0000');
  if (configured?.signature !== signature) {
    configured = { signature, pattern: buildSecretPattern() };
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

/** Splits a URL_TOKEN match into scheme, authority and path/query/fragment. */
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
  const host = authority.slice(at + 1).split(':')[0];
  const safeAuthority =
    at >= 0 ? `${REDACTED}${authority.slice(at)}` : authority;
  const safePath = KEY_IN_PATH_HOST.test(host)
    ? rest.replace(KEY_IN_PATH, `$1${REDACTED}`)
    : rest;
  return `${scheme}${safeAuthority}${safePath.replace(
    SECRET_QUERY_PARAM,
    `$1${REDACTED}`
  )}`;
}
