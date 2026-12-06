import fc from 'fast-check';
import {
  parseWsOriginPolicy,
  readOriginSecret,
  WS_ORIGIN_VERIFY_DEFAULT_SECRET_ID,
  WS_ORIGIN_VERIFY_HEADER,
  wsOriginOutcome,
  wsOriginPath,
  wsOriginSecretId,
  WsOriginVerifier,
  type WsOriginCheckRecord,
  type WsOriginSecretRead
} from './ws-origin-verification';

const VALUE_A = 'a'.repeat(40);
const VALUE_B = 'b'.repeat(48);

function handshake(
  headers: Record<string, string> = {},
  multi?: Record<string, string[]>
) {
  return {
    headers,
    multiValueHeaders: multi ?? {},
    requestContext: { connectionId: 'conn-1', requestId: 'req-1' }
  } as any;
}

/** Lets a background reread finish. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function secret(policy: unknown): WsOriginSecretRead {
  return { kind: 'found', text: JSON.stringify(policy) };
}

function setup(
  reads: Array<WsOriginSecretRead | Error>,
  secretId: string | null = 'ws-origin-verify'
) {
  let now = 1_000_000;
  const records: WsOriginCheckRecord[] = [];
  const logger = { info: jest.fn(), error: jest.fn() };
  const readSecret = jest.fn(async () => {
    const next = reads.length > 1 ? reads.shift()! : reads[0];
    if (next instanceof Error) throw next;
    return next;
  });
  const verifier = new WsOriginVerifier({
    secretId: () => secretId,
    readSecret,
    now: () => now,
    record: (r) => records.push(r),
    logger
  });
  return {
    verifier,
    records,
    logger,
    readSecret,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

describe('parseWsOriginPolicy', () => {
  it('reads report and enforce policies with their accepted values', () => {
    expect(
      parseWsOriginPolicy(JSON.stringify({ mode: 'report', header: VALUE_A }))
    ).toMatchObject({ mode: 'report', digests: [expect.any(Buffer)] });
    expect(
      parseWsOriginPolicy(
        JSON.stringify({
          mode: 'enforce',
          header: VALUE_A,
          also_accept: [VALUE_B]
        })
      )?.digests
    ).toHaveLength(2);
    expect(
      parseWsOriginPolicy(
        JSON.stringify({
          mode: 'enforce',
          header: VALUE_A,
          also_accept: VALUE_B
        })
      )?.digests
    ).toHaveLength(2);
  });

  it('reads off without values', () => {
    expect(parseWsOriginPolicy('{"mode":"off"}')).toEqual({
      mode: 'off',
      digests: []
    });
  });

  it.each([
    ['malformed JSON', '{"mode":'],
    ['an array', '[]'],
    ['a string', '"report"'],
    ['an unknown mode', JSON.stringify({ mode: 'enforced', header: VALUE_A })],
    ['no mode', JSON.stringify({ header: VALUE_A })],
    ['no header', JSON.stringify({ mode: 'enforce' })],
    ['an empty header', JSON.stringify({ mode: 'enforce', header: '' })],
    [
      'a short header',
      JSON.stringify({ mode: 'report', header: 'x'.repeat(31) })
    ],
    ['a numeric header', JSON.stringify({ mode: 'report', header: 12345 })],
    [
      'a short also_accept value',
      JSON.stringify({
        mode: 'enforce',
        header: VALUE_A,
        also_accept: ['short']
      })
    ],
    [
      'a non-string also_accept value',
      JSON.stringify({ mode: 'enforce', header: VALUE_A, also_accept: [7] })
    ]
  ])('refuses %s', (_name, text) => {
    expect(parseWsOriginPolicy(text)).toBeNull();
  });
});

describe('wsOriginOutcome', () => {
  const digests = parseWsOriginPolicy(
    JSON.stringify({ mode: 'enforce', header: VALUE_A, also_accept: [VALUE_B] })
  )!.digests;

  it('verifies either accepted value under any header-name case', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(VALUE_A, VALUE_B),
        fc.array(fc.boolean(), {
          minLength: WS_ORIGIN_VERIFY_HEADER.length,
          maxLength: WS_ORIGIN_VERIFY_HEADER.length
        }),
        (value, upper) => {
          const name = WS_ORIGIN_VERIFY_HEADER.split('')
            .map((c, i) => (upper[i] ? c.toUpperCase() : c))
            .join('');
          expect(wsOriginOutcome(handshake({ [name]: value }), digests)).toBe(
            'verified'
          );
        }
      )
    );
  });

  it('calls any other value a mismatch', () => {
    fc.assert(
      fc.property(
        fc.string().filter((v) => v !== VALUE_A && v !== VALUE_B),
        (value) => {
          expect(
            wsOriginOutcome(
              handshake({ [WS_ORIGIN_VERIFY_HEADER]: value }),
              digests
            )
          ).toBe('mismatch');
        }
      )
    );
  });

  it('calls a handshake without the header missing', () => {
    expect(wsOriginOutcome(handshake({ host: 'example' }), digests)).toBe(
      'missing'
    );
    expect(wsOriginOutcome({ requestContext: {} } as any, digests)).toBe(
      'missing'
    );
  });

  it('accepts a match among several values of the header', () => {
    expect(
      wsOriginOutcome(
        handshake({}, { 'X-6529-Origin-Verify': ['wrong', VALUE_B] }),
        digests
      )
    ).toBe('verified');
  });
});

describe('wsOriginPath', () => {
  it('labels handshakes by the CloudFront request id header', () => {
    expect(wsOriginPath(handshake({ 'X-Amz-Cf-Id': 'abc' }))).toBe(
      'cloudfront'
    );
    expect(wsOriginPath(handshake({}))).toBe('direct');
  });
});

describe('wsOriginSecretId', () => {
  it('uses the default secret only inside Lambda', () => {
    expect(wsOriginSecretId({ AWS_LAMBDA_FUNCTION_NAME: 'seizeAPI' })).toBe(
      WS_ORIGIN_VERIFY_DEFAULT_SECRET_ID
    );
    expect(wsOriginSecretId({})).toBeNull();
  });

  it('takes an explicit secret id, and an empty one turns it off', () => {
    expect(
      wsOriginSecretId({
        AWS_LAMBDA_FUNCTION_NAME: 'seizeAPI',
        WS_ORIGIN_VERIFY_SECRET_ID: 'other/name'
      })
    ).toBe('other/name');
    expect(
      wsOriginSecretId({
        AWS_LAMBDA_FUNCTION_NAME: 'seizeAPI',
        WS_ORIGIN_VERIFY_SECRET_ID: ' '
      })
    ).toBeNull();
  });
});

describe('WsOriginVerifier', () => {
  const verified = handshake({
    [WS_ORIGIN_VERIFY_HEADER]: VALUE_A,
    'x-amz-cf-id': 'cf'
  });
  const direct = handshake({ 'User-Agent': 'curl/8.0' });

  it('allows everything and reads nothing when not configured', async () => {
    const t = setup([secret({ mode: 'enforce', header: VALUE_A })], null);
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    expect(t.readSecret).not.toHaveBeenCalled();
    expect(t.records).toEqual([]);
  });

  it('treats a missing secret as off', async () => {
    const t = setup([{ kind: 'absent' }]);
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    expect(t.records).toEqual([]);
    expect(t.logger.info).toHaveBeenCalledWith(
      '[WS_ORIGIN] Policy: off (no secret)'
    );
  });

  it('counts but allows unverified handshakes in report mode', async () => {
    const t = setup([secret({ mode: 'report', header: VALUE_A })]);
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    await expect(t.verifier.check(verified)).resolves.toBe('allow');
    expect(t.records).toEqual([
      { mode: 'report', outcome: 'missing', path: 'direct' },
      { mode: 'report', outcome: 'verified', path: 'cloudfront' }
    ]);
    expect(t.logger.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'missing origin header on $connect (direct, client curl); allowed in report mode'
      )
    );
  });

  it('refuses unverified handshakes in enforce mode', async () => {
    const t = setup([secret({ mode: 'enforce', header: VALUE_A })]);
    await expect(t.verifier.check(verified)).resolves.toBe('allow');
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
    await expect(
      t.verifier.check(handshake({ [WS_ORIGIN_VERIFY_HEADER]: VALUE_B }))
    ).resolves.toBe('refuse');
    expect(t.records.map((r) => r.outcome)).toEqual([
      'verified',
      'missing',
      'mismatch'
    ]);
  });

  it('accepts both values while rotating', async () => {
    const t = setup([
      secret({ mode: 'enforce', header: VALUE_B, also_accept: [VALUE_A] })
    ]);
    await expect(t.verifier.check(verified)).resolves.toBe('allow');
    await expect(
      t.verifier.check(handshake({ [WS_ORIGIN_VERIFY_HEADER]: VALUE_B }))
    ).resolves.toBe('allow');
  });

  it('never logs a header value', async () => {
    const t = setup([secret({ mode: 'enforce', header: VALUE_A })]);
    await t.verifier.check(handshake({ [WS_ORIGIN_VERIFY_HEADER]: VALUE_B }));
    await t.verifier.check(verified);
    const logged = JSON.stringify([
      t.logger.info.mock.calls,
      t.logger.error.mock.calls
    ]);
    expect(logged).not.toContain(VALUE_A);
    expect(logged).not.toContain(VALUE_B);
  });

  it('reads the secret again after five minutes, not before', async () => {
    const t = setup([
      secret({ mode: 'report', header: VALUE_A }),
      secret({ mode: 'enforce', header: VALUE_A })
    ]);
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    t.advance(4 * 60_000);
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    expect(t.readSecret).toHaveBeenCalledTimes(1);
    t.advance(60_000);
    // Decided with the policy it holds; the reread runs in the background.
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    await settle();
    expect(t.readSecret).toHaveBeenCalledTimes(2);
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
  });

  it('never holds a handshake on a reread once it has a policy', async () => {
    let finish: (read: WsOriginSecretRead) => void = () => undefined;
    let calls = 0;
    const readSecret = jest.fn((): Promise<WsOriginSecretRead> => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(secret({ mode: 'enforce', header: VALUE_A }))
        : new Promise((resolve) => (finish = resolve));
    });
    let now = 0;
    const verifier = new WsOriginVerifier({
      secretId: () => 'ws-origin-verify',
      readSecret,
      now: () => now,
      record: () => undefined,
      logger: { info: jest.fn(), error: jest.fn() }
    });
    await expect(verifier.check(direct)).resolves.toBe('refuse');
    now += 5 * 60_000;
    await expect(verifier.check(direct)).resolves.toBe('refuse');
    await expect(verifier.check(verified)).resolves.toBe('allow');
    expect(readSecret).toHaveBeenCalledTimes(2);
    finish(secret({ mode: 'off' }));
    await settle();
    await expect(verifier.check(direct)).resolves.toBe('allow');
  });

  it('rolls back to allowing everything when the mode changes to off', async () => {
    const t = setup([
      secret({ mode: 'enforce', header: VALUE_A }),
      secret({ mode: 'off' })
    ]);
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
    t.advance(5 * 60_000);
    await t.verifier.check(direct);
    await settle();
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    expect(t.logger.info).toHaveBeenLastCalledWith('[WS_ORIGIN] Policy: off');
  });

  it('shares one read between concurrent handshakes', async () => {
    const t = setup([secret({ mode: 'enforce', header: VALUE_A })]);
    const decisions = await Promise.all([
      t.verifier.check(direct),
      t.verifier.check(verified),
      t.verifier.check(direct)
    ]);
    expect(decisions).toEqual(['refuse', 'allow', 'refuse']);
    expect(t.readSecret).toHaveBeenCalledTimes(1);
  });

  it('lets handshakes through, unchecked, until a first read succeeds', async () => {
    const t = setup([
      new Error('throttled'),
      secret({ mode: 'enforce', header: VALUE_A })
    ]);
    await expect(t.verifier.check(direct)).resolves.toBe('allow');
    expect(t.records).toEqual([
      { mode: 'unknown', outcome: 'unchecked', path: 'direct' }
    ]);
    expect(t.logger.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'could not be read (Error); handshakes stay unchecked'
      )
    );
    t.advance(10_000);
    await t.verifier.check(direct);
    expect(t.readSecret).toHaveBeenCalledTimes(1);
    t.advance(20_000);
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
  });

  it('keeps the last policy when the secret becomes unreadable or invalid', async () => {
    const t = setup([
      secret({ mode: 'enforce', header: VALUE_A }),
      new Error('throttled'),
      { kind: 'found', text: '{"mode":"enforced"' }
    ]);
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
    t.advance(5 * 60_000);
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
    await settle();
    t.advance(30_000);
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
    await settle();
    await expect(t.verifier.check(direct)).resolves.toBe('refuse');
    expect(t.logger.error).toHaveBeenCalledTimes(2);
    expect(t.logger.error).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'is not a valid policy; keeping the policy read before'
      )
    );
  });

  it('logs a policy change once', async () => {
    const t = setup([secret({ mode: 'report', header: VALUE_A })]);
    await t.verifier.check(verified);
    t.advance(5 * 60_000);
    await t.verifier.check(verified);
    await settle();
    expect(t.readSecret).toHaveBeenCalledTimes(2);
    expect(t.logger.info).toHaveBeenCalledTimes(1);
    expect(t.logger.info).toHaveBeenCalledWith(
      '[WS_ORIGIN] Policy: report (1 accepted value)'
    );
  });
});

describe('readOriginSecret', () => {
  const named = (name: string) => Object.assign(new Error(name), { name });

  it('returns the text of the current version of the named secret', async () => {
    const send = jest.fn(async () => ({ SecretString: '{"mode":"off"}' }));
    await expect(
      readOriginSecret('ws-origin-verify', { send } as any)
    ).resolves.toEqual({ kind: 'found', text: '{"mode":"off"}' });
    expect((send.mock.calls[0] as any[])[0].input).toEqual({
      SecretId: 'ws-origin-verify'
    });
  });

  it('calls a secret that does not exist absent', async () => {
    const send = jest.fn(async () => {
      throw named('ResourceNotFoundException');
    });
    await expect(
      readOriginSecret('ws-origin-verify', { send } as any)
    ).resolves.toEqual({ kind: 'absent' });
  });

  it.each(['InvalidRequestException', 'AccessDeniedException', 'TimeoutError'])(
    'throws %s, so the verifier keeps its policy',
    async (name) => {
      const send = jest.fn(async () => {
        throw named(name);
      });
      await expect(
        readOriginSecret('ws-origin-verify', { send } as any)
      ).rejects.toMatchObject({ name });
    }
  );

  it('throws for a secret without a text value', async () => {
    const send = jest.fn(async () => ({ SecretBinary: new Uint8Array([1]) }));
    await expect(
      readOriginSecret('ws-origin-verify', { send } as any)
    ).rejects.toThrow('The secret has no text value');
  });
});
