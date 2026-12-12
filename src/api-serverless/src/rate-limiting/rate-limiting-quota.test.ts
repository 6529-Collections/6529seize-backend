import { createHash } from 'node:crypto';
import {
  getAccessTokenClaimsOrNull,
  getVerifiedAccessTokenClaimsOrNull
} from '@/api/auth/access-token-wallet';
import {
  clearConfigCache,
  rateLimitingMiddleware
} from './rate-limiting.middleware';
import { rateLimitingService } from './rate-limiting.service';
import { getRateLimitConfig } from './rate-limiting.utils';

jest.mock('@/api/auth/access-token-wallet', () => ({
  ...jest.requireActual('@/api/auth/access-token-wallet'),
  getVerifiedAccessTokenClaimsOrNull: jest.fn()
}));
jest.mock('../auth/auth', () => ({ getJwtSecret: jest.fn() }));
jest.mock('../policies/policies', () => ({ getIp: () => '192.0.2.1' }));
jest.mock('./rate-limiting.service', () => ({
  rateLimitingService: { checkRateLimit: jest.fn() }
}));
jest.mock('./rate-limiting.utils', () => ({
  ...jest.requireActual('./rate-limiting.utils'),
  getRateLimitConfig: jest.fn(),
  verifyInternalRequest: () => false
}));

const wallet = '0x' + 'ab'.repeat(20);
const left = '00000000-0000-4000-8000-000000000001';
const right = '00000000-0000-4000-8000-000000000002';
const addressKey = 'ip-auth:192.0.2.1';
const budget = { burst: 45, sustainedRps: 15, sustainedWindowSeconds: 60 };
const ceiling = { burst: 240, sustainedRps: 60, sustainedWindowSeconds: 60 };
const check = jest.mocked(rateLimitingService.checkRateLimit);
const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');
const key = (...scope: string[]) =>
  'wallet:' + digest(JSON.stringify([wallet, ...scope]));

beforeEach(() => {
  jest.clearAllMocks();
  clearConfigCache();
  jest.mocked(getRateLimitConfig).mockReturnValue({
    enabled: true,
    authenticated: budget,
    authenticatedAddress: ceiling,
    unauthenticated: budget,
    signIn: budget,
    sessionRefresh: budget,
    internal: { enabled: false, clientId: null, secret: null }
  });
});

// Inject a single exhausted bucket. No traffic, token or Redis operation.
async function checkCaller(
  claims: { sub?: string; id?: string; sid?: string } | null,
  exhausted: string
) {
  const user =
    claims && getAccessTokenClaimsOrNull({ sub: wallet, exp: 100, ...claims });
  jest.mocked(getVerifiedAccessTokenClaimsOrNull).mockReturnValueOnce(user);
  check.mockClear();
  check.mockImplementation(async (identifier) => ({
    allowed: identifier !== exhausted,
    remaining: identifier === exhausted ? 0 : 1,
    resetTime: 2000,
    limit: 45
  }));
  const next = jest.fn();
  const status = jest.fn(() => ({ json: jest.fn() }));
  await rateLimitingMiddleware()(
    { method: 'GET', path: '/api/e2ee/me', headers: {} } as never,
    { setHeader: jest.fn(), status } as never,
    next
  );
  if (status.mock.calls.length) {
    expect(status).toHaveBeenCalledWith(429);
    expect(next).not.toHaveBeenCalled();
  } else {
    expect(next).toHaveBeenCalledTimes(1);
  }
  return next.mock.calls.length === 1;
}

it.each([
  {
    kind: 'v2',
    first: { sid: left },
    other: { sid: right },
    spent: key('v2', left)
  },
  {
    kind: 'legacy',
    first: { id: left },
    other: { id: right },
    spent: key('legacy', digest(left))
  }
])(
  'keeps an independent $kind sign-in available on the same wallet',
  async ({ first, other, spent }) => {
    expect(await checkCaller(first, spent)).toBe(false);
    expect(check.mock.calls).toEqual([
      [spent, budget],
      [addressKey, ceiling]
    ]);
    expect(await checkCaller(other, spent)).toBe(true);
    expect(check.mock.calls).toEqual([
      [expect.stringMatching(/^wallet:[a-f0-9]{64}$/), budget],
      [addressKey, ceiling]
    ]);
    expect(check.mock.calls[0][0]).not.toBe(spent);
  }
);

it('retains the same v2 allowance across issuances and separates wallet and legacy scopes', async () => {
  const spent = key('v2', left);
  expect(await checkCaller({ sid: left, id: right }, spent)).toBe(false);
  expect(await checkCaller({ id: left }, spent)).toBe(true);
  expect(
    await checkCaller({ sub: '0x' + 'cd'.repeat(20), sid: left }, spent)
  ).toBe(true);
});

it('keeps an opaque wallet-wide allowance when no validated discriminator exists', async () => {
  expect(await checkCaller({}, key())).toBe(false);
  expect(await checkCaller({ id: 'invalid', sid: 'invalid' }, key())).toBe(
    false
  );
});

it('retains the source ceiling across authenticated identities', async () => {
  expect(await checkCaller({ sid: left }, addressKey)).toBe(false);
  expect(await checkCaller({ id: right }, addressKey)).toBe(false);
});

it('does not grant an authenticated allowance without verified claims', async () => {
  expect(await checkCaller(null, 'ip:192.0.2.1')).toBe(false);
  expect(check.mock.calls).toEqual([['ip:192.0.2.1', budget]]);
});
