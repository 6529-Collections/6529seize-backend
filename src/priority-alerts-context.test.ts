import fc from 'fast-check';
import { formatErrorMessage } from '@/priority-alerts.context';
import { reloadProviderSecrets } from '@/provider-secret-redaction';

const PROVIDER_URL = 'https://eth-mainnet.g.alchemy.com/v2/';
const STACK_HEAD = 'Error: rpc failed\n';
/** Stack characters kept for a `**Error**\n\nrpc failed` alert. */
const STACK_LIMIT = 30000 - '**Error**\n\nrpc failed'.length - 100;

describe('priority alert content', () => {
  const savedKey = process.env.ALCHEMY_API_KEY;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = savedKey;
    reloadProviderSecrets();
  });

  it('keeps ordinary error details', () => {
    const error = new Error('Database unavailable');
    error.stack = 'Error: Database unavailable\n    at db.ts:12';
    expect(formatErrorMessage(error)).toBe(
      '**Error**\n\nDatabase unavailable\n\n```\nError: Database unavailable\n    at db.ts:12\n```'
    );
  });

  it('redacts provider credentials from the message and stack', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{16,48}$/), (key) => {
        const url = `${PROVIDER_URL}${key}`;
        const error = new Error(`server response 401 (requestUrl=${url})`);
        error.stack = `Error: ${error.message}\n    at rpc.ts:1`;
        const content = formatErrorMessage(error);
        expect(content).not.toContain(key);
        expect(content).toContain(`${PROVIDER_URL}[redacted]`);
      })
    );
  });

  it('redacts before truncating, so no part of the configured key survives the cut', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9]{32}$/),
        // The cut falls 6 to 26 characters into the key.
        fc.integer({
          min: STACK_LIMIT - STACK_HEAD.length - 26,
          max: STACK_LIMIT - STACK_HEAD.length - 6
        }),
        (key, padding) => {
          process.env.ALCHEMY_API_KEY = key;
          reloadProviderSecrets();
          const error = new Error('rpc failed');
          error.stack = `${STACK_HEAD}${'x'.repeat(padding)}${key}\n    at rpc.ts:1`;
          const content = formatErrorMessage(error);
          expect(content).not.toContain(key.slice(0, 6));
          expect(content.length).toBeLessThanOrEqual(30000);
        }
      ),
      { numRuns: 25 }
    );
  });
});
