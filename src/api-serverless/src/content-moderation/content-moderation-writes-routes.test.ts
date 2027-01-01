import express, { NextFunction, Request, Response } from 'express';
import { AuthenticationContext } from '@/auth-context';
import { NotFoundException } from '@/exceptions';
import { Timer } from '@/time';
import { askTestApp, HttpTestRequest } from '@/tests/http-test-server';

const mockAuthenticationContext = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: (...args: unknown[]) =>
    mockAuthenticationContext(...args),
  // As passport's jwt strategy: 401 with no token, before any handler.
  needsAuthenticatedUser:
    () => (req: Request, res: Response, next: NextFunction) => {
      if (req.headers.authorization) {
        next();
        return;
      }
      res.status(401).send('Unauthorized');
    },
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next()
}));
jest.mock('@/api/content-moderation/moderation-broadcast', () => ({
  broadcastDropModerationChange: jest.fn()
}));
jest.mock('@/content-moderation/moderation-developer-access', () => ({
  ...jest.requireActual('@/content-moderation/moderation-developer-access'),
  assertModerationDeveloper: jest.fn()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import { broadcastDropModerationChange } from '@/api/content-moderation/moderation-broadcast';
import { dropsService } from '@/api/drops/drops.api.service';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { contentModerationService } from '@/content-moderation/content-moderation.service';
import { assertModerationDeveloper } from '@/content-moderation/moderation-developer-access';
import contentModerationRoutes from './content-moderation.routes';

const NO_STORE = 'private, no-store';
const TOKEN = { authorization: 'Bearer test' };
const DROP = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';
const PROFILE = 'blocked-profile';

/** As the API mounts them: the hand-wired router first, generated last. */
function apiApp({ handWired }: { handWired: boolean }) {
  const app = express();
  app.use(express.json());
  if (handWired) app.use('/content-moderation', contentModerationRoutes);
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

const MOVED: HttpTestRequest[] = [
  { method: 'PUT', path: `/content-moderation/profiles/${PROFILE}/block` },
  { method: 'DELETE', path: `/content-moderation/profiles/${PROFILE}/block` },
  { method: 'PUT', path: `/content-moderation/drops/${DROP}/hide` },
  { method: 'DELETE', path: `/content-moderation/drops/${DROP}/hide` },
  {
    method: 'POST',
    path: `/content-moderation/drops/${DROP}/reports`,
    body: { reason: 'SPAM' }
  },
  { method: 'DELETE', path: `/content-moderation/drops/${DROP}/reports/mine` }
];

/** Generated before wave 4, with the header only from the router until now. */
const HEADER_ONLY: HttpTestRequest[] = [
  { method: 'GET', path: '/content-moderation/checks' },
  { method: 'GET', path: '/content-moderation/checks/access' },
  { method: 'GET', path: '/content-moderation/checks/cases' },
  { method: 'GET', path: '/content-moderation/checks/counts' },
  { method: 'GET', path: '/content-moderation/checks/c1' },
  {
    method: 'POST',
    path: '/content-moderation/checks/c1/actions',
    body: {}
  },
  { method: 'GET', path: '/content-moderation/checks/report/r1' },
  { method: 'GET', path: '/content-moderation/checks/profile/p1' },
  { method: 'GET', path: '/content-moderation/block-activity' }
];

describe('content moderation writes on the generated router', () => {
  let blockProfile: jest.SpyInstance;
  let unblockProfile: jest.SpyInstance;
  let hideDrop: jest.SpyInstance;
  let unhideDrop: jest.SpyInstance;
  let findDrop: jest.SpyInstance;
  let submitReport: jest.SpyInstance;
  let withdrawReport: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .spyOn(Timer, 'getFromRequest')
      .mockReturnValue(new Timer('content-moderation-writes-test'));
    mockAuthenticationContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('viewer')
    );
    blockProfile = jest
      .spyOn(contentModerationDb, 'blockProfile')
      .mockResolvedValue(undefined);
    unblockProfile = jest
      .spyOn(contentModerationDb, 'unblockProfile')
      .mockResolvedValue(undefined);
    hideDrop = jest
      .spyOn(contentModerationDb, 'hideDrop')
      .mockResolvedValue(undefined);
    unhideDrop = jest
      .spyOn(contentModerationDb, 'unhideDrop')
      .mockResolvedValue(undefined);
    findDrop = jest
      .spyOn(dropsService, 'findDropByIdOrThrow')
      .mockResolvedValue({} as any);
    submitReport = jest
      .spyOn(contentModerationService, 'submitReport')
      .mockResolvedValue({
        id: 'report-1',
        status: 'OPEN',
        drop_status: 'HIDDEN'
      } as any);
    withdrawReport = jest
      .spyOn(contentModerationService, 'withdrawReport')
      .mockResolvedValue({
        drop_id: DROP,
        status: 'WITHDRAWN',
        drop_status: 'VISIBLE'
      } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers each write as the hand-wired route did', async () => {
    const answers = await askTestApp(
      apiApp({ handWired: true }),
      MOVED.map((req) => ({ ...req, headers: TOKEN }))
    );
    expect(answers.map((a) => [a.status, JSON.parse(a.text)])).toEqual([
      [200, { blocked: true }],
      [200, { blocked: false }],
      [200, { hidden: true }],
      [200, { hidden: false }],
      [201, { id: 'report-1', status: 'OPEN', drop_status: 'HIDDEN' }],
      [200, { drop_id: DROP, status: 'WITHDRAWN', drop_status: 'VISIBLE' }]
    ]);
    for (const answer of answers) {
      expect(answer.header('content-type')).toEqual([
        'application/json; charset=utf-8'
      ]);
    }
    expect(blockProfile).toHaveBeenCalledWith(
      'viewer',
      PROFILE,
      expect.anything()
    );
    expect(unblockProfile).toHaveBeenCalledWith(
      'viewer',
      PROFILE,
      expect.anything()
    );
    expect(hideDrop).toHaveBeenCalledWith('viewer', DROP, expect.anything());
    expect(unhideDrop).toHaveBeenCalledWith('viewer', DROP, expect.anything());
    // A report always hides the drop for its reporter.
    expect(submitReport).toHaveBeenCalledWith(
      {
        dropId: DROP,
        reporterProfileId: 'viewer',
        reason: 'SPAM',
        notes: null,
        hideDrop: true,
        blockAuthor: false
      },
      expect.anything()
    );
    expect(withdrawReport).toHaveBeenCalledWith(
      'viewer',
      DROP,
      expect.anything()
    );
    // Once for the report (the drop is no longer visible), once for the
    // withdrawal.
    expect(broadcastDropModerationChange).toHaveBeenCalledTimes(2);
  });

  it('passes block_author through and always hides, whatever hide_drop says', async () => {
    const [answer] = await askTestApp(apiApp({ handWired: true }), [
      {
        ...MOVED[4],
        headers: TOKEN,
        body: {
          reason: 'OTHER',
          notes: ' spam ',
          hide_drop: false,
          block_author: true
        }
      }
    ]);
    expect(answer.status).toBe(201);
    // As the hand-wired route did: hide_drop is read but not used.
    expect(submitReport).toHaveBeenCalledWith(
      {
        dropId: DROP,
        reporterProfileId: 'viewer',
        reason: 'OTHER',
        notes: 'spam',
        hideDrop: true,
        blockAuthor: true
      },
      expect.anything()
    );
  });

  it('does not broadcast a report that leaves the drop visible', async () => {
    submitReport.mockResolvedValue({
      id: 'report-1',
      status: 'OPEN',
      drop_status: 'VISIBLE'
    });
    const [answer] = await askTestApp(apiApp({ handWired: true }), [
      { ...MOVED[4], headers: TOKEN }
    ]);
    expect(answer.status).toBe(201);
    expect(broadcastDropModerationChange).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'sends Cache-Control once on every write answer (hand-wired router mounted: %s)',
    async (handWired) => {
      const answers = await askTestApp(apiApp({ handWired }), [
        // 401: the header comes before auth.
        ...MOVED,
        // 2xx
        ...MOVED.map((req) => ({ ...req, headers: TOKEN }))
      ]);
      findDrop.mockRejectedValueOnce(new NotFoundException('Drop not found'));
      answers.push(
        ...(await askTestApp(apiApp({ handWired }), [
          // 404 from the drop lookup, 400 from the body check
          { ...MOVED[2], headers: TOKEN },
          { ...MOVED[4], headers: TOKEN, body: { reason: 'NOT_A_REASON' } }
        ]))
      );
      expect(answers.map((a) => a.status)).toEqual([
        401, 401, 401, 401, 401, 401, 200, 200, 200, 200, 201, 200, 404, 400
      ]);
      for (const answer of answers) {
        expect(answer.header('cache-control')).toEqual([NO_STORE]);
      }
    }
  );

  it.each([true, false])(
    'sends Cache-Control once on the routes generated before wave 4 (hand-wired router mounted: %s)',
    async (handWired) => {
      jest
        .spyOn(contentModerationService, 'getPublicProfileStatus')
        .mockResolvedValue({ profile_id: PROFILE, status: 'ACTIVE' } as any);
      const answers = await askTestApp(apiApp({ handWired }), [
        ...HEADER_ONLY,
        // The public one needs no token.
        {
          method: 'GET',
          path: `/content-moderation/profiles/${PROFILE}/status`
        }
      ]);
      expect(answers.map((a) => a.status)).toEqual([
        ...HEADER_ONLY.map(() => 401),
        200
      ]);
      for (const answer of answers) {
        expect(answer.header('cache-control')).toEqual([NO_STORE]);
      }
    }
  );

  it('keeps the two retired moderator writes on the hand-wired router', async () => {
    const answers = await askTestApp(apiApp({ handWired: true }), [
      {
        method: 'POST',
        path: `/content-moderation/drops/${DROP}/decision`,
        headers: TOKEN,
        body: {}
      },
      {
        method: 'POST',
        path: `/content-moderation/profiles/${PROFILE}/status`,
        headers: TOKEN,
        body: {}
      }
    ]);
    expect(answers.map((a) => [a.status, JSON.parse(a.text).code])).toEqual([
      [409, 'MODERATION_REVIEW_REQUIRED'],
      [409, 'MODERATION_REVIEW_REQUIRED']
    ]);
    for (const answer of answers) {
      expect(answer.header('cache-control')).toEqual([NO_STORE]);
    }
    expect(assertModerationDeveloper).toHaveBeenCalledTimes(2);
  });
});
