import { recoverAddress, verifyMessage, Wallet } from 'ethers';
import { KmsWallet } from '@/kms/kms-keys';
import { TEST_BOT_WALLET } from '@/tests/fixtures/bot-device-signing.fixture';
import {
  FakeBotAws,
  TEST_WALLET_KEY_ARN
} from '@/tests/fixtures/bot-kms.fixture';
import {
  BotIdentity,
  BotIdentityJoinIo,
  PendingOperationView,
  runBotIdentityJoin,
  selectBotJoin,
  verifyBotJoin
} from './bot-identity-join';
import { main, parseArgs } from './bot-identity-join.cli';
import { join, JOIN_PRINCIPAL, JoinTerms } from './identity-join.fixtures';

const NOW = 1_792_324_900_000;
const EXPIRES_AT = NOW + 3_600_000;
const HOLDER = Wallet.createRandom();
const IDENTITY: BotIdentity = {
  principalId: JOIN_PRINCIPAL,
  handle: 'help6529',
  wallets: [HOLDER.address.toLowerCase()],
  mergedInto: null
};
const API = 'https://api.example.test/api';

function pending(
  terms: Partial<JoinTerms> = {},
  overrides: Partial<PendingOperationView> = {}
): PendingOperationView {
  const full: JoinTerms = {
    signer: HOLDER.address,
    joiner: TEST_BOT_WALLET,
    expiresAt: EXPIRES_AT,
    ...terms
  };
  const { typedData, txId } = join(full);
  return {
    tx_id: txId,
    op_type: 'IDENTITY_JOIN',
    principal: full.principal ?? JOIN_PRINCIPAL,
    typed_data: typedData,
    expires_at: full.expiresAt,
    status: 'PENDING',
    final: false,
    last_error: null,
    result: null,
    signers: [
      { role: 0, key_type: 1, signer: full.signer.toLowerCase(), signed: true },
      { role: 4, key_type: 1, signer: full.joiner.toLowerCase(), signed: false }
    ],
    ...overrides
  };
}

describe('selectBotJoin', () => {
  it('picks the one join of the bot identity waiting for the KMS wallet', () => {
    const mine = pending();
    const ops = [
      pending({ joiner: Wallet.createRandom().address }),
      pending({}, { status: 'CANCELLED' }),
      pending({ expiresAt: NOW - 1 }),
      mine
    ];
    expect(selectBotJoin(ops, TEST_BOT_WALLET, IDENTITY, NOW)).toBe(mine);
  });

  it('refuses when no join waits for the wallet', () => {
    expect(() =>
      selectBotJoin(
        [pending({ joiner: Wallet.createRandom().address })],
        TEST_BOT_WALLET,
        IDENTITY,
        NOW
      )
    ).toThrow(/No held identity join waits for/);
  });

  it('refuses a join of another identity', () => {
    expect(() =>
      selectBotJoin(
        [pending({ principal: '0x' + 'cd'.repeat(32) })],
        TEST_BOT_WALLET,
        IDENTITY,
        NOW
      )
    ).toThrow(/of other identities/);
  });

  it('refuses to choose between two joins', () => {
    const other = pending({ expiresAt: EXPIRES_AT + 1 });
    expect(() =>
      selectBotJoin([pending(), other], TEST_BOT_WALLET, IDENTITY, NOW)
    ).toThrow(/cancel all but one/);
  });
});

describe('verifyBotJoin', () => {
  it('reads what the operator confirms', () => {
    const op = pending();
    expect(verifyBotJoin(op, TEST_BOT_WALLET, IDENTITY, NOW)).toEqual({
      txId: op.tx_id,
      principal: JOIN_PRINCIPAL,
      signer: HOLDER.address.toLowerCase(),
      joiner: TEST_BOT_WALLET,
      maxFee: '1000000',
      expiresAt: EXPIRES_AT,
      domainName: '6529 Network'
    });
  });

  it.each<[string, () => PendingOperationView, BotIdentity, RegExp]>([
    [
      'typed data that does not hash to the tx_id',
      () => {
        const op = pending();
        return {
          ...op,
          typed_data: pending({ expiresAt: EXPIRES_AT + 5 }).typed_data
        };
      },
      IDENTITY,
      /does not hash to its tx_id/
    ],
    [
      'a first signer that is no wallet of the identity now',
      () => pending(),
      { ...IDENTITY, wallets: [Wallet.createRandom().address.toLowerCase()] },
      /not one of the identity's wallets now/
    ],
    [
      'a wallet in the identity already',
      () => pending(),
      { ...IDENTITY, wallets: [...IDENTITY.wallets, TEST_BOT_WALLET] },
      /in the bot's identity already/
    ],
    [
      'a join the identity wallet has not signed',
      () => {
        const op = pending();
        return {
          ...op,
          signers: op.signers.map((it) => ({ ...it, signed: false }))
        };
      },
      IDENTITY,
      /has not signed .* first/
    ],
    [
      'an expired join',
      () => pending({ expiresAt: NOW }),
      IDENTITY,
      /has expired/
    ],
    [
      'a merged identity',
      () => pending(),
      { ...IDENTITY, mergedInto: '0x' + 'ef'.repeat(32) },
      /was merged into/
    ],
    [
      'another principal in the typed data than the operation says',
      () => ({ ...pending(), principal: '0x' + 'cd'.repeat(32) }),
      IDENTITY,
      /not the bot's/
    ]
  ])('refuses %s', (_name, op, identity, error) => {
    expect(() => verifyBotJoin(op(), TEST_BOT_WALLET, identity, NOW)).toThrow(
      error
    );
  });
});

/** The 6529.io API in memory: a native sign-in, then the held join. */
function fakeApi(op: PendingOperationView, finalStatus = 'SUBMITTED') {
  const calls: { method: string; path: string; body: unknown }[] = [];
  let polls = 0;
  const message = (address: string) =>
    `6529.io wants you to sign in with your wallet:\n${address}\n\nSession Type: native\nNonce: n-1`;
  const fetch: BotIdentityJoinIo['fetch'] = async (url, init) => {
    const path = url.slice(API.length);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body });
    const answer = (status: number, json: unknown) => ({
      status,
      json: async () => json
    });
    if (path.startsWith('/auth/session-nonce?')) {
      const address = new URL(url).searchParams.get('signer_address')!;
      return answer(200, {
        signable_message: message(address),
        server_signature: 'server-token'
      });
    }
    if (path === '/auth/session-login') {
      const signer = verifyMessage(
        message(body.client_address),
        body.client_signature
      ).toLowerCase();
      return signer === body.client_address
        ? answer(201, {
            access_token: 'access-token',
            native_refresh_token: 'ab'.repeat(64)
          })
        : answer(401, { error: 'Invalid client signature' });
    }
    if (init.headers.authorization !== 'Bearer access-token') {
      return answer(401, { error: 'Unauthorized' });
    }
    if (path === '/chain/pending' && init.method === 'GET') {
      return answer(200, { data: [op] });
    }
    if (path === `/chain/pending/${op.tx_id}/signatures`) {
      return answer(200, {
        ...op,
        status: 'SUBMITTED',
        signers: op.signers.map((it) => ({ ...it, signed: true }))
      });
    }
    if (path === `/chain/pending/${op.tx_id}`) {
      polls++;
      return answer(200, {
        ...op,
        status: polls < 2 ? 'SUBMITTED' : finalStatus,
        final: polls >= 2,
        result: polls >= 2 ? { tx: { status: 'final' } } : null
      });
    }
    if (path === '/auth/session-logout') {
      return answer(204, null);
    }
    return answer(404, { error: 'Not found' });
  };
  return { fetch, calls };
}

describe('runBotIdentityJoin', () => {
  function setUp(op = pending(), answer = 'yes') {
    const aws = FakeBotAws.withTestKeys(() => NOW);
    const api = fakeApi(op);
    const messages: string[] = [];
    const sleeps: number[] = [];
    const io: BotIdentityJoinIo = {
      fetch: api.fetch,
      identityByHandle: async (handle) =>
        handle === 'help6529' ? IDENTITY : null,
      info: (text) => messages.push(text),
      readLine: async () => answer,
      now: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    };
    const wallet = new KmsWallet(aws.kms('us-east-1'), TEST_WALLET_KEY_ARN);
    return { aws, api, io, messages, sleeps, wallet, op };
  }

  it('signs in as the KMS wallet, signs the join in role 4 and waits until it is final', async () => {
    const { api, io, messages, sleeps, wallet, op } = setUp();

    const state = await runBotIdentityJoin(
      { wallet, handle: 'help6529', api: API, yes: false },
      io
    );

    expect(state).toMatchObject({ status: 'SUBMITTED', final: true });
    const signed = api.calls.find((it) => it.path.endsWith('/signatures'))!;
    expect(signed.body).toMatchObject({ role: 4, key_type: 1 });
    const { sig } = signed.body as { sig: string };
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
    expect(recoverAddress(op.tx_id, sig).toLowerCase()).toBe(TEST_BOT_WALLET);
    // Polled at least 5 s apart, then logged out.
    expect(sleeps.every((ms) => ms >= 5_000)).toBe(true);
    expect(api.calls[api.calls.length - 1].path).toBe('/auth/session-logout');
    const said = messages.join('');
    expect(said).toContain(`tx_id ${op.tx_id}`);
    expect(said).toContain(`Identity ${JOIN_PRINCIPAL} (@help6529)`);
    expect(said).toContain(HOLDER.address.toLowerCase());
    expect(said).toContain('Fee: up to 1000000');
    expect(said).toContain(new Date(EXPIRES_AT).toISOString());
    // No token is ever printed.
    expect(said).not.toContain('access-token');
    expect(said).not.toContain('ab'.repeat(64));
  });

  it('signs nothing unless the operator types yes', async () => {
    const { api, io, wallet, aws } = setUp(pending(), 'y');
    await expect(
      runBotIdentityJoin(
        { wallet, handle: 'help6529', api: API, yes: false },
        io
      )
    ).rejects.toThrow('Not signed');
    expect(api.calls.some((it) => it.path.endsWith('/signatures'))).toBe(false);
    // One signature only: the sign-in message.
    expect(aws.callsOf('sign')).toHaveLength(1);
    expect(api.calls[api.calls.length - 1].path).toBe('/auth/session-logout');
  });

  it('refuses a sign-in message that is not a native sign-in of the wallet', async () => {
    const { io, wallet, aws } = setUp();
    const strange: BotIdentityJoinIo = {
      ...io,
      fetch: async () => ({
        status: 200,
        json: async () => ({
          signable_message: 'Transfer everything',
          server_signature: 'x'
        })
      })
    };
    await expect(
      runBotIdentityJoin(
        { wallet, handle: 'help6529', api: API, yes: true },
        strange
      )
    ).rejects.toThrow(/not a native sign-in of this wallet/);
    expect(aws.callsOf('sign')).toHaveLength(0);
  });

  it('refuses a handle no identity holds', async () => {
    const { io, wallet } = setUp();
    await expect(
      runBotIdentityJoin({ wallet, handle: 'nobody', api: API, yes: true }, io)
    ).rejects.toThrow(/No identity holds the handle nobody/);
  });
});

describe('waves:bot-identity-join', () => {
  it('reads its arguments', () => {
    expect(
      parseArgs([
        '--kms-wallet-key',
        TEST_WALLET_KEY_ARN,
        '--handle',
        '@help6529',
        '--yes'
      ])
    ).toEqual({
      walletKey: TEST_WALLET_KEY_ARN,
      handle: 'help6529',
      api: 'https://api.6529.io/api',
      gateway: 'https://gateway.6529.io',
      yes: true
    });
    expect(
      parseArgs([
        '--kms-wallet-key',
        'k',
        '--handle',
        'h',
        '--api',
        'http://localhost:3000/api/'
      ]).api
    ).toBe('http://localhost:3000/api');
  });

  it.each([
    [['--handle', 'h'], /required/],
    [
      [
        '--kms-wallet-key',
        'k',
        '--handle',
        'h',
        '--api',
        'http://api.6529.io/api'
      ],
      /https URL/
    ],
    [
      ['--kms-wallet-key', 'k', '--handle', 'h', '--other', 'x'],
      /Invalid arguments/
    ],
    [['--kms-wallet-key', 'k', '--handle'], /Invalid arguments/]
  ])('refuses %j', (args, error) => {
    expect(() => parseArgs(args)).toThrow(error);
  });

  it('runs the flow with a KMS wallet from its ARN and fails on a join that did not land', async () => {
    const aws = FakeBotAws.withTestKeys(() => NOW);
    const op = pending();
    const api = fakeApi(op, 'FAILED');
    const messages: string[] = [];
    await expect(
      main(
        [
          '--kms-wallet-key',
          TEST_WALLET_KEY_ARN,
          '--handle',
          'help6529',
          '--api',
          API,
          '--yes'
        ],
        {
          kms: (region) => aws.kms(region),
          identityByHandle: async (gateway, handle) => {
            expect(gateway).toBe('https://gateway.6529.io');
            return handle === 'help6529' ? IDENTITY : null;
          },
          fetch: api.fetch,
          info: (text) => messages.push(text),
          readLine: () => Promise.reject(new Error('no input with --yes')),
          now: () => NOW,
          sleep: async () => undefined
        }
      )
    ).rejects.toThrow('The join did not land: FAILED');
    expect(api.calls.some((it) => it.path.endsWith('/signatures'))).toBe(true);
  });
});
