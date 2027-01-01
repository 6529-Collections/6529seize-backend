import express from 'express';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Router } from 'express';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { wavesScopeService } from '@/waves-scope/waves-scope.service';
import { WAVES_FROZEN_CODE } from '@/waves-freeze/waves-freeze';

// Under ts-jest, `import * as passport` drops the instance's methods.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

const WAVE = `0x${'a1'.repeat(32)}`;
const WAVE_ID = '842962c6-1996-4e1e-816b-033c6b562205';
const FLAG = 'FEATURE_WAVES_FROZEN';

/**
 * The API's own routes (registerApiRoutes), so the order they are mounted
 * in is the one under test: a chain wave_id in POST /drops must reach the
 * waves freeze as the wave's 6529.io id, or the freeze would never see a
 * moved wave named by its chain id.
 */
describe('chainIdInputs before the waves freeze', () => {
  let server: http.Server;
  let port: number;
  let saved: string | undefined;

  beforeAll(async () => {
    const { asyncRouter } = require('@/api/async.router');
    const { registerApiRoutes } = require('@/api/api-routes');
    const { customErrorMiddleware } = require('@/api/api-error-middleware');
    const app = express();
    app.use(express.json());
    const apiRouter: Router = asyncRouter();
    registerApiRoutes(apiRouter);
    app.use('/api', apiRouter);
    app.use(customErrorMiddleware());
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    saved = process.env[FLAG];
    process.env[FLAG] = 'true';
    jest
      .spyOn(chainIdResolver, 'toSiteIds')
      .mockImplementation(
        async (kind, ids) =>
          new Map(
            kind === 'wave'
              ? ids.filter((id) => id === WAVE).map((id) => [id, WAVE_ID])
              : []
          )
      );
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
    jest.restoreAllMocks();
  });

  function post(path: string, body: unknown) {
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
          }
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: data ? JSON.parse(data) : null
            })
          );
        }
      );
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  }

  it('hands the freeze the UUID of a chain wave_id in POST /drops', async () => {
    const waveStays = jest
      .spyOn(wavesScopeService, 'waveStays')
      .mockResolvedValue(false);
    const response = await post('/api/drops', {
      drop_type: 'CHAT',
      wave_id: WAVE,
      poll: { options: ['yes', 'no'] }
    });
    expect(waveStays).toHaveBeenCalledWith(WAVE_ID, expect.anything());
    expect(response.status).toBe(423);
    expect(response.body.code).toBe(WAVES_FROZEN_CODE);
  });

  it('hands the freeze the UUID of a chain wave id in the path', async () => {
    const waveStays = jest
      .spyOn(wavesScopeService, 'waveStays')
      .mockResolvedValue(false);
    const response = await post(`/api/waves/${WAVE}/rep/rating`, {
      amount: 1
    });
    expect(waveStays).toHaveBeenCalledWith(WAVE_ID, expect.anything());
    expect(response.status).toBe(423);
  });
});
