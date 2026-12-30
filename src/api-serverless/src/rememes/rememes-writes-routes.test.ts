import { Server } from 'node:http';

jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

const mockGetContractMetadata = jest.fn();
const mockGetNftMetadataBatch = jest.fn();

jest.mock('@/db-api', () => ({
  ...jest.requireActual('@/db-api'),
  getTdhForAddress: jest.fn(),
  rememeExists: jest.fn(),
  addRememe: jest.fn()
}));

jest.mock('@/alchemy-sdk', () => ({
  ...jest.requireActual('@/alchemy-sdk'),
  Alchemy: jest.fn().mockImplementation(() => ({
    nft: {
      getContractMetadata: mockGetContractMetadata,
      getNftMetadataBatch: mockGetNftMetadataBatch
    }
  })),
  Network: { ETH_MAINNET: 'eth-mainnet' }
}));

jest.mock('@/redis', () => ({
  ...jest.requireActual('@/redis'),
  redisGet: jest.fn().mockResolvedValue(null),
  redisSetJson: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('@/api/seize-settings', () => ({
  ...jest.requireActual('@/api/seize-settings'),
  seizeSettings: () => ({ rememes_submission_tdh_threshold: 100 })
}));

jest.mock('@/api/wallet-signatures/structured-wallet-signatures', () => ({
  ...jest.requireActual('@/api/wallet-signatures/structured-wallet-signatures'),
  hashStructuredWalletSignaturePayload: jest.fn(() => 'hash'),
  isStructuredSignaturesRequired: jest.fn(() => true),
  verifyStructuredWalletSignature: jest.fn()
}));

// Records the order in which the validation middleware and the handler run,
// and whether anything had answered before the middleware.
const mockOrder: string[] = [];

jest.mock('@/api/rememes/rememes_validation', () => {
  const actual = jest.requireActual('@/api/rememes/rememes_validation');
  const traced =
    (name: 'validateRememe' | 'validateRememeAdd') =>
    (req: any, res: any, next: any) => {
      mockOrder.push(`${name} headersSent=${res.headersSent}`);
      return actual[name](req, res, next);
    };
  return {
    ...actual,
    validateRememe: traced('validateRememe'),
    validateRememeAdd: traced('validateRememeAdd')
  };
});

jest.mock('@/api/rememes/rememes-writes.handlers', () => {
  const actual = jest.requireActual('@/api/rememes/rememes-writes.handlers');
  const traced =
    (name: 'handleValidateRememe' | 'handleAddRememe') =>
    (req: any, res: any) => {
      mockOrder.push(name);
      return actual[name](req, res);
    };
  return {
    ...actual,
    handleValidateRememe: traced('handleValidateRememe'),
    handleAddRememe: traced('handleAddRememe')
  };
});

jest.mock('@/mint-log/mint-log-recorder', () => ({
  ...jest.requireActual('@/mint-log/mint-log-recorder'),
  mintLogRecorder: {
    write: jest.fn((_spec: unknown, write: () => Promise<unknown>) => write())
  }
}));

import express, { NextFunction, Request, Response } from 'express';
import { addRememe, getTdhForAddress, rememeExists } from '@/db-api';
import { sendApiError } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { verifyStructuredWalletSignature } from '@/api/wallet-signatures/structured-wallet-signatures';
import { ApiCompliantException } from '@/exceptions';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';

// The app's JSON body parser (app.ts), then the routes.
function createTestApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      sendApiError(err, res);
      return;
    }
    next(err);
  });
  return app;
}

async function post(
  path: string,
  body: unknown
): Promise<{ status: number; headers: Headers; text: string }> {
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
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }
    );
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text()
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ADDRESS = '0x0000000000000000000000000000000000000001';
const CONTRACT = '0x52908400098527886E0F7030069857D2E4169EE7';
const REMEME = { contract: CONTRACT, token_ids: ['1'], references: [1] };

// The handlers set `Content-Type: application/json`; res.send adds the
// charset, as it did on the hand-wired routes.
function expectRawJsonHeaders(headers: Headers) {
  expect(headers.get('content-type')).toBe('application/json; charset=utf-8');
  expect(headers.get('access-control-allow-origin')).toBe('*');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockOrder.length = 0;
  mockGetContractMetadata.mockResolvedValue({
    address: CONTRACT,
    contractDeployer: '0xdeployer'
  });
  mockGetNftMetadataBatch.mockResolvedValue({
    nfts: [{ tokenId: '1', name: 'Rememe' }]
  });
  jest.mocked(rememeExists).mockResolvedValue(false);
  jest.mocked(getTdhForAddress).mockResolvedValue(1000);
  jest.mocked(addRememe).mockResolvedValue(undefined as never);
});

describe('POST /rememes/validate on the generated router', () => {
  it('answers 200 with the validation for a rememe it can look up', async () => {
    const response = await post('/rememes/validate', REMEME);

    expect(response.status).toBe(200);
    expectRawJsonHeaders(response.headers);
    expect(JSON.parse(response.text)).toMatchObject({
      valid: true,
      contract: { address: CONTRACT }
    });
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(mockOrder).toEqual([
      'validateRememe headersSent=false',
      'handleValidateRememe'
    ]);
  });

  it('answers 400 with the validation for a body Joi refuses', async () => {
    const response = await post('/rememes/validate', {});

    expect(response.status).toBe(400);
    expectRawJsonHeaders(response.headers);
    expect(JSON.parse(response.text)).toEqual({
      valid: false,
      error: '"contract" is required'
    });
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
  });
});

describe('POST /rememes/add on the generated router', () => {
  const signed = {
    address: ADDRESS,
    signature: '0xsig',
    signature_message: 'message',
    rememe: REMEME
  };

  it('stores a signed rememe through the mint log and answers 201', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);

    const response = await post('/rememes/add', signed);

    expect(response.status).toBe(201);
    expectRawJsonHeaders(response.headers);
    const body = JSON.parse(response.text);
    expect(body).toMatchObject({
      valid: true,
      address: ADDRESS,
      contract: { address: CONTRACT },
      references: [1]
    });
    expect(mintLogRecorder.write).toHaveBeenCalledTimes(1);
    expect(addRememe).toHaveBeenCalledWith(ADDRESS, body);
    expect(mockOrder).toEqual([
      'validateRememeAdd headersSent=false',
      'handleAddRememe'
    ]);
  });

  it('answers 400 Invalid signature without a lookup or a write', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(null);

    const response = await post('/rememes/add', signed);

    expect(response.status).toBe(400);
    expectRawJsonHeaders(response.headers);
    expect(JSON.parse(response.text)).toEqual({
      valid: false,
      error: 'Invalid signature'
    });
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
    expect(addRememe).not.toHaveBeenCalled();
  });

  it('answers 400 Empty request body to an empty body', async () => {
    const response = await post('/rememes/add', {});

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toEqual({
      valid: false,
      error: 'Empty request body'
    });
    expect(verifyStructuredWalletSignature).not.toHaveBeenCalled();
    expect(addRememe).not.toHaveBeenCalled();
  });
});

describe('rememes writes middleware order', () => {
  type Layer = {
    route?: {
      path: string;
      methods: Record<string, boolean>;
      stack: { name: string }[];
    };
  };

  function handlerNames(path: string): string[] {
    const layer = (
      generatedOpenApiRoutes as unknown as { stack: Layer[] }
    ).stack
      .map((it) => it.route)
      .find((route) => route?.path === path && route.methods.post);
    if (!layer) throw new Error(`No POST ${path} on the generated router`);
    return layer.stack.map((it) => it.name);
  }

  // The hand-wired routes had two layers: the validation middleware and the
  // handler. The generated route adds one in front, the contract-check
  // bookkeeping (openApiOperation), which only calls next(); the traced
  // order in the tests above shows the middleware runs right before the
  // handler, with nothing answered yet.
  it.each(['/rememes/validate', '/rememes/add'])(
    '%s has the middleware, the handler and one layer in front',
    (path) => {
      expect(handlerNames(path)).toHaveLength(3);
    }
  );
});
