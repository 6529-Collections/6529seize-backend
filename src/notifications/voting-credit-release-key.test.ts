import { createHash } from 'node:crypto';
import { competitionEditReleaseKey } from './voting-credit-returns.db';

describe('competitionEditReleaseKey', () => {
  it('is the hex sha256 of the signed message as a JSON string', () => {
    const message = '{"action":"ENTRY_CREATE","nonce":"n-1"}';
    expect(competitionEditReleaseKey(message)).toBe(
      createHash('sha256').update(JSON.stringify(message)).digest('hex')
    );
  });
});
