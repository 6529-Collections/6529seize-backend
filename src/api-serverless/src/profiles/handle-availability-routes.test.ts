import express, { NextFunction, Request, Response } from 'express';
import { AddressInfo } from 'node:net';

jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  // Signed in with the wallet the request names, else anonymous.
  maybeAuthenticatedUser:
    () => (req: Request, _res: Response, next: NextFunction) => {
      const wallet = req.headers['x-test-wallet'];
      if (typeof wallet === 'string') {
        (req as { user?: unknown }).user = { wallet };
      }
      next();
    },
  // Other routes of the router mount it; availability doesn't use it.
  needsAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next()
}));

import { chainIdentityReads } from '@/identity-chain-mirror/chain-identity-reads';
import profilesRouter from '@/api/profiles/profiles.routes';

const WALLET = '0x00000000000000000000000000000000000000E5';

/** Handle availability with identity reads from the 6529 chain. */
describe('handle availability with the flag on', () => {
  const availability = jest.spyOn(chainIdentityReads, 'handleAvailability');
  const before = process.env.FEATURE_IDENTITY_READS_FROM_CHAIN;

  beforeEach(() => {
    process.env.FEATURE_IDENTITY_READS_FROM_CHAIN = 'true';
    availability.mockReset().mockResolvedValue({
      available: false,
      message: 'the chain answer'
    });
  });

  afterAll(() => {
    if (before === undefined) {
      delete process.env.FEATURE_IDENTITY_READS_FROM_CHAIN;
    } else {
      process.env.FEATURE_IDENTITY_READS_FROM_CHAIN = before;
    }
    jest.restoreAllMocks();
  });

  async function ask(handle: string, wallet?: string) {
    const app = express();
    app.use('/profiles', profilesRouter);
    const server = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
      }
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(
        `http://127.0.0.1:${port}/profiles/${handle}/availability`,
        { headers: wallet ? { 'x-test-wallet': wallet } : {} }
      );
      return { status: response.status, body: await response.json() };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("asks the chain for the signed-in wallet's identity", async () => {
    expect(await ask('NewName', WALLET)).toEqual({
      status: 200,
      body: { available: false, message: 'the chain answer' }
    });
    expect(availability).toHaveBeenCalledWith('newname', WALLET.toLowerCase());
  });

  it('asks the chain for anyone when no one is signed in', async () => {
    expect((await ask('newname')).status).toBe(200);
    expect(availability).toHaveBeenCalledWith('newname', null);
  });

  it('checks only well-formed testnet names and leaves activation to the gateway', async () => {
    expect((await ask('T-riverboat', WALLET)).body).toEqual({
      available: false,
      message: 'the chain answer'
    });
    expect(availability).toHaveBeenCalledWith(
      't-riverboat',
      WALLET.toLowerCase()
    );
    await ask('t-short', WALLET);
    await ask('t-abcdefghijklm0', WALLET);
    expect(availability).toHaveBeenCalledTimes(1);
  });

  it('rejects testnet handles when chain reads are off', async () => {
    process.env.FEATURE_IDENTITY_READS_FROM_CHAIN = 'false';
    expect((await ask('t-riverboat', WALLET)).body).toMatchObject({
      available: false
    });
    expect(availability).not.toHaveBeenCalled();
  });

  it('answers an invalid handle without asking the chain', async () => {
    expect(await ask('ab', WALLET)).toEqual({
      status: 200,
      body: {
        available: false,
        message: 'Invalid username. Use 3-15 letters, numbers, or underscores.'
      }
    });
    expect(availability).not.toHaveBeenCalled();
  });
});
