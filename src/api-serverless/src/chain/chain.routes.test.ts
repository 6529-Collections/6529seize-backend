const mockGateway = { submit: jest.fn() };
const mockService = {
  submit: jest.fn(),
  awaiting: jest.fn(),
  createPending: jest.fn(),
  get: jest.fn(),
  addSignature: jest.fn(),
  retry: jest.fn(),
  cancel: jest.fn()
};

jest.mock('../auth/auth', () => ({
  // Signed in: a request that names its wallet; any other answers 401, as
  // the real middleware answers a request without a valid token.
  needsAuthenticatedUser:
    () =>
    (
      req: { headers: Record<string, string | undefined> },
      res: { status: (code: number) => { send: (body: unknown) => void } },
      next: () => void
    ) =>
      req.headers['x-test-wallet']
        ? next()
        : res.status(401).send({ error: 'Unauthorized' }),
  getWalletOrThrow: (req: { headers: Record<string, string | undefined> }) => {
    const wallet = req.headers['x-test-wallet'];
    if (!wallet) throw new Error('Wallet not found');
    return wallet;
  }
}));
jest.mock('@/chain-relay/chain-relay.service', () => ({
  ...jest.requireActual('@/chain-relay/chain-relay.service'),
  chainRelayService: mockService
}));

import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Wallet } from 'ethers';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { NotFoundException } from '@/exceptions';
import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import {
  PendingOperation,
  PendingStatus
} from '@/chain-relay/chain-pending-operations.db';
import { ChainRelayService } from '@/chain-relay/chain-relay.service';
import chainRoutes from './chain.routes';

const TX = '0x' + '5a'.repeat(32);
const ANCHOR = new Wallet('0x' + '11'.repeat(32)).address.toLowerCase();
const JOINER = new Wallet('0x' + '22'.repeat(32)).address.toLowerCase();
const STRANGER = new Wallet('0x' + '33'.repeat(32)).address.toLowerCase();
const SIG_A = '0x' + 'aa'.repeat(65);
const SIG_B = '0x' + 'bb'.repeat(65);

function op(status: PendingStatus): PendingOperation {
  return {
    tx_id: TX,
    op_type: 'IDENTITY_JOIN',
    principal: null,
    unsigned_hex: '0x0102',
    typed_data_json: '{"primaryType":"IdentityJoin"}',
    created_by: ANCHOR,
    expires_at: Date.now() + 3_600_000,
    status,
    result_json: null,
    last_error: null,
    created_at: 1_000,
    updated_at: 1_000,
    signers: [
      { role: 0, key_type: 1, signer: ANCHOR, sig: SIG_A, signed_at: 1_000 },
      { role: 4, key_type: 1, signer: JOINER, sig: SIG_B, signed_at: 2_000 }
    ]
  };
}

describe('/chain routes', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/chain', chainRoutes);
    app.use(customErrorMiddleware());
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // The real relay's submit, in front of a gateway that answers.
    const relay = new ChainRelayService(mockGateway as never, {} as never);
    mockService.submit.mockImplementation((request) => relay.submit(request));
    mockGateway.submit.mockResolvedValue({ txId: TX, accepted: true });
  });

  const call = async (
    method: string,
    path: string,
    wallet: string,
    body?: unknown
  ) => {
    const response = await fetch(`${url}/chain${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-wallet': wallet },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return {
      status: response.status,
      body: (await response.json()) as Record<string, any>
    };
  };

  describe('POST /chain/submit', () => {
    const signatures = [{ role: 0, key_type: 1, sig: SIG_A }];

    it('passes the given tx_id on, in either form', async () => {
      expect(
        (await call('POST', '/submit', ANCHOR, { tx_id: TX, signed: '0xabcd' }))
          .status
      ).toBe(200);
      expect(mockGateway.submit).toHaveBeenLastCalledWith({
        signed: '0xabcd',
        txId: TX
      });
      const answer = await call('POST', '/submit', ANCHOR, {
        tx_id: TX,
        unsigned: '0x0102',
        signatures
      });
      expect(answer).toEqual({
        status: 200,
        body: { txId: TX, accepted: true, outcome: 'accepted' }
      });
      expect(mockGateway.submit).toHaveBeenLastCalledWith({
        unsigned: '0x0102',
        signatures: [{ role: 0, keyType: 1, sig: SIG_A }],
        txId: TX
      });
    });

    it('answers 400 naming tx_id, and sends nothing, without it', async () => {
      for (const body of [
        { signed: '0xabcd' },
        { unsigned: '0x0102', signatures },
        { tx_id: '0x12', signed: '0xabcd' }
      ]) {
        const answer = await call('POST', '/submit', ANCHOR, body);
        expect(answer.status).toBe(400);
        expect(answer.body.error).toContain('tx_id');
      }
      expect(mockGateway.submit).not.toHaveBeenCalled();
    });

    it('answers an unknown outcome with the txId, apart from a refusal', async () => {
      const unknown = new ChainGatewayError(
        `/v1/submit: the outcome is unknown (timeout): ask getTx for ${TX}`,
        null,
        'outcome_unknown',
        '/v1/submit'
      );
      unknown.txId = TX;
      mockGateway.submit.mockRejectedValueOnce(unknown);
      const answer = await call('POST', '/submit', ANCHOR, {
        tx_id: TX,
        signed: '0xabcd'
      });
      expect(answer.status).toBe(502);
      expect(answer.body).toEqual({
        error: expect.stringContaining(TX),
        code: 'CHAIN_OUTCOME_UNKNOWN',
        tx_id: TX,
        outcome: 'unknown'
      });
      mockGateway.submit.mockRejectedValueOnce(
        new ChainGatewayError('no', 422, 'inadmissible', '/v1/submit')
      );
      const refused = await call('POST', '/submit', ANCHOR, {
        tx_id: TX,
        signed: '0xabcd'
      });
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({
        code: 'CHAIN_REFUSED',
        tx_id: TX,
        outcome: 'refused'
      });
    });
  });

  describe('every route that returns an operation', () => {
    const pendingBody = {
      tx_id: TX,
      op_type: 'IDENTITY_JOIN',
      principal: null,
      unsigned: '0x0102',
      typed_data: {
        domain: {},
        primaryType: 'IdentityJoin',
        types: {},
        message: {}
      },
      expires_at: 2_000_000,
      required: [
        { role: 0, key_type: 1, signer: ANCHOR },
        { role: 4, key_type: 1, signer: JOINER }
      ],
      signatures: [{ role: 0, key_type: 1, sig: SIG_A }]
    };
    const routes: {
      name: string;
      method: string;
      path: string;
      body?: unknown;
      mock: jest.Mock;
      pick: (body: Record<string, any>) => Record<string, any>;
    }[] = [
      {
        name: 'GET /pending',
        method: 'GET',
        path: '/pending',
        mock: mockService.awaiting,
        pick: (body) => body.data[0]
      },
      {
        name: 'GET /pending/:tx_id',
        method: 'GET',
        path: `/pending/${TX}`,
        mock: mockService.get,
        pick: (body) => body
      },
      {
        name: 'POST /pending',
        method: 'POST',
        path: '/pending',
        body: pendingBody,
        mock: mockService.createPending,
        pick: (body) => body
      },
      {
        name: 'POST /pending/:tx_id/signatures',
        method: 'POST',
        path: `/pending/${TX}/signatures`,
        body: { role: 4, key_type: 1, sig: SIG_B },
        mock: mockService.addSignature,
        pick: (body) => body
      },
      {
        name: 'POST /pending/:tx_id/retry',
        method: 'POST',
        path: `/pending/${TX}/retry`,
        body: {},
        mock: mockService.retry,
        pick: (body) => body
      },
      {
        name: 'DELETE /pending/:tx_id',
        method: 'DELETE',
        path: `/pending/${TX}`,
        mock: mockService.cancel,
        pick: (body) => body
      }
    ];
    const sigsSeenBy = async (
      route: (typeof routes)[number],
      status: PendingStatus,
      wallet: string
    ) => {
      const held = op(status);
      route.mock.mockResolvedValue(
        route.path === '/pending' && route.method === 'GET' ? [held] : held
      );
      const answer = await call(route.method, route.path, wallet, route.body);
      expect(answer.status).toBeLessThan(300);
      const shown = route.pick(answer.body);
      expect(shown.signers.map((it: { signed: boolean }) => it.signed)).toEqual(
        [true, true]
      );
      return shown.signers.map((it: { sig: string | null }) => it.sig);
    };

    it.each(routes.map((it) => [it.name, it] as const))(
      '%s shows no signature to anyone, its signers included, whatever its status',
      async (_name, route) => {
        const joiner = JOINER.toUpperCase().replace('0X', '0x');
        for (const wallet of [STRANGER, ANCHOR, joiner]) {
          for (const status of [
            'PENDING',
            'CANCELLED',
            'SUBMITTED',
            'FAILED'
          ] as const) {
            expect(await sigsSeenBy(route, status, wallet)).toEqual([
              null,
              null
            ]);
          }
        }
      }
    );
  });

  it("doesn't give the joining wallet the identity wallet's signature", async () => {
    const held = op('PENDING');
    mockService.get.mockResolvedValue({
      ...held,
      signers: [
        held.signers[0],
        { ...held.signers[1], sig: null, signed_at: null }
      ]
    });
    const answer = await call('GET', `/pending/${TX}`, JOINER);
    expect(answer.body.signers).toEqual([
      { role: 0, key_type: 1, signer: ANCHOR, signed: true, sig: null },
      { role: 4, key_type: 1, signer: JOINER, signed: false, sig: null }
    ]);
    expect(JSON.stringify(answer.body)).not.toContain(SIG_A.slice(2));
  });

  it('shows a pending operation past its expiry as EXPIRED', async () => {
    const past = Date.now() - 1;
    mockService.get.mockResolvedValueOnce({
      ...op('PENDING'),
      expires_at: past
    });
    expect((await call('GET', `/pending/${TX}`, ANCHOR)).body.status).toBe(
      'EXPIRED'
    );
    mockService.get.mockResolvedValueOnce({
      ...op('SUBMITTED'),
      expires_at: past
    });
    expect((await call('GET', `/pending/${TX}`, ANCHOR)).body.status).toBe(
      'SUBMITTED'
    );
    mockService.get.mockResolvedValueOnce(op('PENDING'));
    expect((await call('GET', `/pending/${TX}`, ANCHOR)).body.status).toBe(
      'PENDING'
    );
  });

  describe('GET /chain/pending/:tx_id', () => {
    it('asks the relay as the signed-in wallet, and answers a party its join', async () => {
      mockService.get.mockResolvedValueOnce(op('PENDING'));
      const answer = await call('GET', `/pending/${TX}`, JOINER);
      expect(answer.status).toBe(200);
      expect(answer.body.tx_id).toBe(TX);
      expect(mockService.get).toHaveBeenCalledWith(TX, JOINER);
    });

    it('answers 404 to a wallet that is not a party, as to a join that does not exist', async () => {
      mockService.get.mockRejectedValueOnce(
        new NotFoundException(`No pending operation ${TX}`)
      );
      const answer = await call('GET', `/pending/${TX}`, STRANGER);
      expect(answer.status).toBe(404);
      expect(JSON.stringify(answer.body)).not.toContain(ANCHOR.slice(2));
      expect(mockService.get).toHaveBeenCalledWith(TX, STRANGER);
    });

    it('still answers 401 without signing in, before asking the relay', async () => {
      const answer = await call('GET', `/pending/${TX}`, '');
      expect(answer.status).toBe(401);
      expect(mockService.get).not.toHaveBeenCalled();
    });
  });

  it('lists waiting joins with what the joining wallet signs', async () => {
    mockService.awaiting.mockResolvedValueOnce([op('PENDING')]);
    const listed = (await call('GET', '/pending', JOINER)).body.data[0];
    expect(listed.tx_id).toBe(TX);
    expect(listed.unsigned).toBe('0x0102');
    expect(listed.typed_data).toEqual({ primaryType: 'IdentityJoin' });
  });

  it('says final once nothing about the join will change', async () => {
    const finalOf = async (held: PendingOperation) => {
      mockService.get.mockResolvedValueOnce(held);
      return (await call('GET', `/pending/${TX}`, ANCHOR)).body.final;
    };
    const sent = (tx: unknown) => ({
      ...op('SUBMITTED'),
      result_json: JSON.stringify({ txId: TX, outcome: 'accepted', tx })
    });
    expect(await finalOf(op('PENDING'))).toBe(false);
    expect(await finalOf(op('SUBMITTED'))).toBe(false);
    expect(await finalOf(sent({ txId: TX, status: 'pending' }))).toBe(false);
    expect(await finalOf(sent({ txId: TX, status: 'in_block' }))).toBe(false);
    expect(await finalOf(sent({ txId: TX, status: 'final' }))).toBe(true);
    expect(await finalOf(op('FAILED'))).toBe(true);
    expect(await finalOf(op('CANCELLED'))).toBe(true);
    expect(
      await finalOf({ ...op('PENDING'), expires_at: Date.now() - 1 })
    ).toBe(true);
  });

  describe('joins other wallets of the identity also sign', () => {
    const wallets = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0')
      );
    const sigs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        role: i < 2 ? i * 4 : 2,
        key_type: 1,
        sig: '0x' + (i + 1).toString(16).padStart(2, '0').repeat(65)
      }));
    const pendingWith = (others: number) => ({
      tx_id: TX,
      op_type: 'IDENTITY_JOIN',
      principal: null,
      unsigned: '0x0102',
      typed_data: {
        domain: {},
        primaryType: 'IdentityJoin',
        types: {},
        message: {}
      },
      expires_at: 2_000_000,
      required: [
        { role: 0, key_type: 1, signer: ANCHOR },
        { role: 4, key_type: 1, signer: JOINER },
        ...wallets(others).map((signer) => ({ role: 2, key_type: 1, signer }))
      ],
      signatures: [{ role: 0, key_type: 1, sig: SIG_A }]
    });
    /** A held join with two other wallets, as the relay stores them. */
    const cosigned = (): PendingOperation => {
      const held = op('PENDING');
      const [first, second] = wallets(2);
      return {
        ...held,
        signers: [
          ...held.signers,
          { role: 100, key_type: 1, signer: first, sig: null, signed_at: null },
          {
            role: 101,
            key_type: 1,
            signer: second,
            sig: SIG_A,
            signed_at: 3_000
          }
        ]
      };
    };

    it('holds a join listing 16 signers, entry 0, the joining wallet and 14 others, and refuses 17', async () => {
      mockService.createPending.mockResolvedValue(op('PENDING'));
      expect(
        (await call('POST', '/pending', ANCHOR, pendingWith(14))).status
      ).toBe(201);
      const input = mockService.createPending.mock.calls[0][0];
      expect(input.required).toHaveLength(16);
      expect(input.required[15]).toEqual({
        role: 2,
        keyType: 1,
        signer: wallets(14)[13]
      });
      const refused = await call('POST', '/pending', ANCHOR, pendingWith(15));
      expect(refused.status).toBe(400);
      expect(mockService.createPending).toHaveBeenCalledTimes(1);
    });

    it('sends 16 signatures as given, and refuses 17 before sending', async () => {
      const sent = await call('POST', '/submit', ANCHOR, {
        tx_id: TX,
        unsigned: '0x0102',
        signatures: sigs(16)
      });
      expect(sent.status).toBe(200);
      expect(mockGateway.submit).toHaveBeenCalledWith({
        unsigned: '0x0102',
        signatures: sigs(16).map((it) => ({
          role: it.role,
          keyType: it.key_type,
          sig: it.sig
        })),
        txId: TX
      });
      const refused = await call('POST', '/submit', ANCHOR, {
        tx_id: TX,
        unsigned: '0x0102',
        signatures: sigs(17)
      });
      expect(refused.status).toBe(400);
      expect(mockGateway.submit).toHaveBeenCalledTimes(1);
    });

    it('shows each other wallet in role 2, in its order, and never how the relay stores it', async () => {
      mockService.get.mockResolvedValueOnce(cosigned());
      const answer = await call('GET', `/pending/${TX}`, JOINER);
      const [first, second] = wallets(2);
      expect(answer.body.signers).toEqual([
        { role: 0, key_type: 1, signer: ANCHOR, signed: true, sig: null },
        { role: 4, key_type: 1, signer: JOINER, signed: true, sig: null },
        { role: 2, key_type: 1, signer: first, signed: false, sig: null },
        { role: 2, key_type: 1, signer: second, signed: true, sig: null }
      ]);
      expect(JSON.stringify(answer.body)).not.toMatch(/"role":1\d\d/);
      mockService.awaiting.mockResolvedValueOnce([cosigned()]);
      const listed = (await call('GET', '/pending', first)).body.data[0];
      expect(listed.signers.map((it: { role: number }) => it.role)).toEqual([
        0, 4, 2, 2
      ]);
    });

    it('passes on what the relay says about a join that will wait, and nothing when it says nothing', async () => {
      const notice =
        'This join has 1 of the 2 signatures from long-standing wallets it needs to apply at once, so the 6529 Network holds it for 7 days after it takes it. Any long-standing wallet of your identity can cancel it until then.';
      mockService.createPending.mockResolvedValueOnce({
        ...op('PENDING'),
        notice
      });
      const held = await call('POST', '/pending', ANCHOR, pendingWith(0));
      expect(held.status).toBe(201);
      expect(held.body.notice).toBe(notice);
      mockService.createPending.mockResolvedValueOnce(op('PENDING'));
      const plain = await call('POST', '/pending', ANCHOR, pendingWith(0));
      expect(plain.body).not.toHaveProperty('notice');
    });
  });
});
