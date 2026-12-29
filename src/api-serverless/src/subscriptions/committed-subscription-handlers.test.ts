import { randomUUID } from 'node:crypto';
import type {
  PreviewCommittedSubscriptionRequest,
  ConfirmCommittedSubscriptionRequest,
  ResetCommittedSubscriptionRequest
} from '@/api/generated/routes/operations';
import type { TrialState } from '@/subscriptions-committed/trial-store';
import { trialRedisStore } from '@/subscriptions-committed/trial-redis';
import {
  handlePreviewCommittedSubscription as preview,
  handleConfirmCommittedSubscription as confirm,
  handleResetCommittedSubscription as reset
} from './committed-subscription.handlers';

const wallet = '0x' + 'a'.repeat(40);
let proxy = false;
jest.mock('@/api/auth/auth', () => ({
  getWalletOrThrow: () => wallet,
  getAuthenticationContext: async () => ({
    isAuthenticatedAsProxy: () => proxy
  })
}));
jest.mock('@/subscriptions-committed/trial-redis', () => ({
  trialRedisStore: { get: jest.fn(), compareAndSet: jest.fn() }
}));

function read() {
  return {
    query: { seasons: '1', quantity: '1' },
    res: { set: jest.fn() }
  } as unknown as PreviewCommittedSubscriptionRequest;
}
function request(body: unknown) {
  return { body } as ConfirmCommittedSubscriptionRequest;
}
describe('staging commitment handlers', () => {
  const original = process.env;
  beforeEach(() => {
    process.env = {
      ...original,
      NODE_ENV: 'development',
      DISABLE_COMMITTED_TRIAL: '',
      DROP_FORGE_STAGE: 'staging'
    };
    proxy = false;
    let state: TrialState | null = null;
    jest.clearAllMocks();
    jest.mocked(trialRedisStore.get).mockImplementation(async () => state);
    jest
      .mocked(trialRedisStore.compareAndSet)
      .mockImplementation(async (_, rev, next) => {
        if ((state?.revision ?? null) !== rev) return false;
        state = next;
        return true;
      });
  });
  afterEach(() => {
    process.env = original;
  });
  it('does not let proxy users or production reach the store', async () => {
    proxy = true;
    await expect(preview(read())).rejects.toThrow('directly');
    proxy = false;
    process.env.DISABLE_COMMITTED_TRIAL = '1';
    await expect(preview(read())).rejects.toThrow('disabled');
    await expect(confirm(request({}))).rejects.toThrow('disabled');
    await expect(
      reset({} as ResetCommittedSubscriptionRequest)
    ).rejects.toThrow('disabled');
    delete process.env.DISABLE_COMMITTED_TRIAL;
    delete process.env.DROP_FORGE_STAGE;
    await expect(preview(read())).rejects.toThrow('disabled');
    process.env.DROP_FORGE_STAGE = 'staging';
    process.env.NODE_ENV = 'production';
    await expect(confirm(request({}))).rejects.toThrow('disabled');
    await expect(
      reset({} as ResetCommittedSubscriptionRequest)
    ).rejects.toThrow('disabled');
    expect(trialRedisStore.get).not.toHaveBeenCalled();
  });
  it('freezes a direct simulated quote only after strict confirmation', async () => {
    const req = read();
    const result = await preview(req);
    expect(req.res?.set).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store'
    );
    expect(result).toMatchObject({
      wallet,
      simulation: true,
      quote: { seasons: 1, quantity: 1, status: 'AVAILABLE' }
    });
    const body = {
      quote_id: result.quote.quote_id,
      accept_terms: true,
      seasons: 1,
      quantity: 1,
      idempotency_key: randomUUID()
    };
    for (const patch of [
      { accept_terms: 'true' },
      { accept_terms: false },
      { quantity: 0 },
      { wallet },
      { quantity: 1.1 },
      { seasons: 17 },
      { cards: 39 },
      { season_number: 18 },
      { plan: 'FLEXIBLE' },
      { idempotency_key: 'abc' }
    ]) {
      await expect(confirm(request({ ...body, ...patch }))).rejects.toThrow();
    }
    const receipt = await confirm(request(body));
    expect(receipt.quote).toEqual(result.quote);
    expect((await preview(read())).commitment).toEqual(receipt);
    expect(
      await reset({
        body: { commitment_id: receipt.id }
      } as ResetCommittedSubscriptionRequest)
    ).toEqual({ reset: true });
    expect((await preview(read())).commitment).toBeUndefined();
  });
});
