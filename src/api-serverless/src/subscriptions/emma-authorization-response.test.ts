import fetch from 'node-fetch';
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

jest.mock('node-fetch', () => jest.fn());
afterEach(() => jest.resetAllMocks());

it('keeps the background limits off direct manual requests', async () => {
  const { Response } =
    jest.requireActual<typeof import('node-fetch')>('node-fetch');
  jest.mocked(fetch).mockResolvedValueOnce(new Response('[]'));
  const phases = await fetchDistributionPhases('operator', 'plan');
  expect(phases).toEqual([]);
  const [, init] = jest.mocked(fetch).mock.calls[0];
  expect(init?.redirect).toBe('error');
  expect(init?.timeout).toBeUndefined();
  expect(init?.size).toBeUndefined();
});

it.each([401, 403])(
  'recognizes rejected operator access even when EMMA returns no JSON body (%i)',
  async (status) => {
    const json = jest.fn().mockRejectedValue(new Error('not JSON'));
    jest
      .mocked(fetch)
      .mockResolvedValue({ status, json } as unknown as Awaited<
        ReturnType<typeof fetch>
      >);
    const operations: Array<() => Promise<unknown>> = [
      () =>
        fetchDistributionOperations('Bearer operator', 'plan', 'background'),
      () => fetchPhaseName('Bearer operator', 'plan', 'phase', 'background'),
      () => fetchPhaseResults('Bearer operator', 'plan', 'phase', 'background')
    ];
    for (const operation of operations)
      await expect(withPreparationAuth(operation)).rejects.toThrow(
        PreparationAuthRequired
      );
    expect(json).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        redirect: 'error',
        timeout: 20_000,
        size: 32 * 1024 * 1024,
        headers: {
          accept: 'application/json',
          Authorization: 'Bearer operator'
        }
      })
    );
  }
);
