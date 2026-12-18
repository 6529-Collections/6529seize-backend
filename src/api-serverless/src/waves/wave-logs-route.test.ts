jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));
jest.mock('@/redis', () => ({
  redisGet: jest.fn(async () => null),
  redisSetJson: jest.fn(async () => undefined)
}));
jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: jest.fn(async () => ({ stub: true }))
}));

import { Server } from 'node:http';
import express from 'express';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { dropsService } from '@/api/drops/drops.api.service';
import { WaveLogsUnavailableException } from '@/api/drops/wave-logs-timeout';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import wavesRoutes from '@/api/waves/waves.routes';
import { DROP_LOG_TYPES } from '@/entities/IProfileActivityLog';

// Mounted as in production: the hand-wired waves router first.
function createTestApp() {
  const app = express();
  app.use('/api/waves', wavesRoutes);
  app.use('/api', generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

async function get(path: string): Promise<{
  status: number;
  headers: Headers;
  text: string;
  body: any;
}> {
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
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      body: JSON.parse(text)
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('GET /api/waves/:id/logs on the generated router', () => {
  afterEach(() => jest.restoreAllMocks());

  it('sends the timeout 503 with Retry-After, as the hand-wired route did', async () => {
    jest
      .spyOn(dropsService, 'findWaveLogs')
      .mockRejectedValue(new WaveLogsUnavailableException());

    const response = await get('/api/waves/w1/logs');

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(response.text).toBe(
      '{"retry_after_seconds":60,"error":"Wave activity is taking too long to load. Try again in a minute.","code":"WAVE_LOGS_TIMEOUT"}'
    );
  });

  it('reads all log types with the default page when the query is empty', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveLogs')
      .mockResolvedValue([{ id: 'log-1' }] as never);

    const response = await get('/api/waves/w1/logs');

    expect(response.status).toBe(200);
    expect(response.body).toEqual([{ id: 'log-1' }]);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(find).toHaveBeenCalledWith(
      {
        drop_id: null,
        offset: 0,
        limit: 20,
        sort_direction: 'DESC',
        log_types: [...DROP_LOG_TYPES],
        wave_id: 'w1'
      },
      expect.objectContaining({ authenticationContext: { stub: true } })
    );
  });

  it('passes a drop-scoped page on', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveLogs')
      .mockResolvedValue([] as never);

    const response = await get(
      `/api/waves/w1/logs?drop_id=d1&log_types=${DROP_LOG_TYPES[0]}&offset=10&limit=5&sort_direction=ASC`
    );

    expect(response.status).toBe(200);
    expect(find.mock.calls[0][0]).toEqual({
      drop_id: 'd1',
      offset: 10,
      limit: 5,
      sort_direction: 'ASC',
      log_types: [DROP_LOG_TYPES[0]],
      wave_id: 'w1'
    });
  });

  it.each([
    ['an unknown log type', 'log_types=nope', /^Unknown log type: nope\./],
    ['a negative offset', 'offset=-1', /offset/],
    ['a limit over 100', 'limit=500', /limit/],
    ['a lower case direction', 'sort_direction=asc', /sort_direction/]
  ])('answers 400 for %s without reading', async (_name, query, message) => {
    const find = jest.spyOn(dropsService, 'findWaveLogs');

    const response = await get(`/api/waves/w1/logs?${query}`);

    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(message);
    expect(find).not.toHaveBeenCalled();
  });
});
