import express, { RequestHandler } from 'express';
import { once } from 'node:events';
import { Server } from 'node:http';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import * as distributions from '@/api/distributions/api.distributions.db';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { MEMES_CONTRACT } from '@/constants';

jest.mock('passport', () => ({
  authenticate:
    (strategy: string | string[]): RequestHandler =>
    (req, res, next) => {
      const wallet = req.get('x-test-wallet');
      if (!wallet && strategy === 'jwt') {
        res.sendStatus(401);
        return;
      }
      if (wallet) req.user = { wallet };
      next();
    }
}));

const ADMIN = '0x00000000000000000000000000000000000000aa';
const OTHER_CONTRACT = '0x00000000000000000000000000000000000000bb';

describe('Network Museum recipient lookup', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use('/api', generatedOpenApiRoutes);
    app.use(customErrorMiddleware());
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected the test server to listen on a TCP port');
    }
    baseUrl = `http://127.0.0.1:${address.port}/api/drop-forge/launches`;
  });

  afterAll(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  );

  afterEach(() => jest.restoreAllMocks());

  it.each([
    { contract: MEMES_CONTRACT, wallet: undefined, status: 401 },
    { contract: OTHER_CONTRACT, wallet: ADMIN, status: 403 },
    { contract: MEMES_CONTRACT, wallet: ADMIN, status: 400 }
  ])(
    'returns $status for a claim with no allocation',
    async ({ contract, wallet, status }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        DROP_FORGE_STAGE: 'prod',
        CLAIMS_ADMIN_WALLETS: ADMIN
      });
      const lookup = jest
        .spyOn(distributions, 'fetchDistributionPhaseAirdrops')
        .mockResolvedValue([]);
      const response = await fetch(
        `${baseUrl}/${contract}/595/network-museum-airdrop`,
        { headers: wallet ? { 'x-test-wallet': wallet } : {} }
      );
      expect(response.status).toBe(status);
      expect(lookup).toHaveBeenCalledTimes(status === 400 ? 1 : 0);
    }
  );
});
