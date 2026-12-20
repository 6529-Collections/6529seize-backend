const mockFetchConsolidatedMetrics = jest.fn();

// The validator files are build output that the CI test job does not
// generate; build this operation's validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .specValidatorSet(['getConsolidatedTdhMetrics'])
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

jest.mock('@/api/tdh/api.tdh.db', () => {
  const actual = jest.requireActual('@/api/tdh/api.tdh.db');
  return {
    ...actual,
    fetchConsolidatedMetrics: mockFetchConsolidatedMetrics
  };
});

import express, { NextFunction, Request, Response } from 'express';
import fc from 'fast-check';
import { Server } from 'http';
import { BadRequestException, ApiCompliantException } from '@/exceptions';
import { resolveMetricsSort } from '@/api/tdh/api.tdh.metrics-sort';
import {
  MetricsCollector,
  MetricsConsolidatedTdhView,
  MetricsContent
} from '@/api/tdh/api.tdh.db';
import {
  MAX_TDH_CSV_ROWS,
  MAX_TDH_JSON_PAGE_SIZE,
  MAX_TDH_SEARCH_TERMS
} from '@/api/tdh/api.tdh.limits';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import {
  resolveMetricsCollector,
  resolveMetricsContent,
  resolveMetricsTdhView
} from '@/api/tdh/consolidated-metrics.handlers';
import { Logger } from '@/logging';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

function createTestApp() {
  const app = express();
  app.use('/api', generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send({ error: err.message });
      return;
    }

    res.status(500).send({ error: 'Something went wrong...' });
  });
  return app;
}

async function withServer<T>(
  callback: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = createTestApp();
  const server = await new Promise<Server>((resolve) => {
    const listeningServer = app.listen(0, () => resolve(listeningServer));
  });

  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }

    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }
}

async function getRoute(path: string) {
  return withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}${path}`);
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      contentDisposition: response.headers.get('content-disposition'),
      body: await response.text()
    };
  });
}

// The read is a raw generated route now: the handler picks JSON or CSV.
describe('consolidated metrics on the generated router', () => {
  describe('resolveMetricsSort', () => {
    it('defaults to level when sort is omitted', () => {
      expect(resolveMetricsSort(undefined)).toBe('level');
    });

    it('supports tdh as the canonical TDH sort', () => {
      expect(resolveMetricsSort('tdh')).toBe('tdh');
    });

    it('keeps boosted_tdh as a backward-compatible sort key', () => {
      expect(resolveMetricsSort('boosted_tdh')).toBe('boosted_tdh');
    });

    it('normalizes supported sort casing', () => {
      expect(resolveMetricsSort('DAY_CHANGE')).toBe('day_change');
    });

    it('fails when sort is unsupported', () => {
      expect(() => resolveMetricsSort('unboosted_tdh')).toThrow(
        BadRequestException
      );
    });

    it('fails when sort is not a string', () => {
      expect(() => resolveMetricsSort(['tdh', 'level'])).toThrow(
        BadRequestException
      );
    });
  });

  describe('resolveMetricsTdhView', () => {
    it('defaults to boosted when tdh_view is omitted', () => {
      expect(resolveMetricsTdhView(undefined)).toBe(
        MetricsConsolidatedTdhView.BOOSTED
      );
    });

    it('supports unboosted tdh_view', () => {
      expect(resolveMetricsTdhView('unboosted')).toBe(
        MetricsConsolidatedTdhView.UNBOOSTED
      );
    });

    it('normalizes supported tdh_view casing', () => {
      expect(resolveMetricsTdhView('BOOSTED')).toBe(
        MetricsConsolidatedTdhView.BOOSTED
      );
    });

    it('fails when tdh_view is unsupported', () => {
      expect(() => resolveMetricsTdhView('raw')).toThrow(BadRequestException);
    });

    it('fails when tdh_view is not a string', () => {
      expect(() => resolveMetricsTdhView(['boosted', 'unboosted'])).toThrow(
        BadRequestException
      );
    });
  });

  describe.each([
    {
      name: 'content',
      resolve: resolveMetricsContent,
      values: Object.values(MetricsContent) as string[]
    },
    {
      name: 'collector',
      resolve: resolveMetricsCollector,
      values: Object.values(MetricsCollector) as string[]
    }
  ])('resolve metrics $name', ({ name, resolve, values }) => {
    it('keeps no filter when the value is omitted', () => {
      expect(resolve(undefined)).toBeUndefined();
    });

    it('resolves every value in any letter case', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...values),
          fc.array(fc.boolean(), { minLength: 20, maxLength: 20 }),
          (value, upper) => {
            const cased = value
              .split('')
              .map((char, index) =>
                upper[index % upper.length]
                  ? char.toUpperCase()
                  : char.toLowerCase()
              )
              .join('');
            expect(resolve(cased)).toBe(value);
          }
        )
      );
    });

    it('fails for an unknown value', () => {
      expect(() => resolve('Rememes')).toThrow(
        new BadRequestException(`Unsupported ${name}: Rememes`)
      );
    });
  });

  describe('GET /api/tdh/consolidated_metrics', () => {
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
    afterEach(() => jest.restoreAllMocks());

    beforeEach(() => {
      mockFetchConsolidatedMetrics.mockReset();
      mockFetchConsolidatedMetrics.mockResolvedValue({
        count: 1,
        page: 1,
        next: null,
        data: [
          {
            consolidation_key: 'abc',
            tdh: 10,
            tdh_view: 'boosted',
            boosted_tdh: 10,
            unboosted_tdh: 8,
            day_change: 1
          }
        ]
      });
    });

    it('returns 400 when sort is unsupported', async () => {
      const response = await getRoute(
        '/api/tdh/consolidated_metrics?sort=unboosted_tdh'
      );

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({
        error: 'Unsupported sort field: unboosted_tdh'
      });
      expect(mockFetchConsolidatedMetrics).not.toHaveBeenCalled();
    });

    it('returns 400 when tdh_view is unsupported', async () => {
      const response = await getRoute(
        '/api/tdh/consolidated_metrics?tdh_view=raw'
      );

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({
        error: 'Unsupported tdh_view: raw'
      });
      expect(mockFetchConsolidatedMetrics).not.toHaveBeenCalled();
    });

    it.each([
      ['content', 'content=Rememes', 'Unsupported content: Rememes'],
      ['collector', 'collector=Whales', 'Unsupported collector: Whales']
    ])('returns 400 when %s is unknown', async (_name, query, error) => {
      const response = await getRoute(`/api/tdh/consolidated_metrics?${query}`);

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ error });
      expect(mockFetchConsolidatedMetrics).not.toHaveBeenCalled();
    });

    it('passes known content and collector values in any letter case', async () => {
      const response = await getRoute(
        '/api/tdh/consolidated_metrics?content=memes&collector=meme%20szn%20set'
      );

      expect(response.status).toBe(200);
      expect(mockFetchConsolidatedMetrics).toHaveBeenCalledWith(
        'level',
        'DESC',
        1,
        50,
        expect.objectContaining({
          content: MetricsContent.MEMES,
          collector: MetricsCollector.MEMES_SETS
        })
      );
    });

    it('reads sort, sort_direction, tdh_view, content and collector in any letter case as their canonical forms, with no request drift', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const requestMismatches = () =>
        warn.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith('openapi_contract_mismatch '))
          .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
          .filter((fields) => fields.direction === 'request');
      const flip = (value: string, mask: boolean[]) =>
        value
          .split('')
          .map((ch, i) =>
            mask[i % mask.length] ? ch.toUpperCase() : ch.toLowerCase()
          )
          .join('');
      const canonical = {
        sort: 'balance',
        sort_direction: 'ASC',
        tdh_view: 'unboosted',
        content: 'NextGen',
        collector: 'Genesis Set'
      };
      const query = (values: Record<string, string>) =>
        new URLSearchParams(values).toString();
      await getRoute(`/api/tdh/consolidated_metrics?${query(canonical)}`);
      const expected = mockFetchConsolidatedMetrics.mock.calls[0];

      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
          async (mask) => {
            mockFetchConsolidatedMetrics.mockClear();
            const flipped = Object.fromEntries(
              Object.entries(canonical).map(([k, v]) => [k, flip(v, mask)])
            );
            const response = await getRoute(
              `/api/tdh/consolidated_metrics?${query(flipped)}`
            );
            expect(response.status).toBe(200);
            expect(mockFetchConsolidatedMetrics.mock.calls[0]).toEqual(
              expected
            );
          }
        ),
        { numRuns: 10 }
      );
      expect(requestMismatches()).toEqual([]);

      const refused = await getRoute(
        '/api/tdh/consolidated_metrics?sort_direction=sideways'
      );
      expect(refused.status).toBe(400);
      expect(requestMismatches()).toEqual([
        expect.objectContaining({
          outcome: 'request_invalid_rejected',
          instancePath: '/sort_direction'
        })
      ]);
    });

    it('returns 400 when sort is repeated', async () => {
      const response = await getRoute(
        '/api/tdh/consolidated_metrics?sort=tdh&sort=level'
      );

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({
        error: '"sort" must be a string'
      });
      expect(mockFetchConsolidatedMetrics).not.toHaveBeenCalled();
    });

    it('returns 400 when tdh_view is repeated', async () => {
      const response = await getRoute(
        '/api/tdh/consolidated_metrics?tdh_view=boosted&tdh_view=unboosted'
      );

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({
        error: '"tdh_view" must be a string'
      });
      expect(mockFetchConsolidatedMetrics).not.toHaveBeenCalled();
    });

    it('returns paginated JSON for the default response path', async () => {
      mockFetchConsolidatedMetrics.mockResolvedValueOnce({
        count: 1,
        page: 1,
        next: null,
        data: [
          {
            consolidation_key: 'abc',
            tdh: 8,
            tdh_view: 'unboosted',
            boosted_tdh: 10,
            unboosted_tdh: 8,
            day_change: 1
          }
        ]
      });

      const response = await getRoute(
        '/api/tdh/consolidated_metrics?sort=tdh&tdh_view=unboosted'
      );

      expect(response.status).toBe(200);
      expect(response.contentType).toContain('application/json');
      expect(JSON.parse(response.body)).toMatchObject({
        count: 1,
        page: 1,
        next: null,
        data: [
          {
            consolidation_key: 'abc',
            tdh: 8,
            tdh_view: 'unboosted',
            boosted_tdh: 10,
            unboosted_tdh: 8,
            day_change: 1
          }
        ]
      });
      expect(mockFetchConsolidatedMetrics).toHaveBeenCalledWith(
        'tdh',
        'DESC',
        1,
        50,
        {
          search: undefined,
          content: undefined,
          collector: undefined,
          season: undefined,
          tdhView: MetricsConsolidatedTdhView.UNBOOSTED
        }
      );
    });

    it('returns CSV and requests all rows for download_all', async () => {
      const response = await getRoute(
        '/api/tdh/consolidated_metrics?download_all=true'
      );

      expect(response.status).toBe(200);
      expect(response.contentType).toContain('text/csv');
      expect(response.contentDisposition).toContain(
        'attachment; filename="consolidated_metrics.csv"'
      );
      expect(response.body).toContain('consolidation_key');
      expect(response.body).toContain('abc');
      expect(mockFetchConsolidatedMetrics).toHaveBeenCalledWith(
        'level',
        'DESC',
        1,
        MAX_TDH_CSV_ROWS,
        {
          search: undefined,
          content: undefined,
          collector: undefined,
          season: undefined,
          tdhView: MetricsConsolidatedTdhView.BOOSTED
        }
      );
    });

    it('clamps the JSON page size', async () => {
      mockFetchConsolidatedMetrics.mockResolvedValueOnce({
        count: 0,
        page: 1,
        next: null,
        data: []
      });

      const response = await getRoute(
        '/api/tdh/consolidated_metrics?page_size=1000000'
      );

      expect(response.status).toBe(200);
      expect(mockFetchConsolidatedMetrics).toHaveBeenCalledWith(
        'level',
        'DESC',
        1,
        MAX_TDH_JSON_PAGE_SIZE,
        expect.anything()
      );
    });

    it('keeps the page size the web app uses', async () => {
      mockFetchConsolidatedMetrics.mockResolvedValueOnce({
        count: 0,
        page: 1,
        next: null,
        data: []
      });

      await getRoute('/api/tdh/consolidated_metrics?page_size=50&page=3');

      expect(mockFetchConsolidatedMetrics).toHaveBeenCalledWith(
        'level',
        'DESC',
        3,
        50,
        expect.anything()
      );
    });

    it('accepts up to the maximum number of search terms', async () => {
      mockFetchConsolidatedMetrics.mockResolvedValueOnce({
        count: 0,
        page: 1,
        next: null,
        data: []
      });
      const terms = Array.from({ length: MAX_TDH_SEARCH_TERMS }, (_, i) =>
        String(i)
      ).join(',');

      const response = await getRoute(
        `/api/tdh/consolidated_metrics?search=${terms}`
      );

      expect(response.status).toBe(200);
    });

    it('returns 400 for too many search terms', async () => {
      const terms = Array.from({ length: MAX_TDH_SEARCH_TERMS + 1 }, (_, i) =>
        String(i)
      ).join(',');

      const response = await getRoute(
        `/api/tdh/consolidated_metrics?search=${terms}`
      );

      expect(response.status).toBe(400);
      expect(mockFetchConsolidatedMetrics).not.toHaveBeenCalled();
    });

    it('checks a JSON page against the contract and leaves CSV unchecked', async () => {
      // Sends a wrong `count` type on purpose to see the mismatch reported.
      responseContract.allowResponseMismatches();
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const responseMismatches = () =>
        warn.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith('openapi_contract_mismatch '))
          .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
          .filter(
            (fields) =>
              fields.operationId === 'getConsolidatedTdhMetrics' &&
              fields.direction === 'response'
          );

      await getRoute('/api/tdh/consolidated_metrics');
      await getRoute('/api/tdh/consolidated_metrics?download_page=true');
      expect(responseMismatches()).toEqual([]);

      mockFetchConsolidatedMetrics.mockResolvedValue({
        count: 'one',
        page: 1,
        next: null,
        data: []
      });
      await getRoute('/api/tdh/consolidated_metrics?download_page=true');
      expect(responseMismatches()).toEqual([]);

      const response = await getRoute('/api/tdh/consolidated_metrics');

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ count: 'one' });
      expect(responseMismatches()).toEqual([
        expect.objectContaining({ status: 200, instancePath: '/count' })
      ]);
    });
  });
});
