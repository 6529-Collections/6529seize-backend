import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException, NotFoundException } from '@/exceptions';
import { Timer } from '@/time';
import { dropsService } from '@/api/drops/drops.api.service';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { contentModerationService } from '@/content-moderation/content-moderation.service';

const mockAuthenticationContext = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  // Read when called: the services imported above load this mock first.
  getAuthenticationContext: (...args: unknown[]) =>
    mockAuthenticationContext(...args),
  needsAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next()
}));

// Hide, unhide and report are generated routes since wave 4.
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';

/** A drop made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_DROP = `0x${'cd'.repeat(32)}`;
const SITE_DROP = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';
const REFUSED = {
  error: "Hiding or reporting posts made on the 6529 Network isn't open yet.",
  code: 'CHAIN_DROP_MODERATION_NOT_OPEN'
};

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use(
    (
      error: ApiCompliantException,
      _req: Request,
      res: Response,
      _next: NextFunction
    ) => {
      res
        .status(error.getStatusCode?.() ?? 500)
        .send({ error: error.message, code: error.code });
    }
  );
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing test address');
    await run(`http://127.0.0.1:${address.port}/content-moderation/drops`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

const send = (url: string, method: string, body?: object) =>
  fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

const REPORT = { reason: 'SPAM' };

describe('moderation routes for a drop made on the 6529 Network', () => {
  let findDrop: jest.SpyInstance;
  let hideDrop: jest.SpyInstance;
  let unhideDrop: jest.SpyInstance;
  let submitReport: jest.SpyInstance;

  beforeEach(() => {
    jest
      .spyOn(Timer, 'getFromRequest')
      .mockReturnValue(new Timer('chain-drop-moderation-route-test'));
    mockAuthenticationContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('moderator')
    );
    findDrop = jest
      .spyOn(dropsService, 'findDropByIdOrThrow')
      .mockResolvedValue({} as any);
    hideDrop = jest
      .spyOn(contentModerationDb, 'hideDrop')
      .mockResolvedValue(undefined as any);
    unhideDrop = jest
      .spyOn(contentModerationDb, 'unhideDrop')
      .mockResolvedValue(undefined as any);
    submitReport = jest
      .spyOn(contentModerationService, 'submitReport')
      .mockResolvedValue({} as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers 409 to hiding it, after the lookup and before any write', async () => {
    await withServer(async (base) => {
      const response = await send(`${base}/${CHAIN_DROP}/hide`, 'PUT');
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(REFUSED);
    });
    expect(findDrop).toHaveBeenCalledWith(
      { dropId: CHAIN_DROP },
      expect.anything()
    );
    expect(hideDrop).not.toHaveBeenCalled();
  });

  it('answers 409 to unhiding it, before the audit write', async () => {
    await withServer(async (base) => {
      const response = await send(`${base}/${CHAIN_DROP}/hide`, 'DELETE');
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(REFUSED);
    });
    expect(unhideDrop).not.toHaveBeenCalled();
  });

  it('answers 409 to reporting it, after the lookup and before any write', async () => {
    await withServer(async (base) => {
      const response = await send(
        `${base}/${CHAIN_DROP}/reports`,
        'POST',
        REPORT
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(REFUSED);
    });
    expect(findDrop).toHaveBeenCalledWith(
      { dropId: CHAIN_DROP },
      expect.anything()
    );
    expect(submitReport).not.toHaveBeenCalled();
  });

  it.each([
    ['hiding', 'hide', 'PUT', undefined],
    ['reporting', 'reports', 'POST', REPORT]
  ])(
    'answers 404 to %s a drop that is not there, as before',
    async (_name, path, method, body) => {
      findDrop.mockRejectedValue(new NotFoundException('Drop not found'));
      await withServer(async (base) => {
        const response = await send(
          `${base}/${CHAIN_DROP}/${path}`,
          method,
          body
        );
        expect(response.status).toBe(404);
      });
      expect(hideDrop).not.toHaveBeenCalled();
      expect(submitReport).not.toHaveBeenCalled();
    }
  );

  it('hides and unhides a 6529.io drop as before', async () => {
    await withServer(async (base) => {
      const hidden = await send(`${base}/${SITE_DROP}/hide`, 'PUT');
      expect(hidden.status).toBe(200);
      await expect(hidden.json()).resolves.toEqual({ hidden: true });
      const shown = await send(`${base}/${SITE_DROP}/hide`, 'DELETE');
      expect(shown.status).toBe(200);
      await expect(shown.json()).resolves.toEqual({ hidden: false });
    });
    expect(hideDrop).toHaveBeenCalledWith(
      'moderator',
      SITE_DROP,
      expect.anything()
    );
    expect(unhideDrop).toHaveBeenCalledWith(
      'moderator',
      SITE_DROP,
      expect.anything()
    );
  });
});
