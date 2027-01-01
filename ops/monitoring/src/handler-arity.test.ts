import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as handlers from './handlers.js';

const TEMPLATES = [
  'monitoring-prod.json',
  'monitoring-staging.json',
  'source-prod.json',
  'source-staging.json'
];

// The Lambda nodejs24.x runtime fails every invocation of a handler that
// declares a third (callback) parameter.
test('every template handler takes at most (event, context)', () => {
  const names = new Set<string>();
  for (const file of TEMPLATES) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of text.matchAll(/"Handler": "handlers\.(\w+)"/g)) {
      if (match[1]) names.add(match[1]);
    }
  }
  assert.ok(names.size >= 8, `found only ${names.size} handlers`);
  for (const name of names) {
    const handler = (handlers as Record<string, unknown>)[name];
    assert.equal(typeof handler, 'function', `${name} is not exported`);
    assert.ok(
      (handler as (...args: unknown[]) => unknown).length < 3,
      `${name} declares a callback parameter`
    );
  }
});
