const MAX_SUMMARY_MESSAGE_LENGTH = 160;
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
// Long unbroken tokens, such as API keys in a request path.
const KEY_LIKE_PATTERN = /[A-Za-z0-9_-]{24,}/g;

function isControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

/**
 * A provider failure for the server log: the error's name and the start of
 * its message, with URLs, key-like tokens and control characters removed,
 * so distinct failures stay distinguishable without logging credentials.
 */
export function providerErrorSummary(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'non-Error rejection';
  }
  // Global patterns: each call replaces every match (the root TypeScript
  // library predates String.prototype.replaceAll).
  const redacted = error.message
    .replace(URL_PATTERN, '[url]')
    .replace(KEY_LIKE_PATTERN, '[redacted]');
  const message = redacted
    .split('')
    .map((character) => (isControlCharacter(character) ? ' ' : character))
    .join('')
    .slice(0, MAX_SUMMARY_MESSAGE_LENGTH);
  return `${error.name}: ${message}`;
}
