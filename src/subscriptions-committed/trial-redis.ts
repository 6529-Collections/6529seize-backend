import { CustomApiCompliantException } from '@/exceptions';
import { runBoundedCommand } from '@/redis';
import type { TrialState, TrialStore } from './trial-store';

// Redis enforces the quote deadline even if a client times out or retries in transit.
// Missing revisions fail closed on confirmation. PXAT also bounds the seed lifetime.
export const UPDATE_TRIAL = `
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  if now >= tonumber(ARGV[3]) or now >= tonumber(ARGV[4]) then return 0 end
  local current = redis.call('GET', KEYS[1])
  if ARGV[1] == '' then
    if current then return 0 end
  else
    if not current then return 0 end
    local state = cjson.decode(current)
    if state.revision ~= ARGV[1] or now >= state.expiresAtMs then return 0 end
  end
  redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[4])
  return 1
`;

function key(wallet: string) {
  return `staging:memes:commitment-trial:v1:${wallet}`;
}

function unavailable(): never {
  throw new CustomApiCompliantException(
    503,
    'Trial unavailable. Refresh before retrying.'
  );
}

export const trialRedisStore: TrialStore = {
  async get(wallet) {
    try {
      const raw = await runBoundedCommand('read trial', (client) =>
        client.get(key(wallet))
      );
      if (raw === null) return null;
      const state: TrialState = JSON.parse(raw);
      if (!state.revision || !Number.isSafeInteger(state.expiresAtMs))
        return unavailable();
      return state;
    } catch {
      return unavailable();
    }
  },
  async compareAndSet(wallet, expectedRevision, next, validUntilMs) {
    try {
      const result = await runBoundedCommand('update trial', (client) =>
        client.eval(UPDATE_TRIAL, {
          keys: [key(wallet)],
          arguments: [
            expectedRevision ?? '',
            JSON.stringify(next),
            String(validUntilMs),
            String(next.expiresAtMs)
          ]
        })
      );
      return result === 1;
    } catch {
      return unavailable();
    }
  }
};
