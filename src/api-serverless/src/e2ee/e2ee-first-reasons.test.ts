import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as yaml from 'js-yaml';
import { getAuthenticationContext } from '@/api/auth/auth';
import { getAccessTokenClaimsOrNull } from '@/api/auth/access-token-wallet';
import {
  handleGetE2eePqFirstEnrolment,
  handleActOnE2eePqFirstEnrolment
} from '@/api/e2ee/e2ee.handlers';
import { E2eePqService } from '@/api/e2ee/e2ee-pq.service';
import { e2eeErrors } from '@/e2ee/e2ee-errors';
import {
  firstEnrolmentConflict,
  PQ_FIRST_CONFLICT_MESSAGES
} from '@/e2ee/e2ee-pq-first';
import { apiCompliantErrorBody } from '@/exceptions';

jest.mock('@/api/auth/auth', () => ({ getAuthenticationContext: jest.fn() }));

const wallet = '0x' + '12'.repeat(20);
const profile = 'fixture';
const left = '00000000-0000-4000-8000-000000000001';
const right = '00000000-0000-4000-8000-000000000002';
const state = {
  version: 1,
  profile_id: profile,
  enabled: false,
  primary_wallet: wallet,
  request: null,
  has_independent_proof: false
};

// Inject only validated request metadata and local quota state. No transport,
// bearer parsing, issuance or signature operation is part of this fixture.
function caller(sessionId: string | null) {
  jest.mocked(getAuthenticationContext).mockResolvedValue({
    authenticatedWallet: wallet,
    accessTokenSession: { sessionId },
    isAuthenticatedAsProxy: () => false,
    getActingAsId: () => profile
  } as never);
}

function legacy(id: unknown) {
  return getAccessTokenClaimsOrNull({
    id,
    sub: wallet,
    exp: 100,
    ct: 'legacy'
  });
}

const read = (user: unknown) =>
  handleGetE2eePqFirstEnrolment({ user, query: {} } as never);

describe('first enrolment request identity', () => {
  const flag = process.env.E2EE_DMS_ENABLED;
  beforeEach(() => {
    process.env.E2EE_DMS_ENABLED = 'true';
    caller(null);
  });
  afterEach(() => {
    if (flag === undefined) delete process.env.E2EE_DMS_ENABLED;
    else process.env.E2EE_DMS_ENABLED = flag;
    jest.restoreAllMocks();
    jest.mocked(getAuthenticationContext).mockReset();
  });

  it('keeps the other legacy caller able to read and cancel on the same wallet', async () => {
    const exhausted = new Set<string>();
    const inbox = jest
      .spyOn(E2eePqService.prototype, 'getFirstState')
      .mockImplementation(async (_profile, _device, principal) => {
        if (!principal || exhausted.has(principal))
          throw e2eeErrors.rateLimited();
        return state;
      });
    const act = jest
      .spyOn(E2eePqService.prototype, 'actOnFirst')
      .mockResolvedValue(state);
    const user = legacy(left);
    expect(JSON.stringify(user)).not.toContain(left);
    await read(user);
    const first = inbox.mock.calls[0][2]!;
    exhausted.add(first);
    await expect(read(legacy(left))).rejects.toMatchObject({
      e2eeCode: 'E2EE_RATE_LIMITED'
    });
    await expect(read(legacy(right))).resolves.toEqual(state);
    const other = inbox.mock.calls[2][2];
    expect(other).toMatch(/^[0-9a-f]{64}$/);
    expect(other).not.toBe(first);
    const body = {
      version: 1,
      request_id: '0x' + 'ab'.repeat(32),
      action: 'cancel',
      actor: wallet,
      challenge: '0x' + 'cd'.repeat(32),
      signature: '0x' + 'ef'.repeat(65)
    };
    await handleActOnE2eePqFirstEnrolment({
      user: legacy(right),
      body
    } as never);
    expect(act).toHaveBeenCalledWith(profile, body, other);
  });

  it('keeps session-v2 accounting stable across different issuances', async () => {
    caller(left);
    const inbox = jest
      .spyOn(E2eePqService.prototype, 'getFirstState')
      .mockResolvedValue(state);
    for (const id of [left, right]) {
      await read(
        getAccessTokenClaimsOrNull({ id, sub: wallet, exp: 100, sid: left })
      );
    }
    const principal = createHash('sha256')
      .update(JSON.stringify([wallet, left]))
      .digest('hex');
    expect(inbox.mock.calls.map((args) => args[2])).toEqual([
      principal,
      principal
    ]);
  });

  it('closes the legacy path when authenticated metadata is missing', async () => {
    const inbox = jest
      .spyOn(E2eePqService.prototype, 'getFirstState')
      .mockResolvedValue(state);
    for (const user of [
      undefined,
      legacy(null),
      legacy('invalid'),
      { wallet, id: left }
    ]) {
      await expect(read(user)).rejects.toMatchObject({
        e2eeCode: 'E2EE_FORBIDDEN'
      });
    }
    expect(inbox).not.toHaveBeenCalled();
  });
});

it('matches the reason catalog in OpenAPI and the messaging guide to the API', () => {
  const spec = yaml.load(
    readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
  ) as Record<string, unknown>;
  const guide = readFileSync(
    resolve(__dirname, '../../../../docs/e2ee-messaging.md'),
    'utf8'
  );
  const invalid = [
    'action',
    'contract_wallet_unavailable',
    'control_key_not_listed',
    'device_keys',
    'device_not_active',
    'device_set',
    'first_enrolment_request',
    'hash_format',
    'issued_in_future',
    'issued_too_long_ago',
    'key_type',
    'nonce',
    'nonce_reused',
    'previous_root_key_hash',
    'profile',
    'same_keys',
    'signature_format',
    'signer_mismatch',
    'time_format',
    'wallet_format',
    'wallet_not_in_profile',
    'zero_key_hash'
  ];
  const errors = [
    ...Object.keys(PQ_FIRST_CONFLICT_MESSAGES).map((reason) =>
      firstEnrolmentConflict(reason as keyof typeof PQ_FIRST_CONFLICT_MESSAGES)
    ),
    ...invalid.map((reason) => e2eeErrors.badPqEnrolment(reason))
  ];
  const documented = guide
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()));
  const expected: Record<string, Record<string, string>> = {};
  for (const error of errors) {
    const { code, reason, error: message } = apiCompliantErrorBody(error);
    if (
      typeof code !== 'string' ||
      typeof reason !== 'string' ||
      typeof message !== 'string'
    ) {
      throw new Error('Missing refusal details');
    }
    (expected[code] ??= {})[reason] = message;
    expect(documented).toContainEqual(['', '`' + reason + '`', message, '']);
  }
  expect(spec['x-6529-e2ee-first-enrolment-reasons']).toEqual(expected);
});
