import { ReadableStream } from 'node:stream/web';
import {
  fetchDistributionOperations,
  fetchDistributionPhases,
  fetchPhaseName,
  fetchPhaseResults
} from './api.subscriptions.allowlist';
import {
  PreparationAuthRequired,
  withPreparationAuth
} from '@/drop-forge/drop-forge.preparation-auth';

const transport = jest.spyOn(globalThis, 'fetch').mockReset();
afterAll(() => transport.mockRestore());
afterEach(() => jest.resetAllMocks());

it('keeps the background limits off direct manual requests', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(new Response('[]'));
  const phases = await fetchDistributionPhases('operator', 'plan');
  expect(phases).toEqual([]);
  const [, init] = jest.mocked(fetch).mock.calls[0];
  expect(init?.redirect).toBe('error');
  expect(init?.signal).toBeUndefined();
  expect(init).not.toHaveProperty('timeout');
  expect(init).not.toHaveProperty('size');
});

it.each([401, 403])(
  'recognizes rejected operator access even when EMMA returns no JSON body (%i)',
  async (status) => {
    const operations: Array<() => Promise<unknown>> = [
      () =>
        fetchDistributionOperations('Bearer operator', 'plan', 'background'),
      () => fetchPhaseName('Bearer operator', 'plan', 'phase', 'background'),
      () => fetchPhaseResults('Bearer operator', 'plan', 'phase', 'background')
    ];
    for (const operation of operations) {
      const response = new Response('not JSON', { status });
      const json = jest.spyOn(response, 'json');
      const cancel = jest.spyOn(response.body!, 'cancel');
      transport.mockResolvedValueOnce(response);
      await expect(withPreparationAuth(operation)).rejects.toThrow(
        PreparationAuthRequired
      );
      expect(json).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
    }
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
        headers: {
          accept: 'application/json',
          Authorization: 'Bearer operator'
        }
      })
    );
  }
);

it('reads background JSON with a 20-second deadline', async () => {
  const deadline = new AbortController().signal;
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline);
  try {
    transport.mockResolvedValueOnce(new Response('{"name":"round one"}'));
    await expect(
      fetchPhaseName('operator', 'plan', 'first', 'background')
    ).resolves.toBe('round one');
    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(transport.mock.calls[0][1]?.signal).toBe(deadline);
  } finally {
    timeout.mockRestore();
  }
});

it('cancels a background response on the first byte over 32 MiB', async () => {
  const cancel = jest.fn();
  const megabyte = new Uint8Array(1024 * 1024);
  let reads = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads++;
        if (reads <= 32) controller.enqueue(megabyte);
        else if (reads === 33) controller.enqueue(new Uint8Array(1));
        else controller.close();
      },
      cancel
    },
    { highWaterMark: 0 }
  );
  transport.mockResolvedValueOnce(new Response(body));
  await expect(
    fetchDistributionPhases('operator', 'plan', 'background')
  ).rejects.toThrow('32 MiB');
  expect(reads).toBe(33);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
});

it.each(['manual', 'background'] as const)(
  'keeps the EMMA error message for %s requests',
  async (mode) => {
    transport.mockResolvedValueOnce(
      new Response('{"message":"No such plan"}', { status: 404 })
    );
    await expect(
      fetchDistributionPhases('operator', 'plan', mode)
    ).rejects.toThrow('No such plan');
  }
);
