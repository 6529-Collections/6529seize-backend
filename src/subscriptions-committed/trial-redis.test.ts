import { randomUUID } from 'node:crypto';
import { createClient, RedisClientType } from 'redis';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { runBoundedCommand } from '@/redis';
import { trialRedisStore } from './trial-redis';
import { SubscriptionTrial } from './trial';

jest.mock('@/redis', () => ({ runBoundedCommand: jest.fn() }));

describe('Redis trial atomicity', () => {
  let container: StartedTestContainer;
  let redis: RedisClientType;
  const wallet = '0x' + 'f'.repeat(40);
  const selection = { seasons: 1, quantity: 1 } as const;
  const service = new SubscriptionTrial(trialRedisStore);
  beforeAll(async () => {
    container = await new GenericContainer('redis:7.4.5-alpine')
      .withExposedPorts(6379)
      .start();
    redis = createClient({
      url: `redis://${container.getHost()}:${container.getMappedPort(6379)}`
    });
    await redis.connect();
    jest
      .mocked(runBoundedCommand)
      .mockImplementation((_, command) => command(redis));
  }, 120000);
  afterAll(async () => {
    if (redis?.isOpen) await redis.quit();
    await container?.stop();
  });

  it('serializes competing confirms, supports exact retries and prevents stale resets', async () => {
    const first = await Promise.all(
      Array.from({ length: 4 }, () => service.preview(wallet, selection))
    );
    const body = {
      ...selection,
      quote_id: first[0].quote.quote_id,
      idempotency_key: randomUUID(),
      accept_terms: true
    };
    const competing = { ...body, idempotency_key: randomUUID() };
    const results = await Promise.allSettled([
      service.confirm(wallet, body),
      service.confirm(wallet, competing)
    ]);
    const winners = results.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const winner = results[0].status === 'fulfilled' ? body : competing;
    const receipt = await service.confirm(wallet, winner);
    expect(winners[0]).toEqual({ status: 'fulfilled', value: receipt });
    await expect(
      service.confirm(wallet, { ...winner, quantity: 2 })
    ).rejects.toThrow('Refresh');
    const current = await service.preview(wallet, selection);
    expect(current.commitment).toEqual(receipt);
    expect(current.quote.status).toBe('ALREADY_COMMITTED');
    expect(current.available_wei).toBe(receipt.remaining_wei);
    await service.reset(wallet, receipt.id);
    await expect(service.confirm(wallet, body)).rejects.toThrow('Refresh');
    const next = await service.preview(wallet, selection);
    const nextReceipt = await service.confirm(wallet, {
      ...body,
      quote_id: next.quote.quote_id,
      idempotency_key: randomUUID()
    });
    await expect(service.reset(wallet, receipt.id)).rejects.toThrow('Refresh');
    expect((await service.preview(wallet, selection)).commitment).toEqual(
      nextReceipt
    );
  });

  it('checks deadlines at the Redis write and reports unavailable reads', async () => {
    const state = { revision: randomUUID(), expiresAtMs: Date.now() + 60000 };
    await expect(
      trialRedisStore.compareAndSet('other', null, state, Date.now() - 30000)
    ).resolves.toBe(false);
    expect(await trialRedisStore.get('other')).toBeNull();
    jest
      .mocked(runBoundedCommand)
      .mockRejectedValueOnce(new Error('disconnected'));
    await expect(service.preview(wallet, selection)).rejects.toThrow(
      'Trial unavailable'
    );
  });
});
