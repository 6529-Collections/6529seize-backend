import { createHash } from 'node:crypto';
import {
  competitionEditReleaseKey,
  creditReleaseId
} from './voting-credit-returns.db';

// The reference vector in docs/architecture.md: a canonical
// 6529-competition-v1 ENTRY_CREATE message, its key and its release id.
const message =
  '{"action":"ENTRY_CREATE","actor_profile_id":"55555555-5555-4555-8555-555555555555","actor_wallet":"0xabababababababababababababababababababab","audience":"api.6529.io","chain_id":1,"competition_entry_id":"33333333-3333-4333-8333-333333333333","competition_id":"22222222-2222-4222-8222-222222222222","config_version":1,"domain":"6529-competition-v1","drop_id":"44444444-4444-4444-8444-444444444444","expires_at":1764633900000,"issued_at":1764633600000,"nonce":"66666666-6666-4666-8666-666666666666","payload_hash":"0000000000000000000000000000000000000000000000000000000000000000","wave_id":"11111111-1111-4111-8111-111111111111"}';
const competitionId = '22222222-2222-4222-8222-222222222222';
const entryId = '33333333-3333-4333-8333-333333333333';
const key = 'c322bd0123cc8ae5ba4f5ec1f7dd3ebc6d82b974b7252390b71390c78af7d6b0';

describe('edit credit release identity', () => {
  it('keys an edit by the hex sha256 of its signed message as a JSON string', () => {
    expect(competitionEditReleaseKey(message)).toBe(key);
    expect(
      createHash('sha256').update(JSON.stringify(message), 'utf8').digest('hex')
    ).toBe(key);
  });

  it('builds the release id as uuidv5 of the edit name in the competition namespace', () => {
    expect(creditReleaseId(competitionId, entryId, key)).toBe(
      '47bd1745-65e2-5936-8505-228a472fb480'
    );
  });
});
