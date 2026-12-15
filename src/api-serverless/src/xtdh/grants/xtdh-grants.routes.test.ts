jest.mock('@/api/auth/auth', () => {
  const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return {
    getAuthenticationContext: jest.fn(),
    maybeAuthenticatedUser: pass,
    needsAuthenticatedUser: pass
  };
});

import { ForbiddenException } from '@/exceptions';
import { XTDH_GRANTS_STOPPED_MESSAGE } from '@/xtdh/xtdh-ending';
import router from './xtdh-grants.routes';

type Layer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{
      handle: (req: unknown, res: unknown, next: (e?: unknown) => void) => void;
    }>;
  };
};

describe('POST /xtdh/grants', () => {
  it('refuses every signed-in request with 403 and the stop message', async () => {
    const layer = (router as unknown as { stack: Layer[] }).stack.find(
      (it) => it.route?.path === '/' && it.route.methods.post
    );
    // The last handler runs after needsAuthenticatedUser has let the
    // request through.
    const handler = layer!.route!.stack.at(-1)!.handle;
    const send = jest.fn();

    const error = await new Promise((resolve) => {
      handler({ body: {} }, { send, status: jest.fn() }, resolve);
    });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getStatusCode()).toBe(403);
    expect((error as Error).message).toBe(XTDH_GRANTS_STOPPED_MESSAGE);
    expect(send).not.toHaveBeenCalled();
  });
});
