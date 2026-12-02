import fc from 'fast-check';
import { providerErrorSummary } from './provider-error-summary';

const KEY = 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345';

describe('providerErrorSummary', () => {
  it('keeps the error name and message', () => {
    expect(providerErrorSummary(new Error('timeout of 4000ms exceeded'))).toBe(
      'Error: timeout of 4000ms exceeded'
    );
    expect(providerErrorSummary(new TypeError('bad response'))).toBe(
      'TypeError: bad response'
    );
  });

  it('removes URLs and key-like tokens', () => {
    const summary = providerErrorSummary(
      new Error(
        `request to https://eth-mainnet.g.alchemy.com/nft/v3/${KEY}/getNFTMetadata?x=1 failed (key ${KEY})`
      )
    );
    expect(summary).toBe('Error: request to [url] failed (key [redacted])');
  });

  it('keeps a log line to one bounded line', () => {
    const summary = providerErrorSummary(
      new Error(`first\r\nsecond ${'word '.repeat(100)}`)
    );
    expect(summary).not.toMatch(/[\r\n]/);
    expect(summary.length).toBeLessThanOrEqual('Error: '.length + 160);
  });

  it('never includes a long token from the message', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.stringMatching(/^[A-Za-z0-9]{24,40}$/),
        fc.string(),
        (before, token, after) => {
          const summary = providerErrorSummary(
            new Error(`${before} ${token} ${after}`)
          );
          expect(summary).not.toContain(token);
        }
      )
    );
  });

  it('describes a non-Error rejection without its contents', () => {
    expect(providerErrorSummary({ status: 500, secret: KEY })).toBe(
      'non-Error rejection'
    );
  });
});
