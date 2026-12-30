const mockFetchGradients = jest.fn();

jest.mock('@/db-api', () => ({
  fetchGradients: mockFetchGradients
}));

import fc from 'fast-check';
import type { GetGradientsRequest } from '@/api/generated/routes/operations';
import { handleGetGradients } from './nft-lists.handlers';
import { BadRequestException } from '@/exceptions';

const GRADIENT_SORTS = ['id', 'tdh'];

function request(query: Record<string, unknown>): GetGradientsRequest {
  return {
    query,
    originalUrl: '/api/nfts/gradients',
    protocol: 'https',
    get: () => 'api.example.test'
  } as unknown as GetGradientsRequest;
}

/** The sort column and keyword the handler passes to the query. */
async function orderBy(
  query: Record<string, unknown>
): Promise<{ column: unknown; keyword: unknown }> {
  mockFetchGradients.mockReset();
  mockFetchGradients.mockResolvedValue({
    count: 0,
    page: 1,
    next: null,
    data: []
  });
  await handleGetGradients(request(query));
  expect(mockFetchGradients).toHaveBeenCalledTimes(1);
  const args = mockFetchGradients.mock.calls[0];
  return { column: args[3], keyword: args[4] };
}

const isDirection = (value: string) =>
  ['ASC', 'DESC'].includes(value.toUpperCase());

describe('handleGetGradients sort', () => {
  it.each(GRADIENT_SORTS)('passes the listed column %s', async (sort) => {
    expect((await orderBy({ sort })).column).toBe(sort);
  });

  it('falls back to id for anything not on the list', async () => {
    for (const sort of [undefined, '', 'name', 'TDH', 'tdh desc']) {
      expect((await orderBy({ sort })).column).toBe('id');
    }
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string().filter((it) => !GRADIENT_SORTS.includes(it)),
          fc.array(fc.constantFrom(...GRADIENT_SORTS), { minLength: 1 })
        ),
        async (sort) => {
          expect((await orderBy({ sort })).column).toBe('id');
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

  it('sorts ascending for any other direction', async () => {
    for (const direction of [undefined, '', 'sideways', 'desc;']) {
      expect((await orderBy({ sort_direction: direction })).keyword).toBe(
        'ASC'
      );
    }
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((it) => !isDirection(it)),
        async (direction) => {
          expect((await orderBy({ sort_direction: direction })).keyword).toBe(
            'ASC'
          );
        }
      )
    );
  });

  it('refuses a repeated sort_direction with 400 before any query', async () => {
    // It used to fail with a TypeError (a 500); rule 5 makes it a 400.
    mockFetchGradients.mockReset();
    await expect(
      handleGetGradients(request({ sort_direction: ['asc', 'desc'] }))
    ).rejects.toThrow(
      new BadRequestException('sort_direction must be a single value')
    );
    expect(mockFetchGradients).not.toHaveBeenCalled();
  });
});
