const mockFetchMemesExtended = jest.fn();

jest.mock('@/db-api', () => ({
  fetchMemesExtended: mockFetchMemesExtended
}));

import fc from 'fast-check';
import { MEMES_EXTENDED_SORT } from '@/api/api-filters';
import type { GetMemesExtendedDataRequest } from '@/api/generated/routes/operations';
import { handleGetMemesExtendedData } from './memes-extended-data.handlers';
import { BadRequestException } from '@/exceptions';

function request(query: Record<string, unknown>): GetMemesExtendedDataRequest {
  return {
    query,
    originalUrl: '/api/memes_extended_data',
    protocol: 'https',
    get: () => 'api.example.test'
  } as unknown as GetMemesExtendedDataRequest;
}

/** The sort column and keyword the handler passes to the query. */
async function orderBy(
  query: Record<string, unknown>
): Promise<{ column: unknown; keyword: unknown }> {
  mockFetchMemesExtended.mockReset();
  mockFetchMemesExtended.mockResolvedValue({
    count: 0,
    page: 1,
    next: null,
    data: []
  });
  await handleGetMemesExtendedData(request(query));
  expect(mockFetchMemesExtended).toHaveBeenCalledTimes(1);
  const args = mockFetchMemesExtended.mock.calls[0];
  return { column: args[4], keyword: args[5] };
}

const isDirection = (value: string) =>
  ['ASC', 'DESC'].includes(value.toUpperCase());

describe('handleGetMemesExtendedData sort', () => {
  it.each(MEMES_EXTENDED_SORT)('passes the listed column %s', async (sort) => {
    expect((await orderBy({ sort })).column).toBe(sort);
  });

  it('falls back to age for anything not on the list', async () => {
    for (const sort of [undefined, '', 'id', 'name', 'AGE', 'age desc']) {
      expect((await orderBy({ sort })).column).toBe('age');
    }
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string().filter((it) => !MEMES_EXTENDED_SORT.includes(it)),
          fc.array(fc.constantFrom(...MEMES_EXTENDED_SORT), { minLength: 1 })
        ),
        async (sort) => {
          expect((await orderBy({ sort })).column).toBe('age');
        }
      )
    );
  });

  it('turns asc or desc in any letter case into the keyword', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.mixedCase(fc.constantFrom('asc', 'desc')),
        async (direction) => {
          expect((await orderBy({ sort_direction: direction })).keyword).toBe(
            direction.toUpperCase()
          );
        }
      )
    );
  });

  it('sorts descending for any other direction', async () => {
    for (const direction of [undefined, '', 'sideways', 'asc;']) {
      expect((await orderBy({ sort_direction: direction })).keyword).toBe(
        'DESC'
      );
    }
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((it) => !isDirection(it)),
        async (direction) => {
          expect((await orderBy({ sort_direction: direction })).keyword).toBe(
            'DESC'
          );
        }
      )
    );
  });

  it('refuses a repeated sort_direction with 400 before any query', async () => {
    // It used to fail with a TypeError (a 500); rule 5 makes it a 400.
    mockFetchMemesExtended.mockReset();
    await expect(
      handleGetMemesExtendedData(request({ sort_direction: ['asc', 'desc'] }))
    ).rejects.toThrow(
      new BadRequestException('sort_direction must be a single value')
    );
    expect(mockFetchMemesExtended).not.toHaveBeenCalled();
  });
});
