jest.mock('@/db-api', () => ({
  fetchDelegations: jest.fn(),
  fetchDelegationsByUseCase: jest.fn()
}));

import { fetchDelegations, fetchDelegationsByUseCase } from '@/db-api';
import {
  handleGetDelegations,
  handleGetWalletDelegations
} from './delegations.handlers';

type Handler = (req: any) => Promise<unknown>;

const page = { count: 0, page: 1, next: null, data: [] };

describe('delegations handlers pagination', () => {
  beforeEach(() => {
    jest.mocked(fetchDelegations).mockReset().mockResolvedValue(page);
    jest.mocked(fetchDelegationsByUseCase).mockReset().mockResolvedValue(page);
  });

  describe.each([
    {
      route: '/:wallet',
      handler: handleGetWalletDelegations as Handler,
      mock: () => jest.mocked(fetchDelegations),
      expectedArgs: (size: number, pageNo: number) => ['0xabc', size, pageNo]
    },
    {
      route: '/',
      handler: handleGetDelegations as Handler,
      mock: () => jest.mocked(fetchDelegationsByUseCase),
      expectedArgs: (size: number, pageNo: number) => [
        undefined,
        undefined,
        false,
        size,
        pageNo
      ]
    }
  ])('$route', ({ handler, mock, expectedArgs }) => {
    async function call(query: Record<string, string>) {
      await handler({ params: { wallet: '0xabc' }, query });
      return mock().mock.calls[0];
    }

    it('uses the default page size and first page when nothing is requested', async () => {
      expect(await call({})).toEqual(expectedArgs(50, 1));
    });

    it.each(['0', '-1', '-100'])(
      'floors page size %p at 1 so a LIMIT is always applied',
      async (pageSize) => {
        expect(await call({ page_size: pageSize })).toEqual(expectedArgs(1, 1));
      }
    );

    it.each(['0', '-1', '-100'])(
      'floors page %p at the first page',
      async (pageNo) => {
        expect(await call({ page: pageNo })).toEqual(expectedArgs(50, 1));
      }
    );

    it('falls back to defaults for non-numeric values', async () => {
      expect(await call({ page_size: 'abc', page: 'xyz' })).toEqual(
        expectedArgs(50, 1)
      );
    });

    it('caps oversized page sizes at the default maximum', async () => {
      expect(await call({ page_size: '500' })).toEqual(expectedArgs(50, 1));
    });

    it('keeps valid page size and page values', async () => {
      expect(await call({ page_size: '10', page: '3' })).toEqual(
        expectedArgs(10, 3)
      );
    });

    it.each(['1', '26553065', 'abc'])(
      'ignores a block query value of %p',
      async (block) => {
        expect(await call({ block })).toEqual(expectedArgs(50, 1));
      }
    );
  });
});

describe('delegations handlers query values', () => {
  beforeEach(() => {
    jest.mocked(fetchDelegationsByUseCase).mockReset().mockResolvedValue(page);
  });

  it('passes use cases and collections through and sets the next link', async () => {
    jest
      .mocked(fetchDelegationsByUseCase)
      .mockResolvedValueOnce({ ...page, next: 'true' });
    const result = await handleGetDelegations({
      query: { use_case: ['1', '2'], collection: '0xc', show_expired: 'true' },
      protocol: 'http',
      get: () => 'host',
      originalUrl: '/api/delegations?use_case=1&use_case=2'
    } as any);

    expect(jest.mocked(fetchDelegationsByUseCase).mock.calls[0]).toEqual([
      '0xc',
      ['1', '2'],
      true,
      50,
      1
    ]);
    expect(result.next).toContain('page=2');
  });

  it.each(['yes', 'TRUE', ''])(
    'treats show_expired %p as false',
    async (value) => {
      await handleGetDelegations({ query: { show_expired: value } } as any);
      expect(jest.mocked(fetchDelegationsByUseCase).mock.calls[0][2]).toBe(
        false
      );
    }
  );
});
