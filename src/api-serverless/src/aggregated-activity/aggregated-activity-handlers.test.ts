import { Server } from 'node:http';
import express, { NextFunction, Request, Response } from 'express';
import fc from 'fast-check';

// The validator files are build output that the CI test job does not
// generate; build each operation's validators from openapi.yaml instead, the
// first time a request reaches it.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

jest.mock('@/api/request-cache', () => ({
  cacheRequest: () => (_req: unknown, _res: unknown, next: () => void) => next()
}));

jest.mock('@/api/aggregated-activity/api.aggregated-activity.db', () => ({
  ...jest.requireActual('@/api/aggregated-activity/api.aggregated-activity.db'),
  fetchAggregatedActivity: jest.fn(),
  fetchAggregatedActivityForConsolidationKey: jest.fn(),
  fetchMemesAggregatedActivityForConsolidationKey: jest.fn(),
  fetchAggregatedActivityForWallet: jest.fn(),
  fetchMemesAggregatedActivityForWallet: jest.fn()
}));

import {
  fetchAggregatedActivity,
  fetchAggregatedActivityForConsolidationKey,
  fetchAggregatedActivityForWallet,
  fetchMemesAggregatedActivityForConsolidationKey,
  fetchMemesAggregatedActivityForWallet
} from '@/api/aggregated-activity/api.aggregated-activity.db';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import { Logger } from '@/logging';
import type { ApiAggregatedActivityRow } from '@/api/generated/models/ApiAggregatedActivityRow';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

function createTestApp() {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  return app;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const COUNTER_FIELDS = [
  'primary_purchases_value',
  'primary_purchases_count',
  'secondary_purchases_value',
  'secondary_purchases_count',
  'burns',
  'sales_value',
  'sales_count',
  'airdrops',
  'transfers_in',
  'transfers_out'
];
/** Every activity counter at 0, for each collection suffix given. */
function counters(...suffixes: string[]): Record<string, number> {
  return Object.fromEntries(
    suffixes.flatMap((suffix) =>
      COUNTER_FIELDS.map((field) => [`${field}${suffix}`, 0])
    )
  );
}
const ALL_COLLECTIONS = ['', '_memes', '_memelab', '_gradients', '_nextgen'];
const timestamps = {
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z'
};
const consolidated = {
  consolidation_key: '0xa-0xb',
  ...timestamps,
  ...counters(...ALL_COLLECTIONS),
  primary_purchases_count: 3
};
const memesRows = [
  {
    consolidation_key: '0xa-0xb',
    ...timestamps,
    season: 1,
    ...counters(''),
    primary_purchases_count: 2
  }
];
const walletMemesRows = [
  {
    wallet: '0xabc',
    ...timestamps,
    season: 1,
    ...counters(''),
    primary_purchases_count: 2
  }
];
const pageRow: ApiAggregatedActivityRow = {
  consolidation_key: '0xa-0xb',
  primary_purchases_count: 3,
  primary_purchases_value: 0.3,
  secondary_purchases_count: 0,
  secondary_purchases_value: 0,
  sales_count: 0,
  sales_value: 0,
  transfers_in: 0,
  transfers_out: 0,
  airdrops: 0,
  burns: 0,
  handle: null,
  pfp_url: null,
  rep_score: null,
  cic_score: null,
  primary_wallet: null,
  consolidation_display: null,
  boosted_tdh: null,
  level: 0
};

describe('aggregated activity reads on the generated router', () => {
  const validationEnv = process.env.OPENAPI_REQUEST_VALIDATION;
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  });
  afterAll(() => {
    if (validationEnv === undefined)
      delete process.env.OPENAPI_REQUEST_VALIDATION;
    else process.env.OPENAPI_REQUEST_VALIDATION = validationEnv;
  });
  afterEach(() => jest.resetAllMocks());

  describe('GET /aggregated-activity/consolidation/:consolidation_key', () => {
    it('returns the row for the key as given', async () => {
      jest
        .mocked(fetchAggregatedActivityForConsolidationKey)
        .mockResolvedValue(consolidated as any);

      await expect(
        get('/aggregated-activity/consolidation/0xA-0xb')
      ).resolves.toEqual({ status: 200, body: consolidated });
      expect(fetchAggregatedActivityForConsolidationKey).toHaveBeenCalledWith(
        '0xA-0xb'
      );
    });

    it('answers 404 with the old message when there is no row', async () => {
      jest
        .mocked(fetchAggregatedActivityForConsolidationKey)
        .mockResolvedValue(null as any);

      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb')
      ).resolves.toEqual({
        status: 404,
        body: {
          error: 'Consolidated Aggregated activity for 0xa-0xb not found'
        }
      });
    });

    it('passes any key through unchanged', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.stringMatching(/^[0-9a-zA-Z-]{1,40}$/),
          async (key) => {
            jest
              .mocked(fetchAggregatedActivityForConsolidationKey)
              .mockReset()
              .mockResolvedValue(consolidated as any);
            const { status } = await get(
              `/aggregated-activity/consolidation/${key}`
            );
            expect(status).toBe(200);
            expect(
              fetchAggregatedActivityForConsolidationKey
            ).toHaveBeenCalledWith(key);
          }
        ),
        { numRuns: 15 }
      );
    });
  });

  describe('GET /aggregated-activity/consolidation/:consolidation_key/memes', () => {
    it('returns the season rows, also when there are none', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForConsolidationKey)
        .mockResolvedValueOnce(memesRows as any)
        .mockResolvedValueOnce([]);

      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb/memes')
      ).resolves.toEqual({ status: 200, body: memesRows });
      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb/memes')
      ).resolves.toEqual({ status: 200, body: [] });
      expect(
        fetchMemesAggregatedActivityForConsolidationKey
      ).toHaveBeenCalledWith('0xa-0xb');
    });

    it('answers 404 with the old message when the read returns nothing', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForConsolidationKey)
        .mockResolvedValue(null as any);

      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb/memes')
      ).resolves.toEqual({
        status: 404,
        body: {
          error: 'Consolidated Memes Aggregated activity for 0xa-0xb not found'
        }
      });
    });
  });

  describe('GET /aggregated-activity/wallet/:wallet', () => {
    it('returns the row for the wallet in the case it was sent', async () => {
      const row = {
        wallet: '0xabc',
        ...timestamps,
        block_reference: 1,
        ...counters(...ALL_COLLECTIONS),
        airdrops: 1
      };
      jest
        .mocked(fetchAggregatedActivityForWallet)
        .mockResolvedValue(row as any);

      await expect(get('/aggregated-activity/wallet/0xABC')).resolves.toEqual({
        status: 200,
        body: row
      });
      expect(fetchAggregatedActivityForWallet).toHaveBeenCalledWith('0xABC');
    });

    it('answers 404 with the old message when there is no row', async () => {
      jest
        .mocked(fetchAggregatedActivityForWallet)
        .mockResolvedValue(null as any);

      await expect(get('/aggregated-activity/wallet/0xabc')).resolves.toEqual({
        status: 404,
        body: { error: 'Wallet Aggregated activity for 0xabc not found' }
      });
    });
  });

  describe('GET /aggregated-activity/wallet/:wallet/memes', () => {
    it('returns the season rows', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForWallet)
        .mockResolvedValue(walletMemesRows as any);

      await expect(
        get('/aggregated-activity/wallet/0xabc/memes')
      ).resolves.toEqual({ status: 200, body: walletMemesRows });
      expect(fetchMemesAggregatedActivityForWallet).toHaveBeenCalledWith(
        '0xabc'
      );
    });

    it('answers 404 with the old message when the read returns nothing', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForWallet)
        .mockResolvedValue(null as any);

      await expect(
        get('/aggregated-activity/wallet/0xabc/memes')
      ).resolves.toEqual({
        status: 404,
        body: { error: 'Wallet Memes Aggregated activity for 0xabc not found' }
      });
    });
  });
});

async function getRaw(path: string) {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const origin = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${origin}${path}`);
    return {
      origin,
      status: response.status,
      headers: response.headers,
      text: await response.text()
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// GET /aggregated-activity is a raw generated route: the handler picks JSON
// or CSV.
describe('GET /aggregated-activity on the generated router', () => {
  const validationEnv = {
    OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
    OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
      process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
  };
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
  });
  afterAll(() => {
    for (const [name, value] of Object.entries(validationEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  beforeEach(() => {
    jest.mocked(fetchAggregatedActivity).mockImplementation(
      async () =>
        ({
          count: 2,
          page: 1,
          next: 'true',
          data: [pageRow]
        }) as any
    );
  });
  afterEach(() => {
    jest.resetAllMocks();
    jest.restoreAllMocks();
  });

  it('reads the first page by the first sort, with a next link from the request', async () => {
    const answer = await getRaw('/aggregated-activity?search=0xabc');

    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(JSON.parse(answer.text)).toEqual({
      count: 2,
      page: 1,
      next: `${answer.origin}/aggregated-activity?search=0xabc&page=2`,
      data: [pageRow]
    });
    expect(fetchAggregatedActivity).toHaveBeenCalledWith(
      'primary_purchases_count',
      'DESC',
      1,
      DEFAULT_PAGE_SIZE,
      {
        search: '0xabc',
        content: undefined,
        collector: undefined,
        season: undefined
      }
    );
  });

  it('keeps a known sort and the direction as sent, and resolves filters in any case', async () => {
    await getRaw(
      '/aggregated-activity?sort=sales_count&sort_direction=asc&page=2&page_size=3&content=memes&collector=meme%20szn%20set&season=4'
    );

    expect(fetchAggregatedActivity).toHaveBeenCalledWith(
      'sales_count',
      'asc',
      2,
      3,
      {
        search: undefined,
        content: 'Memes',
        collector: 'Meme SZN Set',
        season: 4
      }
    );
  });

  it('falls back to the first sort for an unknown one', async () => {
    await getRaw('/aggregated-activity?sort=boosted_tdh');

    expect(jest.mocked(fetchAggregatedActivity).mock.calls[0][0]).toBe(
      'primary_purchases_count'
    );
  });

  it.each(['true', 'false', '1', 'yes'])(
    'sends the page as CSV for download_page=%s, with no request drift',
    async (value) => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const answer = await getRaw(
        `/aggregated-activity?download_page=${value}`
      );

      expect(
        warn.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith('openapi_contract_mismatch '))
      ).toEqual([]);
      expect(answer.status).toBe(200);
      expect(answer.headers.get('content-type')).toBe(
        'text/csv; charset=utf-8'
      );
      expect(answer.headers.get('content-disposition')).toBe(
        'attachment; filename="consolidated_metrics.csv"'
      );
      expect(answer.text.split(/\r?\n/)[0]).toBe(
        'consolidation_key,primary_purchases_count,primary_purchases_value,secondary_purchases_count,secondary_purchases_value,sales_count,sales_value,transfers_in,transfers_out,airdrops,burns,handle,pfp_url,rep_score,cic_score,primary_wallet,consolidation_display,boosted_tdh,level'
      );
      expect(fetchAggregatedActivity).toHaveBeenCalledWith(
        'primary_purchases_count',
        'DESC',
        1,
        DEFAULT_PAGE_SIZE,
        expect.anything()
      );
    }
  );

  it('serves any letter case, unknown values and large pages with no request drift', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const requestMismatches = () =>
      warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith('openapi_contract_mismatch '))
        .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
        .filter((fields) => fields.direction === 'request');

    const cased = await getRaw(
      '/aggregated-activity?sort=SALES_VALUE&sort_direction=asc&content=memes&collector=genesis%20set&page_size=500'
    );
    const unknown = await getRaw(
      '/aggregated-activity?sort=boosted_tdh&sort_direction=sideways&content=Rememes&collector=Whales'
    );

    expect([cased.status, unknown.status]).toEqual([200, 200]);
    expect(jest.mocked(fetchAggregatedActivity).mock.calls).toEqual([
      [
        'SALES_VALUE',
        'asc',
        1,
        500,
        expect.objectContaining({
          content: 'Memes',
          collector: 'Genesis Set'
        })
      ],
      [
        'primary_purchases_count',
        'DESC',
        1,
        DEFAULT_PAGE_SIZE,
        expect.objectContaining({ content: undefined, collector: undefined })
      ]
    ]);
    expect(requestMismatches()).toEqual([]);

    const refused = await getRaw('/aggregated-activity?page_size=0');
    expect(refused.status).toBe(400);
    expect(requestMismatches()).toEqual([
      expect.objectContaining({
        outcome: 'request_invalid_rejected',
        instancePath: '/page_size'
      })
    ]);
  });

  it('answers JSON when download_page and download_all are empty', async () => {
    const answer = await getRaw(
      '/aggregated-activity?download_page=&download_all='
    );

    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(fetchAggregatedActivity).toHaveBeenCalledWith(
      'primary_purchases_count',
      'DESC',
      1,
      DEFAULT_PAGE_SIZE,
      expect.anything()
    );
  });

  it('reads every row for download_all, ignoring page and page_size', async () => {
    const answer = await getRaw(
      '/aggregated-activity?download_all=true&page=3&page_size=5'
    );

    expect(answer.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(fetchAggregatedActivity).toHaveBeenCalledWith(
      'primary_purchases_count',
      'DESC',
      1,
      Number.MAX_SAFE_INTEGER,
      expect.anything()
    );
  });

  it('refuses page 0', async () => {
    const answer = await getRaw('/aggregated-activity?page=0');

    expect(answer.status).toBe(400);
    expect(fetchAggregatedActivity).not.toHaveBeenCalled();
  });

  it('checks a JSON page against the contract and leaves CSV unchecked', async () => {
    // Sends `count: 'many'` on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const responseMismatches = () =>
      warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith('openapi_contract_mismatch '))
        .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
        .filter(
          (fields) =>
            fields.operationId === 'getAggregatedActivity' &&
            fields.direction === 'response'
        );
    jest
      .mocked(fetchAggregatedActivity)
      .mockResolvedValue({ count: 0, page: 1, next: null, data: [] } as any);
    await getRaw('/aggregated-activity');
    expect(responseMismatches()).toEqual([]);

    jest.mocked(fetchAggregatedActivity).mockResolvedValue({
      count: 'many',
      page: 1,
      next: null,
      data: []
    } as any);
    await getRaw('/aggregated-activity?download_page=true');
    expect(responseMismatches()).toEqual([]);

    const answer = await getRaw('/aggregated-activity');

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ count: 'many' });
    expect(responseMismatches()).toEqual([
      expect.objectContaining({ status: 200, instancePath: '/count' })
    ]);
    expect(responseContract.seen()).toEqual([
      {
        operationId: 'getAggregatedActivity',
        path: '/count',
        keyword: 'type',
        status: 200
      }
    ]);
  });
});
