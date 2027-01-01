const mockFetchMemesLite = jest.fn();

jest.mock('@/db-api', () => ({
  fetchMemesLite: mockFetchMemesLite
}));

import fc from 'fast-check';
import type { GetMemesLiteRequest } from '@/api/generated/routes/operations';
import { handleGetMemesLite } from './memes-lists.handlers';
import { BadRequestException } from '@/exceptions';

function request(query: Record<string, unknown>): GetMemesLiteRequest {
  return {
    query,
    originalUrl: '/api/memes_lite',
    protocol: 'https',
    get: () => 'api.example.test'
  } as unknown as GetMemesLiteRequest;
}

/** The sort keyword the handler passes to the query. */
async function keyword(sortDirection: unknown): Promise<unknown> {
  mockFetchMemesLite.mockReset();
  mockFetchMemesLite.mockResolvedValue({
    count: 0,
    page: 1,
    next: null,
    data: []
  });
  await handleGetMemesLite(request({ sort_direction: sortDirection }));
  expect(mockFetchMemesLite).toHaveBeenCalledTimes(1);
  return mockFetchMemesLite.mock.calls[0][0];
}

const isDirection = (value: string) =>
  ['ASC', 'DESC'].includes(value.toUpperCase());

describe('handleGetMemesLite sort direction', () => {
  it('turns asc or desc in any letter case into the keyword', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.mixedCase(fc.constantFrom('asc', 'desc')),
        async (direction) => {
          expect(await keyword(direction)).toBe(direction.toUpperCase());
        }
      )
    );
  });

  it('sorts ascending for any other direction', async () => {
    for (const direction of [undefined, '', 'sideways', 'desc;']) {
      expect(await keyword(direction)).toBe('ASC');
    }
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((it) => !isDirection(it)),
        async (direction) => {
          expect(await keyword(direction)).toBe('ASC');
        }
      )
    );
  });

  it('refuses a repeated sort_direction with 400 before any query', async () => {
    // It used to fail with a TypeError (a 500); rule 5 makes it a 400.
    mockFetchMemesLite.mockReset();
    await expect(
      handleGetMemesLite(request({ sort_direction: ['asc', 'desc'] }))
    ).rejects.toThrow(
      new BadRequestException('sort_direction must be a single value')
    );
    expect(mockFetchMemesLite).not.toHaveBeenCalled();
  });
});
