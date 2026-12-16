import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import { ratingsService } from '@/rates/ratings.service';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: jest.fn(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next()
}));
jest.mock('@/profiles/abusiveness-check.service', () => ({
  ...jest.requireActual('@/profiles/abusiveness-check.service'),
  abusivenessCheckService: { checkRepPhrase: jest.fn() }
}));
jest.mock('@/rates/ratings.service', () => ({
  ...jest.requireActual('@/rates/ratings.service'),
  ratingsService: { bulkRateProfiles: jest.fn() }
}));

const WALLET = '0x1111111111111111111111111111111111111111';
const CIC = {
  amount_to_add: 5,
  matter: 'CIC',
  target_wallet_addresses: [WALLET]
};
const REP = { ...CIC, matter: 'REP', category: '  Builder  ' };
const checkRepPhrase = jest.mocked(abusivenessCheckService.checkRepPhrase);
const bulkRate = jest.mocked(ratingsService.bulkRateProfiles);

let server: Server;
let baseUrl: string;

async function post(body: unknown) {
  const response = await fetch(`${baseUrl}/ratings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).timer = new Timer(`${req.method} ${req.url}`);
    next();
  });
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(getAuthenticationContext)
    .mockResolvedValue(AuthenticationContext.fromProfileId('rater'));
  checkRepPhrase.mockResolvedValue({ status: 'ALLOWED' } as any);
  bulkRate.mockResolvedValue({ skipped: [] } as any);
});

describe('POST /ratings', () => {
  it('rates with a trimmed REP category and answers 200', async () => {
    await expect(post(REP)).resolves.toEqual({
      status: 200,
      body: { skipped: [] }
    });
    expect(bulkRate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ category: 'Builder' })
    );
  });

  it('rates CIC without a category check', async () => {
    expect((await post(CIC)).status).toBe(200);
    expect(checkRepPhrase).not.toHaveBeenCalled();
  });

  it('answers a refused REP category with 400', async () => {
    checkRepPhrase.mockResolvedValue({
      status: 'DISALLOWED',
      explanation: 'Not that one'
    } as any);
    await expect(post(REP)).resolves.toEqual({
      status: 400,
      body: { error: 'Not that one' }
    });
    expect(bulkRate).not.toHaveBeenCalled();
  });

  it.each([
    ['a blank REP category', { ...REP, category: '   ' }],
    ['an amount of zero', { ...CIC, amount_to_add: 0 }],
    [
      'a target that is not a wallet',
      { ...CIC, target_wallet_addresses: ['x'] }
    ]
  ])('answers %s with 400', async (_case, body) => {
    expect((await post(body)).status).toBe(400);
    expect(bulkRate).not.toHaveBeenCalled();
  });
});
