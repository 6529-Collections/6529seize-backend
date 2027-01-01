import {
  concat,
  keccak256,
  toBeHex,
  toUtf8Bytes,
  Wallet,
  zeroPadValue
} from 'ethers';
import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import {
  ChainPendingOperationsDb,
  PendingOperation,
  PendingStatus
} from './chain-pending-operations.db';
import {
  ChainRelayService,
  joinTermsOf,
  PendingOperationInput,
  submitFailure,
  typedDataDigest,
  walletSignerOf
} from './chain-relay.service';
import { join, JOIN_PRINCIPAL } from './identity-join.fixtures';

const ANCHOR = new Wallet('0x' + '11'.repeat(32));
const JOINER = new Wallet('0x' + '22'.repeat(32));
const STRANGER = new Wallet('0x' + '33'.repeat(32));
const START = 1_000_000;
const EXPIRES = START + 3_600_000;
/** The join every test holds: the anchor's identity, the joiner joining it. */
const JOIN = join({
  signer: ANCHOR.address,
  joiner: JOINER.address,
  expiresAt: EXPIRES
});
const TX = JOIN.txId;
const OTHER_TX = '0x' + 'cd'.repeat(32);
const sign = JOIN.sign;
const addr = (wallet: Wallet) => wallet.address.toLowerCase();
const joinerSignature = () => ({ role: 4, keyType: 1, sig: sign(JOINER) });

/**
 * The relay's tables in memory. Transactions run one at a time, as the row
 * lock a real one takes on the operation would make them. `onFind` runs
 * after each read, to land another request at that point.
 */
class FakeDb {
  ops = new Map<string, PendingOperation>();
  onFind: (() => void) | null = null;
  private lock: Promise<unknown> = Promise.resolve();

  /** What each transaction did, in order, for tests of their order. */
  calls: string[] = [];
  async executeNativeQueriesInTransaction<T>(
    fn: (c: unknown) => Promise<T>,
    options?: { isolationLevel?: string }
  ): Promise<T> {
    if (options?.isolationLevel) this.calls.push(options.isolationLevel);
    const run = this.lock.then(async () => {
      const undo = new Map<string, PendingOperation | undefined>();
      try {
        return await fn({ undo });
      } catch (error) {
        // A failed transaction's writes are rolled back, as MySQL does.
        for (const [txId, op] of Array.from(undo.entries())) {
          if (op) this.ops.set(txId, op);
          else this.ops.delete(txId);
        }
        throw error;
      }
    });
    this.lock = run.catch(() => undefined);
    return run;
  }
  async find(txId: string) {
    const op = this.ops.get(txId);
    this.onFind?.();
    return op ? { ...op, signers: op.signers.map((it) => ({ ...it })) } : null;
  }
  /** Keeps a row's value before a transaction's first write to it. */
  private touched(txId: string, conn: unknown) {
    const undo = (conn as { undo?: Map<string, unknown> } | undefined)?.undo;
    if (undo && !undo.has(txId)) undo.set(txId, this.ops.get(txId));
  }
  async insert(op: PendingOperation, conn?: unknown) {
    this.touched(op.tx_id, conn);
    if (this.ops.has(op.tx_id)) {
      throw Object.assign(new Error('Duplicate entry'), {
        code: 'ER_DUP_ENTRY'
      });
    }
    this.ops.set(op.tx_id, op);
  }
  async setSignature(
    txId: string,
    role: number,
    sig: string,
    now: number,
    conn?: unknown
  ) {
    this.touched(txId, conn);
    const op = this.ops.get(txId)!;
    this.ops.set(txId, {
      ...op,
      signers: op.signers.map((it) =>
        it.role === role ? { ...it, sig, signed_at: now } : it
      )
    });
  }
  async clearSignatures(txId: string, conn?: unknown) {
    this.touched(txId, conn);
    const op = this.ops.get(txId)!;
    this.ops.set(txId, {
      ...op,
      signers: op.signers.map((it) => ({ ...it, sig: null }))
    });
  }
  async setStatus(
    txId: string,
    change: {
      from: PendingStatus;
      to: PendingStatus;
      ifOutcome?: string;
      ifCheckedAt?: number | null;
    },
    fields: { result_json?: string | null; last_error?: string | null },
    now: number,
    conn?: unknown
  ) {
    const op = this.ops.get(txId);
    if (!op || op.status !== change.from) return false;
    this.touched(txId, conn);
    if (
      change.ifOutcome &&
      JSON.parse(op.result_json ?? 'null')?.outcome !== change.ifOutcome
    ) {
      return false;
    }
    if (change.ifCheckedAt !== undefined) {
      // As MySQL compares json_extract(result_json, '$.checkedAt') <=> it:
      // a missing key is SQL NULL, a JSON null is a value, not NULL.
      const result = JSON.parse(op.result_json ?? 'null');
      const stored =
        result && 'checkedAt' in result ? result.checkedAt : undefined;
      const same =
        change.ifCheckedAt === null
          ? stored === undefined
          : stored === change.ifCheckedAt;
      if (!same) return false;
    }
    this.ops.set(txId, {
      ...op,
      status: change.to,
      result_json: fields.result_json ?? null,
      last_error: fields.last_error ?? null,
      updated_at: now
    });
    return true;
  }
  /** Runs once a post takes a wallet's lock, as if another post committed. */
  onLock: (() => void) | null = null;
  async lockHeldBy(wallet: string) {
    this.calls.push(`lock ${wallet}`);
    this.onLock?.();
  }
  async countOpenCreatedBy(wallet: string, now: number) {
    this.calls.push(`count ${wallet}`);
    return Array.from(this.ops.values()).filter(
      (op) =>
        op.created_by === wallet &&
        op.status === 'PENDING' &&
        op.expires_at > now
    ).length;
  }
  /**
   * As the query: expiring after `expiresAfter`, and sent, whatever the
   * chain made of it, or failed with the chain's tx stored.
   */
  async sentUnexpired(
    createdBy: string,
    principal: string,
    exceptTxId: string,
    expiresAfter: number
  ) {
    this.calls.push(`sent ${createdBy}`);
    return Array.from(this.ops.values())
      .filter(
        (op) =>
          op.created_by === createdBy &&
          op.principal === principal &&
          op.tx_id !== exceptTxId &&
          (op.status === 'SUBMITTED' ||
            (op.status === 'FAILED' &&
              JSON.parse(op.result_json ?? 'null')?.tx !== undefined)) &&
          op.expires_at > expiresAfter
      )
      .map((op) => ({ ...op, signers: op.signers.map((it) => ({ ...it })) }));
  }
  async awaiting(wallet: string, now: number) {
    return Array.from(this.ops.values())
      .filter(
        (op) =>
          op.status === 'PENDING' &&
          op.expires_at > now &&
          op.signers.some((it) => it.signer === wallet && !it.sig)
      )
      .map((op) => ({
        ...op,
        signers: op.signers.map((it) => ({ ...it }))
      }));
  }
}

/** The anchor's identity, as the chain gives a wallet's. */
const IDENTITY = { principalId: JOIN_PRINCIPAL };

type Standing = 'senior' | 'probation' | 'junior';

/**
 * An identity's control as GET /v1/identities/{p}/control gives it, under
 * the identity control rule with no policy in force: its wallets with
 * their standing (senior unless given), and its pending changes, read at
 * height 50 unless given.
 */
function controlOf(
  wallets: (Wallet | [Wallet, Standing])[],
  more: Record<string, unknown> = {}
) {
  const listed = wallets.map((it) =>
    Array.isArray(it)
      ? { wallet: addr(it[0]), standing: it[1] }
      : { wallet: addr(it), standing: 'senior' as Standing }
  );
  const seniors = listed.filter((it) => it.standing === 'senior').length;
  return {
    principalId: JOIN_PRINCIPAL,
    controlRule: true,
    decides: true,
    policyInForce: false,
    tdhDay: 20_794,
    wallets: listed,
    seniors,
    atOnceSigners: seniors > 0 ? Math.floor(seniors / 2) + 1 : null,
    memberChangeDelayMs: 7 * 86_400_000,
    pending: [] as unknown[],
    lapsed: [] as unknown[],
    readHeight: 50 as number | undefined,
    ...more
  };
}

/** A pending control change the given wallet proposed. */
function pendingChange(proposer: Wallet, n: number, wallet?: string) {
  return {
    changeId: '0x' + n.toString(16).padStart(64, '0'),
    kind: 'join',
    proposer: addr(proposer),
    wallet: wallet ?? '0x' + n.toString(16).padStart(40, '0'),
    policyMembers: null,
    dueMs: START + 7 * 86_400_000
  };
}

function setup() {
  const db = new FakeDb();
  const gateway = {
    submit: jest.fn(async (_request: unknown) => ({
      txId: TX,
      accepted: true
    })),
    getTx: jest.fn(async (_txId: string): Promise<unknown> => {
      throw notHeld();
    }),
    getOps: jest.fn(
      async (): Promise<unknown> => ({ maxValidityMs: 86_400_000 })
    ),
    getIdentityByWallet: jest.fn(
      async (wallet: string): Promise<unknown> =>
        wallet === addr(ANCHOR) ? IDENTITY : null
    ),
    // By default the anchor is the identity's one long-standing wallet: a
    // join it signs alone applies at once, as every join did before.
    getIdentityControl: jest.fn(
      async (principal: string): Promise<unknown> =>
        principal === JOIN_PRINCIPAL ? controlOf([ANCHOR]) : null
    ),
    getWalletRules: jest.fn(async (_wallet: string): Promise<unknown> => null)
  };
  let now = START;
  const service = new ChainRelayService(
    gateway as never,
    db as unknown as ChainPendingOperationsDb,
    () => now,
    { chainCheckMs: 50, gatewayReadMs: 50 }
  );
  return {
    db,
    gateway,
    service,
    tick: (ms: number) => {
      now += ms;
    }
  };
}

function joinInput(
  signatures = [{ role: 0, keyType: 1, sig: sign(ANCHOR) }]
): PendingOperationInput {
  return {
    txId: TX,
    opType: 'IDENTITY_JOIN',
    principal: JOIN_PRINCIPAL,
    unsigned: '0x0102',
    typedData: JOIN.typedData,
    expiresAt: EXPIRES,
    required: [
      { role: 0, keyType: 1, signer: ANCHOR.address },
      { role: 4, keyType: 1, signer: JOINER.address }
    ],
    signatures
  };
}

const bothSigned = () =>
  joinInput([
    { role: 0, keyType: 1, sig: sign(ANCHOR) },
    { role: 4, keyType: 1, sig: sign(JOINER) }
  ]);

/** The client's outcome_unknown, as it throws it after a 504. */
function outcomeUnknown(txId = TX) {
  const error = new ChainGatewayError(
    `/v1/submit: the outcome is unknown (http_504): ask getTx for ${txId}`,
    504,
    'outcome_unknown',
    '/v1/submit'
  );
  error.txId = txId;
  return error;
}

/** The client's not_held, with the chain time of the read when given. */
function notHeld(readTime?: number) {
  const error = new ChainGatewayError(
    "/v1/tx: not_held: neither a block on this node's chain nor its pool holds that transaction",
    404,
    'not_held',
    '/v1/tx'
  );
  if (readTime !== undefined) {
    error.read = {
      at: 'head',
      height: 40,
      root: '0x' + '00'.repeat(32),
      slot: 40,
      time: readTime,
      finalizedHeight: 38,
      headHeight: 40,
      network: '0x' + '65'.repeat(32)
    };
  }
  return error;
}

/** Another join the anchor's wallet proposes, to the n-th joining wallet. */
function otherJoin(n: number) {
  const joiner = new Wallet('0x' + (40 + n).toString(16).repeat(32));
  const held = join({
    signer: ANCHOR.address,
    joiner: joiner.address,
    expiresAt: EXPIRES
  });
  return {
    ...joinInput([{ role: 0, keyType: 1, sig: held.sign(ANCHOR) }]),
    txId: held.txId,
    typedData: held.typedData,
    required: [
      { role: 0, keyType: 1, signer: ANCHOR.address },
      { role: 4, keyType: 1, signer: joiner.address }
    ]
  };
}

const resultOf = (op: PendingOperation) => JSON.parse(op.result_json!);

/**
 * The id the chain gives the control change a join of this txId proposes:
 * ObjectId(txId, 0, IDENTITY_JOIN), worked out here from the spec, not by
 * the relay's code.
 */
function changeIdOf(txId: string): string {
  const word = (n: number) => zeroPadValue(toBeHex(n), 32);
  return keccak256(
    concat([
      keccak256(toUtf8Bytes('6529.ObjectId.v1')),
      zeroPadValue(txId, 32),
      word(0),
      word(0x010f)
    ])
  );
}

describe('typedDataDigest', () => {
  it('is the EIP-712 digest a wallet signs', () => {
    expect(typedDataDigest(JOIN.typedData)).toBe(TX);
    expect(
      typedDataDigest(
        join({ signer: ANCHOR.address, joiner: JOINER.address, expiresAt: 1 })
          .typedData
      )
    ).not.toBe(TX);
    expect(typedDataDigest({ ...JOIN.typedData, types: {} })).toBeNull();
    // A primaryType that isn't the struct the types sign.
    expect(
      typedDataDigest({ ...JOIN.typedData, primaryType: 'TxHeader' })
    ).toBeNull();
    const wrapped = {
      ...JOIN.typedData,
      types: {
        ...JOIN.typedData.types,
        Wrapper: [{ name: 'inner', type: 'IdentityJoin' }]
      },
      message: { ...JOIN.typedData.message, inner: JOIN.typedData.message }
    };
    expect(typedDataDigest(wrapped)).toBeNull();
  });
});

describe('walletSignerOf', () => {
  it('recovers the wallet that signed the digest', () => {
    expect(walletSignerOf(TX, sign(JOINER))).toBe(addr(JOINER));
    expect(walletSignerOf(TX, '0x' + '00'.repeat(65))).toBeNull();
  });
});

describe('joinTermsOf', () => {
  it('reads what an identity join signs, as the node drafts it', () => {
    expect(joinTermsOf(JOIN.typedData)).toEqual({
      principal: JOIN_PRINCIPAL,
      signer: addr(ANCHOR),
      joiner: addr(JOINER),
      notBefore: EXPIRES - 3_660_000,
      expiresAt: EXPIRES
    });
  });

  it('reads no join from anything else', () => {
    const typed = JOIN.typedData;
    const header = (typed.message as { header: Record<string, unknown> })
      .header;
    const withHeader = (changes: Record<string, unknown>) => ({
      ...typed,
      message: { ...typed.message, header: { ...header, ...changes } }
    });
    for (const other of [
      { ...typed, primaryType: 'BalanceTransfer' },
      {
        ...typed,
        types: {
          ...typed.types,
          IdentityJoinBody: [{ name: 'wallet', type: 'bytes32' }]
        }
      },
      withHeader({ keyType: 2 }),
      withHeader({ keyId: '0x' + '11'.repeat(32) }),
      withHeader({ principal: '0x' + '00'.repeat(32) }),
      withHeader({ expiresAt: 'soon' })
    ]) {
      expect(joinTermsOf(other)).toBeNull();
    }
  });
});

describe('ChainRelayService pending operations', () => {
  it('holds a join until the joining wallet signs, then relays it with its txId', async () => {
    const { service, gateway } = setup();
    const created = await service.createPending(joinInput(), ANCHOR.address);
    expect(created).toMatchObject({
      status: 'PENDING',
      op_type: 'IDENTITY_JOIN',
      principal: JOIN_PRINCIPAL,
      expires_at: EXPIRES
    });
    expect(created.signers.map((it) => [it.role, !!it.sig])).toEqual([
      [0, true],
      [4, false]
    ]);
    expect(gateway.submit).not.toHaveBeenCalled();
    expect(
      (await service.awaiting(JOINER.address)).map((it) => it.tx_id)
    ).toEqual([TX]);
    expect(await service.awaiting(ANCHOR.address)).toEqual([]);

    const done = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(done.status).toBe('SUBMITTED');
    expect(resultOf(done)).toEqual({
      txId: TX,
      accepted: true,
      outcome: 'accepted'
    });
    expect(done.last_error).toBeNull();
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    expect(gateway.submit).toHaveBeenCalledWith({
      unsigned: '0x0102',
      signatures: [
        { role: 0, keyType: 1, sig: sign(ANCHOR) },
        { role: 4, keyType: 1, sig: sign(JOINER) }
      ],
      txId: TX
    });
    expect(await service.awaiting(JOINER.address)).toEqual([]);
  });

  it.each([271, '271'])(
    'relays join code %p with both signers in reverse order',
    async (opType) => {
      const { service, gateway } = setup();
      const input = bothSigned();
      const op = await service.createPending(
        { ...input, opType, required: [...input.required].reverse() },
        ANCHOR.address
      );
      expect(op.status).toBe('SUBMITTED');
      expect(op.op_type).toBe('IDENTITY_JOIN');
      expect(gateway.submit).toHaveBeenCalledTimes(1);
      expect(gateway.submit.mock.calls[0][0]).toMatchObject({ txId: TX });
    }
  );

  it('holds only identity joins', async () => {
    const { service, db } = setup();
    for (const opType of ['BALANCE_TRANSFER', 0x0201, 'IDENTITY_REMOVE']) {
      await expect(
        service.createPending({ ...joinInput(), opType }, ANCHOR.address)
      ).rejects.toThrow('Only identity joins');
    }
    // Typed data of another operation, whatever op_type says.
    const {
      IdentityJoin: _join,
      IdentityJoinBody,
      ...types
    } = JOIN.typedData.types;
    const typedData = {
      ...JOIN.typedData,
      primaryType: 'IdentityRemove',
      types: {
        ...types,
        IdentityRemove: [
          { name: 'header', type: 'TxHeader' },
          { name: 'body', type: 'IdentityRemoveBody' }
        ],
        IdentityRemoveBody: IdentityJoinBody
      }
    };
    expect(typedDataDigest(typedData)).toMatch(/^0x[0-9a-f]{64}$/);
    await expect(
      service.createPending(
        { ...joinInput(), typedData, txId: typedDataDigest(typedData)! },
        ANCHOR.address
      )
    ).rejects.toThrow("typed_data is not an identity join's");
    expect(db.ops.size).toBe(0);
  });

  it('holds a join only as its typed data says: its signers, principal and expiry', async () => {
    const { service, db } = setup();
    const refused = (input: PendingOperationInput, wallet = ANCHOR.address) =>
      expect(service.createPending(input, wallet)).rejects.toBeInstanceOf(
        BadRequestException
      );
    // Another joining wallet than the typed data's: it never shows in that
    // wallet's list.
    await refused({
      ...joinInput(),
      required: [
        { role: 0, keyType: 1, signer: ANCHOR.address },
        { role: 4, keyType: 1, signer: STRANGER.address }
      ]
    });
    // The roles swapped, a third signer, or the joiner alone.
    await refused({
      ...joinInput(),
      required: [
        { role: 0, keyType: 1, signer: JOINER.address },
        { role: 4, keyType: 1, signer: ANCHOR.address }
      ]
    });
    await refused({
      ...joinInput(),
      required: [
        ...joinInput().required,
        { role: 1, keyType: 1, signer: STRANGER.address }
      ]
    });
    await refused({
      ...joinInput(),
      required: [{ role: 4, keyType: 1, signer: JOINER.address }]
    });
    const [identitySigner] = joinInput().required;
    await refused({
      ...joinInput(),
      required: [identitySigner!, identitySigner!]
    });
    await refused({ ...joinInput(), principal: '0x' + 'ee'.repeat(32) });
    await refused({ ...joinInput(), principal: null });
    await refused({ ...joinInput(), expiresAt: EXPIRES + 1 });
    expect(db.ops.size).toBe(0);
    // A stranger signing a join that names it nowhere.
    await expect(
      service.createPending(
        joinInput([{ role: 0, keyType: 1, sig: sign(STRANGER) }]),
        STRANGER.address
      )
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a signature by another wallet', async () => {
    const { service } = setup();
    await expect(
      service.createPending(
        joinInput([{ role: 0, keyType: 1, sig: sign(STRANGER) }]),
        ANCHOR.address
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    await service.createPending(joinInput(), ANCHOR.address);
    await expect(
      service.addSignature(
        TX,
        { role: 4, keyType: 1, sig: sign(STRANGER) },
        JOINER.address
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.addSignature(TX, joinerSignature(), STRANGER.address)
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("takes a join only from the identity's wallet, signed", async () => {
    const { service, gateway, db } = setup();
    for (const wallet of [STRANGER, JOINER]) {
      await expect(
        service.createPending(joinInput(), wallet.address)
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    // The joining wallet holding it first, with its own signature: 403,
    // and nothing is read or held.
    await expect(
      service.createPending(joinInput([joinerSignature()]), JOINER.address)
    ).rejects.toThrow("Only the identity's wallet (role 0) holds a join");
    expect(gateway.getIdentityByWallet).not.toHaveBeenCalled();
    expect(db.ops.size).toBe(0);
    await expect(
      service.createPending(joinInput([joinerSignature()]), ANCHOR.address)
    ).rejects.toThrow('Sign the operation before sharing it');
  });

  it('refuses expired, malformed and oversized input', async () => {
    const { service } = setup();
    const late = join({
      signer: ANCHOR.address,
      joiner: JOINER.address,
      expiresAt: START + 8 * 24 * 3_600_000
    });
    const past = join({
      signer: ANCHOR.address,
      joiner: JOINER.address,
      expiresAt: START - 1
    });
    for (const input of [
      {
        ...joinInput(),
        txId: late.txId,
        typedData: late.typedData,
        expiresAt: START + 8 * 24 * 3_600_000
      },
      {
        ...joinInput(),
        txId: past.txId,
        typedData: past.typedData,
        expiresAt: START - 1
      },
      { ...joinInput(), txId: '0x12' },
      { ...joinInput(), typedData: late.typedData },
      { ...joinInput(), unsigned: '0xabc' }
    ]) {
      await expect(
        service.createPending(input, ANCHOR.address)
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('holds two first posts of one join at once as one join', async () => {
    const { service, gateway, db } = setup();
    // The second post finds no row, as the first one's insert lands: its
    // own insert then loses on the key, and it adds what it has instead.
    await service.createPending(joinInput(), ANCHOR.address);
    const find = db.find.bind(db);
    db.find = jest
      .fn()
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => null)
      .mockImplementation(find);
    const op = await service.createPending(bothSigned(), ANCHOR.address);
    expect(op.status).toBe('SUBMITTED');
    expect(db.ops.size).toBe(1);
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('tries a lost insert once more, and nothing else', async () => {
    const { service, db } = setup();
    db.insert = jest.fn(async () => {
      throw Object.assign(new Error('Deadlock found'), {
        code: 'ER_LOCK_DEADLOCK'
      });
    });
    await expect(
      service.createPending(joinInput(), ANCHOR.address)
    ).rejects.toThrow('Deadlock found');
    expect(db.insert).toHaveBeenCalledTimes(2);
    db.insert = jest.fn(async () => {
      throw Object.assign(new Error('bad sql'), { code: 'ER_PARSE_ERROR' });
    });
    await expect(
      service.createPending(joinInput(), ANCHOR.address)
    ).rejects.toThrow('bad sql');
    expect(db.insert).toHaveBeenCalledTimes(1);
  });

  it('keeps a complete operation pending while the chain is unreachable', async () => {
    const { service, gateway } = setup();
    gateway.submit.mockRejectedValueOnce(
      new ChainGatewayError('busy', 503, 'busy', '/v1/submit')
    );
    const op = await service.createPending(bothSigned(), ANCHOR.address);
    expect(op.status).toBe('PENDING');
    expect(op.last_error).toContain('busy');
    expect(op.result_json).toBeNull();
    const retried = await service.retry(TX, JOINER.address);
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('keeps it pending when the request never reached the node, or the gateway refused this backend', async () => {
    const unauthorized = new ChainGatewayError(
      'bad key',
      401,
      'unauthorized',
      '/v1/submit'
    );
    unauthorized.txId = TX;
    for (const error of [
      new ChainGatewayError(
        'CHAIN_GATEWAY_URL is not set',
        null,
        'not_configured',
        ''
      ),
      new ChainGatewayError('Not a transaction id: x', null, 'bad_request', ''),
      unauthorized
    ]) {
      const { service, gateway } = setup();
      gateway.submit.mockRejectedValueOnce(error);
      const op = await service.createPending(bothSigned(), ANCHOR.address);
      expect(op.status).toBe('PENDING');
      expect(op.result_json).toBeNull();
      expect((await service.retry(TX, ANCHOR.address)).status).toBe(
        'SUBMITTED'
      );
    }
  });

  it('marks an operation the chain refuses as failed', async () => {
    for (const error of [
      new ChainGatewayError(
        '0x2101 ADDRESS_BOUND, detail 0',
        422,
        'inadmissible',
        '/v1/submit'
      ),
      new ChainGatewayError('malformed', 400, 'bad_request', '/v1/submit')
    ]) {
      const { service, gateway } = setup();
      gateway.submit.mockRejectedValueOnce(error);
      const op = await service.createPending(bothSigned(), ANCHOR.address);
      expect(op.status).toBe('FAILED');
      expect(op.last_error).toBe(error.message);
      expect(resultOf(op)).toEqual({
        txId: TX,
        outcome: 'refused',
        code: error.code
      });
      await expect(service.retry(TX, ANCHOR.address)).rejects.toThrow(
        'The operation is failed'
      );
    }
  });

  it('never sends a join again once its outcome is unknown', async () => {
    const { service, gateway } = setup();
    gateway.submit.mockRejectedValueOnce(outcomeUnknown());
    const op = await service.createPending(bothSigned(), ANCHOR.address);
    expect(op.status).toBe('SUBMITTED');
    expect(resultOf(op)).toEqual({ txId: TX, outcome: 'unknown' });
    expect(op.last_error).toContain(`may have taken ${TX}`);
    await expect(service.retry(TX, ANCHOR.address)).rejects.toThrow(
      'The operation is submitted'
    );
    await expect(service.cancel(TX, JOINER.address)).rejects.toThrow(
      'The operation is submitted'
    );
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('takes an answer of another transaction as an unknown outcome, naming both', async () => {
    const { service, gateway } = setup();
    const error = outcomeUnknown(OTHER_TX);
    error.message = `/v1/submit: the outcome is unknown (bad_answer): ask getTx for ${OTHER_TX}`;
    gateway.submit.mockRejectedValueOnce(error);
    const op = await service.createPending(bothSigned(), ANCHOR.address);
    expect(op.status).toBe('SUBMITTED');
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'unknown',
      nodeTxId: OTHER_TX
    });
    expect(op.last_error).toContain(`took ${OTHER_TX}, not ${TX}`);
    await expect(service.retry(TX, ANCHOR.address)).rejects.toThrow(
      'submitted'
    );
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('records the node taking it even when it cannot write that down', async () => {
    const { service, gateway, db } = setup();
    const setStatus = db.setStatus.bind(db);
    db.setStatus = jest.fn(
      async (
        txId: string,
        change: { from: PendingStatus; to: PendingStatus },
        fields: { result_json?: string | null; last_error?: string | null },
        now: number
      ) => {
        if (change.from === 'SUBMITTED' && change.to === 'SUBMITTED') {
          throw new Error('the database went away');
        }
        return setStatus(txId, change, fields, now);
      }
    );
    const op = await service.createPending(bothSigned(), ANCHOR.address);
    // Not recorded as a failed send: still the claim's unknown outcome,
    // with no error of its own, for a read to settle from the chain.
    expect(op.status).toBe('SUBMITTED');
    expect(resultOf(op)).toEqual({ txId: TX, outcome: 'unknown' });
    expect(op.last_error).toBeNull();
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    db.setStatus = setStatus;
    gateway.getTx.mockResolvedValueOnce({ txId: TX, status: 'pending' });
    const settled = await service.get(TX, ANCHOR.address);
    expect(resultOf(settled)).toMatchObject({ outcome: 'accepted' });
  });

  it('sends a complete operation once when two requests complete it at once', async () => {
    const { service, gateway } = setup();
    gateway.submit.mockRejectedValueOnce(
      new ChainGatewayError('busy', 503, 'busy', '/v1/submit')
    );
    await service.createPending(bothSigned(), ANCHOR.address);
    const both = await Promise.all([
      service.retry(TX, ANCHOR.address),
      service.retry(TX, JOINER.address).catch((e: unknown) => e)
    ]);
    expect((both[0] as PendingOperation).status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('lets a signer cancel and refuses signatures after expiry', async () => {
    const { service, tick } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    tick(3_600_001);
    await expect(
      service.addSignature(TX, joinerSignature(), JOINER.address)
    ).rejects.toThrow('expired');
    const fresh = setup();
    await fresh.service.createPending(joinInput(), ANCHOR.address);
    await expect(
      fresh.service.cancel(TX, STRANGER.address)
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect((await fresh.service.cancel(TX, JOINER.address)).status).toBe(
      'CANCELLED'
    );
  });

  it('withdraws a join once more when MySQL breaks a deadlock by rolling the cancel back', async () => {
    const { service, db } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    const clear = db.clearSignatures.bind(db);
    const deadlock = Object.assign(new Error('Deadlock found'), {
      code: 'ER_LOCK_DEADLOCK'
    });
    db.clearSignatures = jest
      .fn()
      .mockRejectedValueOnce(deadlock)
      .mockImplementation(clear);
    const op = await service.cancel(TX, ANCHOR.address);
    expect(op.status).toBe('CANCELLED');
    expect(op.signers.every((it) => it.sig === null)).toBe(true);
    expect(db.clearSignatures).toHaveBeenCalledTimes(2);
    // Any other error is not tried again, and leaves it as it was.
    const other = setup();
    await other.service.createPending(joinInput(), ANCHOR.address);
    other.db.clearSignatures = jest.fn(async () => {
      throw Object.assign(new Error('gone away'), { code: 'PROTOCOL_LOST' });
    });
    await expect(other.service.cancel(TX, ANCHOR.address)).rejects.toThrow(
      'gone away'
    );
    expect(other.db.clearSignatures).toHaveBeenCalledTimes(1);
    expect(other.db.ops.get(TX)!.status).toBe('PENDING');
  });

  it('stops a withdrawn join at once: its signatures go, and nothing more is taken or sent', async () => {
    const { service, gateway, db } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    const cancelled = await service.cancel(TX, ANCHOR.address);
    expect(cancelled.status).toBe('CANCELLED');
    // Gone from the row, not just hidden; when each signed is kept.
    expect(db.ops.get(TX)!.signers).toEqual([
      expect.objectContaining({ role: 0, sig: null, signed_at: START }),
      expect.objectContaining({ role: 4, sig: null, signed_at: null })
    ]);
    await expect(
      service.addSignature(TX, joinerSignature(), JOINER.address)
    ).rejects.toThrow('The operation is cancelled');
    await expect(
      service.createPending(bothSigned(), ANCHOR.address)
    ).rejects.toThrow('The operation is cancelled');
    await expect(service.retry(TX, ANCHOR.address)).rejects.toThrow(
      'The operation is cancelled'
    );
    await expect(service.cancel(TX, ANCHOR.address)).rejects.toThrow(
      'The operation is cancelled'
    );
    expect(db.ops.get(TX)!.signers.every((it) => it.sig === null)).toBe(true);
    expect(gateway.submit).not.toHaveBeenCalled();
    expect(await service.awaiting(JOINER.address)).toEqual([]);
  });

  it('never sends a join withdrawn while it is being completed, wherever the cancel lands', async () => {
    let points = 0;
    for (let at = 1; ; at++) {
      const { service, gateway, db } = setup();
      await service.createPending(joinInput(), ANCHOR.address);
      let reads = 0;
      let cancel: Promise<unknown> | null = null;
      // The identity's wallet withdraws the join just after the at-th read
      // of it, while the joining wallet's signature completes it.
      db.onFind = () => {
        if (++reads === at && !cancel) {
          cancel = service.cancel(TX, ANCHOR.address).then(
            () => 'cancelled',
            (e: unknown) => e
          );
        }
      };
      await service
        .addSignature(TX, joinerSignature(), JOINER.address)
        .catch((e: unknown) => e);
      if (!cancel) break;
      const cancelled = await cancel;
      db.onFind = null;
      points++;
      const op = db.ops.get(TX)!;
      if (gateway.submit.mock.calls.length) {
        // Sent: the cancel was refused and it shows as sent.
        expect(gateway.submit).toHaveBeenCalledTimes(1);
        expect(cancelled).toBeInstanceOf(BadRequestException);
        expect(op.status).toBe('SUBMITTED');
      } else {
        // Withdrawn: nothing went out and its signatures are gone.
        expect(cancelled).toBe('cancelled');
        expect(op.status).toBe('CANCELLED');
        expect(op.signers.every((it) => it.sig === null)).toBe(true);
      }
    }
    expect(points).toBeGreaterThanOrEqual(3);
  });

  it('refuses a cancel while the join is being sent, and shows it sent', async () => {
    const { service, gateway, db } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    let cancelled: unknown = null;
    gateway.submit.mockImplementationOnce(async () => {
      cancelled = await service
        .cancel(TX, ANCHOR.address)
        .catch((e: unknown) => e);
      return { txId: TX, accepted: true };
    });
    const op = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(cancelled).toBeInstanceOf(BadRequestException);
    expect((cancelled as Error).message).toBe('The operation is submitted');
    expect(op.status).toBe('SUBMITTED');
    expect(db.ops.get(TX)!.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });
});

describe('ChainRelayService holding a join: its limits and the identity check', () => {
  const statusOf = async (pending: Promise<unknown>) => {
    const error = await pending.then(
      () => null,
      (e: unknown) => e
    );
    return error instanceof CustomApiCompliantException
      ? error.getStatusCode()
      : error instanceof BadRequestException
        ? 400
        : error;
  };

  it("holds it only while the identity's wallet is a wallet of that identity", async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityByWallet.mockResolvedValueOnce(null);
    expect(
      await statusOf(service.createPending(joinInput(), ANCHOR.address))
    ).toBe(400);
    gateway.getIdentityByWallet.mockResolvedValueOnce({
      principalId: '0x' + 'ee'.repeat(32)
    });
    expect(
      await statusOf(service.createPending(joinInput(), ANCHOR.address))
    ).toBe(400);
    gateway.getIdentityByWallet.mockRejectedValueOnce(
      new ChainGatewayError('down', null, 'network', '/v1/identities')
    );
    const unavailable = await service
      .createPending(joinInput(), ANCHOR.address)
      .catch((e: unknown) => e);
    expect(unavailable).toBeInstanceOf(CustomApiCompliantException);
    expect(unavailable).toMatchObject({ code: 'CHAIN_UNAVAILABLE' });
    expect((unavailable as CustomApiCompliantException).getStatusCode()).toBe(
      503
    );
    expect(db.ops.size).toBe(0);
    const held = await service.createPending(joinInput(), ANCHOR.address);
    expect(held.status).toBe('PENDING');
    expect(gateway.getIdentityByWallet).toHaveBeenLastCalledWith(addr(ANCHOR));
  });

  it('answers 503 at once when the gateway is slow, and takes a day when its maxValidityMs is', async () => {
    const hang = () => new Promise<never>(() => undefined);
    const { service, gateway, db } = setup();
    gateway.getIdentityByWallet.mockImplementationOnce(hang);
    const started = Date.now();
    const slow = await service
      .createPending(joinInput(), ANCHOR.address)
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(slow).toBeInstanceOf(CustomApiCompliantException);
    expect((slow as CustomApiCompliantException).getStatusCode()).toBe(503);
    expect(db.ops.size).toBe(0);
    const fresh = setup();
    fresh.gateway.getOps.mockImplementationOnce(hang);
    const opsStarted = Date.now();
    expect(
      (await fresh.service.createPending(joinInput(), ANCHOR.address)).status
    ).toBe('PENDING');
    expect(Date.now() - opsStarted).toBeLessThan(2_000);
  });

  it("refuses a window longer than the chain's maxValidityMs, or a day when it can't be read", async () => {
    const { service, gateway, db } = setup();
    // The join's window, notBefore to expiresAt, is 61 minutes.
    gateway.getOps.mockResolvedValueOnce({ maxValidityMs: 3_600_000 });
    await expect(
      service.createPending(joinInput(), ANCHOR.address)
    ).rejects.toThrow("the chain's maxValidityMs");
    expect(db.ops.size).toBe(0);
    // Unreadable: a day, which this window fits.
    const fresh = setup();
    fresh.gateway.getOps.mockRejectedValueOnce(new Error('down'));
    expect(
      (await fresh.service.createPending(joinInput(), ANCHOR.address)).status
    ).toBe('PENDING');
    // Ending more than a day from now, however short its window.
    const late = join({
      signer: ANCHOR.address,
      joiner: JOINER.address,
      expiresAt: START + 25 * 3_600_000
    });
    await expect(
      setup().service.createPending(
        {
          ...joinInput([{ role: 0, keyType: 1, sig: late.sign(ANCHOR) }]),
          txId: late.txId,
          typedData: late.typedData,
          expiresAt: START + 25 * 3_600_000
        },
        ANCHOR.address
      )
    ).rejects.toThrow("the chain's maxValidityMs");
  });

  it("caps a join's bytes at a real join's size, and no other submit's", async () => {
    const { service, db } = setup();
    await expect(
      service.createPending(
        { ...joinInput(), unsigned: '0x' + '00'.repeat(4 * 1024 + 1) },
        ANCHOR.address
      )
    ).rejects.toThrow('at most 4096');
    await expect(
      service.createPending(
        {
          ...joinInput(),
          typedData: {
            ...JOIN.typedData,
            domain: { ...JOIN.typedData.domain, padding: 'x'.repeat(8_192) }
          }
        },
        ANCHOR.address
      )
    ).rejects.toThrow('typed_data is too large');
    expect(db.ops.size).toBe(0);
    expect(
      await service.submit({
        unsigned: '0x' + '00'.repeat(5 * 1024),
        signatures: [{ role: 0, keyType: 1, sig: sign(ANCHOR) }],
        txId: TX
      })
    ).toMatchObject({ outcome: 'accepted' });
  });

  it("counts a wallet's open joins under its lock, in a read committed transaction", async () => {
    const { service, db } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    expect(db.calls).toEqual([
      'READ COMMITTED',
      `lock ${addr(ANCHOR)}`,
      `count ${addr(ANCHOR)}`
    ]);
  });

  it('answers a repeat of a fifth join with its state, when the first landed while it waited', async () => {
    const { service, gateway, db } = setup();
    for (let n = 0; n < 4; n++) {
      await service.createPending(otherJoin(n), ANCHOR.address);
    }
    const fifth = otherJoin(4);
    const first = await service.createPending(fifth, ANCHOR.address);
    expect(first.status).toBe('PENDING');
    // The repeat found no row, then waited on the wallet's lock while the
    // first post committed: it now finds the join, and answers it.
    const landed = db.ops.get(fifth.txId)!;
    db.ops.delete(fifth.txId);
    db.onLock = () => {
      db.ops.set(fifth.txId, landed);
      db.onLock = null;
    };
    const repeat = await service
      .createPending(fifth, ANCHOR.address)
      .catch((e: unknown) => e);
    expect(repeat).toMatchObject({ tx_id: fifth.txId, status: 'PENDING' });
    expect(db.ops.size).toBe(5);
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it('holds at most five pending joins a wallet created', async () => {
    const { service } = setup();
    for (let n = 0; n < 5; n++) {
      await service.createPending(otherJoin(n), ANCHOR.address);
    }
    const sixth = await service
      .createPending(otherJoin(5), ANCHOR.address)
      .catch((e: unknown) => e);
    expect(sixth).toBeInstanceOf(CustomApiCompliantException);
    expect((sixth as CustomApiCompliantException).getStatusCode()).toBe(429);
    expect(sixth).toMatchObject({ code: 'TOO_MANY_PENDING' });
    // A cancelled one frees its place.
    await service.cancel(otherJoin(0).txId, ANCHOR.address);
    expect(
      (await service.createPending(otherJoin(5), ANCHOR.address)).status
    ).toBe('PENDING');
  });

  it('lists the joins waiting for a wallet with what it signs', async () => {
    const { service } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    const listed = await service.awaiting(JOINER.address);
    expect(listed.map((it) => it.tx_id)).toEqual([TX]);
    expect(listed[0].unsigned_hex).toBe('0x0102');
    expect(JSON.parse(listed[0].typed_data_json)).toEqual(JOIN.typedData);
    expect(listed[0].signers.map((it) => it.role)).toEqual([0, 4]);
  });

  it('answers a join posted again once it was sent with its state, sending nothing', async () => {
    const { service, gateway, tick } = setup();
    await service.createPending(bothSigned(), ANCHOR.address);
    expect(
      (await service.createPending(bothSigned(), ANCHOR.address)).status
    ).toBe('SUBMITTED');
    // Also once it has expired.
    tick(2 * 3_600_000);
    expect(
      (await service.createPending(bothSigned(), ANCHOR.address)).status
    ).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    const failed = setup();
    failed.gateway.submit.mockRejectedValueOnce(
      new ChainGatewayError('no', 422, 'inadmissible', '/v1/submit')
    );
    await failed.service.createPending(bothSigned(), ANCHOR.address);
    expect(
      (await failed.service.createPending(bothSigned(), ANCHOR.address)).status
    ).toBe('FAILED');
    expect(failed.gateway.submit).toHaveBeenCalledTimes(1);
  });
});

describe('ChainRelayService.get, of a sent join the chain has yet to settle', () => {
  async function unknownJoin(error = outcomeUnknown()) {
    const it = setup();
    it.gateway.submit.mockRejectedValueOnce(error);
    await it.service.createPending(bothSigned(), ANCHOR.address);
    return it;
  }
  const finalTx = { txId: TX, status: 'final', height: 12, block: '0xb' };

  it('records what the chain holds, and asks no more once it is final', async () => {
    const { service, gateway, tick } = await unknownJoin();
    gateway.getTx.mockResolvedValueOnce(finalTx);
    const op = await service.get(TX, ANCHOR.address);
    expect(gateway.getTx).toHaveBeenCalledWith(TX);
    expect(op.status).toBe('SUBMITTED');
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'accepted',
      tx: finalTx,
      checkedAt: START
    });
    expect(op.last_error).toBeNull();
    tick(60_000);
    await service.get(TX, ANCHOR.address);
    expect(gateway.getTx).toHaveBeenCalledTimes(1);
  });

  it('marks a join the chain ran and failed as FAILED, with its result', async () => {
    const { service, gateway } = await unknownJoin();
    const tx = {
      txId: TX,
      status: 'failed',
      height: 12,
      result: { code: '0x2101', name: 'ADDRESS_BOUND' }
    };
    gateway.getTx.mockResolvedValueOnce(tx);
    const op = await service.get(TX, ANCHOR.address);
    expect(op.status).toBe('FAILED');
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'refused',
      code: 'ADDRESS_BOUND',
      tx
    });
    expect(op.last_error).toContain('0x2101 ADDRESS_BOUND');
  });

  it('words a failure found later as a refusal is worded, so a caller reads its name and detail', async () => {
    // The patterns a caller (the 6529.io frontend's chainRefusalName and
    // its fee detail) reads a refusal's name and detail with.
    const NAMED_CODE = /\b0x[0-9a-fA-F]{4} ([A-Z][A-Z0-9_]+)\b/;
    const DETAIL = /\b0x[0-9a-fA-F]{4} [A-Z][A-Z0-9_]+, detail (\d+)\b/;
    const cases = [
      [{ code: 0x210e, name: 'REJOIN_WAIT' }, 'REJOIN_WAIT', null],
      [{ code: '0x210e', name: 'REJOIN_WAIT' }, 'REJOIN_WAIT', null],
      [{ code: '8462', name: 'REJOIN_WAIT', detail: 1 }, 'REJOIN_WAIT', '1'],
      [{ code: 0x0305, name: 'FEE_UNCOVERED', detail: 3 }, 'FEE_UNCOVERED', '3']
    ] as const;
    for (const [result, name, detail] of cases) {
      const { service, gateway } = await unknownJoin();
      gateway.getTx.mockResolvedValueOnce({
        txId: TX,
        status: 'failed',
        height: 12,
        result
      });
      const op = await service.get(TX, ANCHOR.address);
      expect(op.status).toBe('FAILED');
      // The code in capitals, as the node writes it.
      expect(op.last_error).toMatch(/\b0x(210E|0305) [A-Z_]+/);
      expect(NAMED_CODE.exec(op.last_error!)?.[1]).toBe(name);
      expect(DETAIL.exec(op.last_error!)?.[1] ?? null).toBe(detail);
    }
  });

  it('keeps asking, at most every 10 s, about one only in the pool until it is final', async () => {
    const { service, gateway, tick } = setup();
    // Sent and taken: the node's answer, then the chain's.
    await service.createPending(bothSigned(), ANCHOR.address);
    gateway.getTx.mockResolvedValueOnce({ txId: TX, status: 'pending' });
    const pooled = await service.get(TX, ANCHOR.address);
    expect(resultOf(pooled)).toEqual({
      txId: TX,
      accepted: true,
      outcome: 'accepted',
      tx: { txId: TX, status: 'pending' },
      checkedAt: START
    });
    tick(9_000);
    await service.get(TX, ANCHOR.address);
    expect(gateway.getTx).toHaveBeenCalledTimes(1);
    tick(1_000);
    gateway.getTx.mockResolvedValueOnce(finalTx);
    const landed = await service.get(TX, ANCHOR.address);
    expect(resultOf(landed)).toEqual({
      txId: TX,
      accepted: true,
      outcome: 'accepted',
      tx: finalTx,
      checkedAt: START + 10_000
    });
    tick(60_000);
    await service.get(TX, ANCHOR.address);
    expect(gateway.getTx).toHaveBeenCalledTimes(2);
  });

  it('records the other transaction the node named, when the chain holds it', async () => {
    const { service, gateway } = await unknownJoin(outcomeUnknown(OTHER_TX));
    const tx = { txId: OTHER_TX, status: 'in_block', height: 12 };
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId === OTHER_TX) return tx;
      throw notHeld();
    });
    const op = await service.get(TX, ANCHOR.address);
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'accepted',
      nodeTxId: OTHER_TX,
      tx,
      checkedAt: START
    });
  });

  it("fails it only once the chain's own time is well past its expiry", async () => {
    const { service, gateway, tick } = await unknownJoin();
    // This backend's clock long past it, the chain's not: still unknown.
    tick(24 * 3_600_000);
    gateway.getTx.mockRejectedValueOnce(notHeld(EXPIRES + 60_000));
    expect(resultOf(await service.get(TX, ANCHOR.address)).outcome).toBe(
      'unknown'
    );
    // An answer without its read time can't say either.
    tick(10_000);
    gateway.getTx.mockRejectedValueOnce(notHeld());
    expect(resultOf(await service.get(TX, ANCHOR.address)).outcome).toBe(
      'unknown'
    );
    tick(10_000);
    gateway.getTx.mockRejectedValueOnce(notHeld(EXPIRES + 6 * 60_000));
    const op = await service.get(TX, ANCHOR.address);
    expect(op.status).toBe('FAILED');
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'refused',
      code: 'expired'
    });
    expect(op.last_error).toContain('never took');
  });

  it('keeps it unknown when the chain cannot say, in time or at all, and notes each ask', async () => {
    const { service, gateway, tick } = await unknownJoin();
    tick(24 * 3_600_000);
    gateway.getTx.mockImplementationOnce(() => new Promise(() => undefined));
    const started = Date.now();
    const waited = await service.get(TX, ANCHOR.address);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(resultOf(waited)).toMatchObject({
      outcome: 'unknown',
      checkedAt: START + 24 * 3_600_000
    });
    expect(waited.last_error).toContain(`may have taken ${TX}`);
    tick(10_000);
    gateway.getTx.mockRejectedValueOnce(
      new ChainGatewayError('down', null, 'network', '/v1/tx')
    );
    expect(resultOf(await service.get(TX, ANCHOR.address)).outcome).toBe(
      'unknown'
    );
    expect(gateway.getTx).toHaveBeenCalledTimes(2);
  });

  it("never lets a slower read's pool answer undo a faster read's final one", async () => {
    const { service, gateway, db } = setup();
    await service.createPending(bothSigned(), ANCHOR.address);
    // Two reads at once: the first one's ask answers late, from the pool.
    let answerLate!: (tx: unknown) => void;
    gateway.getTx
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerLate = resolve;
          })
      )
      .mockResolvedValueOnce(finalTx);
    const slow = service.get(TX, ANCHOR.address);
    const fast = await service.get(TX, ANCHOR.address);
    expect(resultOf(fast).tx).toEqual(finalTx);
    answerLate({ txId: TX, status: 'pending' });
    await slow;
    expect(resultOf((await db.find(TX))!).tx).toEqual(finalTx);
  });

  it('never undoes what another request recorded meanwhile', async () => {
    // A read finding it held nowhere, while another read records the chain
    // holding it.
    const { service, gateway, db, tick } = await unknownJoin();
    tick(24 * 3_600_000);
    gateway.getTx.mockImplementationOnce(async () => {
      const op = db.ops.get(TX)!;
      db.ops.set(TX, {
        ...op,
        result_json: JSON.stringify({
          txId: TX,
          outcome: 'accepted',
          tx: finalTx
        })
      });
      throw notHeld(EXPIRES + 60 * 60_000);
    });
    const op = await service.get(TX, ANCHOR.address);
    expect(op.status).toBe('SUBMITTED');
    expect(resultOf(op).outcome).toBe('accepted');
    // The send's own answer, after a read settled it from the chain.
    const sent = setup();
    await sent.service.createPending(joinInput(), ANCHOR.address);
    sent.gateway.getTx.mockResolvedValueOnce(finalTx);
    sent.gateway.submit.mockImplementationOnce(async () => {
      await sent.service.get(TX, ANCHOR.address);
      throw new ChainGatewayError('busy', 503, 'busy', '/v1/submit');
    });
    const done = await sent.service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(done.status).toBe('SUBMITTED');
    expect(resultOf(done)).toEqual({
      txId: TX,
      outcome: 'accepted',
      tx: finalTx,
      checkedAt: START
    });
  });
});

describe('ChainRelayService.get, to its parties only', () => {
  it('answers its creator and its signers, whatever the case of their address', async () => {
    const { service } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    for (const wallet of [
      ANCHOR.address,
      JOINER.address,
      JOINER.address.toLowerCase(),
      JOINER.address.toUpperCase().replace('0X', '0x')
    ]) {
      const op = await service.get(TX, wallet);
      expect(op.tx_id).toBe(TX);
      expect(op.status).toBe('PENDING');
    }
  });

  it("answers any other wallet as it answers a join that doesn't exist", async () => {
    const { service } = setup();
    const missing = await service
      .get(TX, STRANGER.address)
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(NotFoundException);
    await service.createPending(joinInput(), ANCHOR.address);
    const hidden = await service
      .get(TX.toUpperCase().replace('0X', '0x'), STRANGER.address)
      .catch((e: unknown) => e);
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect((hidden as Error).message).toBe((missing as Error).message);
  });

  it('still answers its creator posting a sent join again, through the same read', async () => {
    const { service, gateway } = setup();
    gateway.submit.mockRejectedValueOnce(outcomeUnknown());
    await service.createPending(bothSigned(), ANCHOR.address);
    gateway.getTx.mockResolvedValueOnce({ txId: TX, status: 'pending' });
    const again = await service.createPending(
      bothSigned(),
      ANCHOR.address.toLowerCase()
    );
    expect(again.tx_id).toBe(TX);
    expect(again.status).toBe('SUBMITTED');
    // The read settled the unknown outcome from the chain, as get does.
    expect(gateway.getTx).toHaveBeenCalledWith(TX);
    expect(resultOf(again)).toMatchObject({ outcome: 'accepted' });
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of the chain, and writes nothing, for another wallet's read", async () => {
    const { service, gateway, db } = setup();
    gateway.submit.mockRejectedValueOnce(outcomeUnknown());
    await service.createPending(bothSigned(), ANCHOR.address);
    const before = JSON.stringify(db.ops.get(TX));
    gateway.getTx.mockClear();
    await expect(service.get(TX, STRANGER.address)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(gateway.getTx).not.toHaveBeenCalled();
    expect(JSON.stringify(db.ops.get(TX))).toBe(before);
    // Its signer's read still asks the chain.
    await service.get(TX, JOINER.address);
    expect(gateway.getTx).toHaveBeenCalledWith(TX);
  });
});

describe('submitFailure', () => {
  it('tells a refusal, an unknown outcome and a submit not taken apart', () => {
    const of = (code: string, status: number | null) =>
      submitFailure(new ChainGatewayError('x', status, code, '/v1/submit'), TX)
        .outcome;
    expect(of('inadmissible', 422)).toBe('refused');
    expect(of('bad_body', 400)).toBe('refused');
    expect(of('bad_request', 400)).toBe('refused');
    expect(of('outcome_unknown', 504)).toBe('unknown');
    expect(of('outcome_unknown', null)).toBe('unknown');
    expect(of('http_503', 503)).toBe('not_taken');
    expect(of('rate_limited', 429)).toBe('not_taken');
    expect(of('network', null)).toBe('not_taken');
    expect(of('unauthorized', 401)).toBe('not_taken');
    expect(of('not_configured', null)).toBe('not_taken');
    expect(of('bad_request', null)).toBe('not_taken');
    expect(submitFailure(new TypeError('boom'), TX).outcome).toBe('unknown');
  });
});

describe('ChainRelayService.submit', () => {
  const failureOf = async (
    service: ChainRelayService,
    request: Parameters<ChainRelayService['submit']>[0]
  ) => {
    const error = await service.submit(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CustomApiCompliantException);
    const answer = error as CustomApiCompliantException;
    return {
      status: answer.getStatusCode(),
      code: answer.code,
      details: answer.details
    };
  };

  it('relays a signed operation, in either form, with its txId', async () => {
    const { service, gateway } = setup();
    expect(await service.submit({ signed: '0xabcd', txId: TX })).toEqual({
      txId: TX,
      accepted: true,
      outcome: 'accepted'
    });
    expect(gateway.submit).toHaveBeenLastCalledWith({
      signed: '0xabcd',
      txId: TX
    });
    const signatures = [{ role: 0, keyType: 1, sig: sign(ANCHOR) }];
    await service.submit({
      unsigned: '0x0102',
      signatures,
      txId: TX.toUpperCase().replace('0X', '0x')
    });
    expect(gateway.submit).toHaveBeenLastCalledWith({
      unsigned: '0x0102',
      signatures,
      txId: TX
    });
  });

  it('sends nothing without the txId', async () => {
    const { service, gateway } = setup();
    for (const txId of [undefined, '', '0x12', TX + '00']) {
      await expect(
        service.submit({ signed: '0xabcd', txId } as never)
      ).rejects.toThrow('tx_id must be 32 bytes of 0x hex');
    }
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it('answers the chain refusing it, the chain being away and an unknown outcome apart', async () => {
    const { service, gateway } = setup();
    gateway.submit.mockRejectedValueOnce(
      new ChainGatewayError('no', 422, 'inadmissible', '/v1/submit')
    );
    expect(await failureOf(service, { signed: '0xabcd', txId: TX })).toEqual({
      status: 422,
      code: 'CHAIN_REFUSED',
      details: { tx_id: TX, outcome: 'refused' }
    });
    gateway.submit.mockRejectedValueOnce(
      new ChainGatewayError('down', null, 'network', '/v1/submit')
    );
    expect(await failureOf(service, { signed: '0xabcd', txId: TX })).toEqual({
      status: 502,
      code: 'CHAIN_UNAVAILABLE',
      details: { tx_id: TX, outcome: 'not_taken' }
    });
    gateway.submit.mockRejectedValueOnce(outcomeUnknown());
    expect(await failureOf(service, { signed: '0xabcd', txId: TX })).toEqual({
      status: 502,
      code: 'CHAIN_OUTCOME_UNKNOWN',
      details: { tx_id: TX, outcome: 'unknown' }
    });
    gateway.submit.mockRejectedValueOnce(outcomeUnknown(OTHER_TX));
    expect(await failureOf(service, { signed: '0xabcd', txId: TX })).toEqual({
      status: 502,
      code: 'CHAIN_OUTCOME_UNKNOWN',
      details: { tx_id: TX, outcome: 'unknown', node_tx_id: OTHER_TX }
    });
    await expect(
      service.submit({ signed: 'nothex', txId: TX })
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ChainRelayService co-signed joins under the identity control rule', () => {
  // Other wallets of the anchor's identity, in ascending order of address.
  const [CO_1, CO_2, CO_3] = [
    new Wallet('0x' + '44'.repeat(32)),
    new Wallet('0x' + '55'.repeat(32)),
    new Wallet('0x' + '66'.repeat(32))
  ].sort((a, b) => (addr(a) < addr(b) ? -1 : 1));
  const signedBy = (wallet: Wallet, role: number) => ({
    role,
    keyType: 1,
    sig: sign(wallet)
  });

  /** The join, with these other wallets listed to also sign (role 2). */
  function cosigned(
    cosigners: (Wallet | string)[],
    signatures = [signedBy(ANCHOR, 0)]
  ): PendingOperationInput {
    return {
      ...joinInput(signatures),
      required: [
        ...joinInput().required,
        ...cosigners.map((it) => ({
          role: 2,
          keyType: 1,
          signer: typeof it === 'string' ? it : it.address
        }))
      ]
    };
  }

  /** A refusal's status, code and words, or what the call gave. */
  const refusalOf = async (pending: Promise<unknown>) => {
    const error = await pending.then(
      () => null,
      (e: unknown) => e
    );
    if (!(error instanceof Error)) return error;
    let status: number | null = null;
    if (error instanceof CustomApiCompliantException) {
      status = error.getStatusCode();
    } else if (error instanceof BadRequestException) {
      status = 400;
    } else if (error instanceof ForbiddenException) {
      status = 403;
    }
    return {
      status,
      code: (error as { code?: string }).code ?? null,
      message: error.message
    };
  };

  const sentSignatures = (gateway: ReturnType<typeof setup>['gateway']) =>
    (
      gateway.submit.mock.calls.at(-1)?.[0] as {
        signatures: { role: number; sig: string }[];
      }
    ).signatures;

  it("holds a join one long-standing wallet also signs, and sends it signed in the chain's order: entry 0, the joining wallet, the other wallet", async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2])
    );
    const held = await service.createPending(cosigned([CO_1]), ANCHOR.address);
    expect(held.status).toBe('PENDING');
    expect(held.signers.map((it) => [it.signer, !!it.sig])).toEqual([
      [addr(ANCHOR), true],
      [addr(JOINER), false],
      [addr(CO_1), false]
    ]);
    // Two of three long-standing wallets sign: it applies at once, so the
    // answer carries no wait.
    expect((held as { notice?: string }).notice).toBeUndefined();
    expect(
      (await service.awaiting(CO_1.address)).map((it) => it.tx_id)
    ).toEqual([TX]);
    // The other wallet signs first; the join waits for the joining wallet.
    const coSigned = await service.addSignature(
      TX,
      signedBy(CO_1, 2),
      CO_1.address
    );
    expect(coSigned.status).toBe('PENDING');
    expect(gateway.submit).not.toHaveBeenCalled();
    const done = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(done.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    expect(gateway.submit).toHaveBeenCalledWith({
      unsigned: '0x0102',
      signatures: [
        { role: 0, keyType: 1, sig: sign(ANCHOR) },
        { role: 4, keyType: 1, sig: sign(JOINER) },
        { role: 2, keyType: 1, sig: sign(CO_1) }
      ],
      txId: TX
    });
    expect(db.ops.get(TX)?.status).toBe('SUBMITTED');
  });

  it('refuses before holding a join started from a wallet too new to start one, and sends nothing', async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([[ANCHOR, 'probation'], CO_1])
    );
    const refused = await refusalOf(
      service.createPending(bothSigned(), ANCHOR.address)
    );
    expect(refused).toEqual({
      status: 400,
      code: 'WALLET_TOO_NEW',
      message: `${addr(ANCHOR)} is too new to start a change to your identity's wallets. Start it from a long-standing wallet.`
    });
    // A junior wallet (joined by a majority, or merged in, days ago) too.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([[ANCHOR, 'junior'], CO_1])
    );
    expect(
      await refusalOf(service.createPending(joinInput(), ANCHOR.address))
    ).toMatchObject({ status: 400, code: 'WALLET_TOO_NEW' });
    expect(db.ops.size).toBe(0);
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it('refuses a join that would wait while its wallet already started 2 waiting changes', async () => {
    const { service, gateway, db } = setup();
    // Three long-standing wallets: the anchor alone is not more than half.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: [pendingChange(ANCHOR, 1), pendingChange(ANCHOR, 2)]
      })
    );
    const refused = await refusalOf(
      service.createPending(bothSigned(), ANCHOR.address)
    );
    expect(refused).toEqual({
      status: 400,
      code: 'TOO_MANY_WAITING_CHANGES',
      message: `This join would wait 7 days, and ${addr(ANCHOR)} already started 2 changes that are waiting. A wallet can have at most 2 waiting. Cancel one, or start this join after one applies.`
    });
    expect(db.ops.size).toBe(0);
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it('holds a join that will wait, saying so, while its wallet has fewer than 2 waiting and the identity fewer than 32', async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: [pendingChange(ANCHOR, 1), pendingChange(CO_1, 2)]
      })
    );
    const held = await service.createPending(joinInput(), ANCHOR.address);
    expect(held.status).toBe('PENDING');
    expect((held as { notice?: string }).notice).toBe(
      'This join has 1 of the 2 signatures from long-standing wallets it needs to apply at once, so the 6529 Network holds it for 7 days after it takes it. Any long-standing wallet of your identity can cancel it until then.'
    );
    expect(db.ops.size).toBe(1);
    // 32 waiting changes of the identity, none the anchor's: refused.
    const full = setup();
    full.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: Array.from({ length: 32 }, (_, i) => pendingChange(CO_1, i))
      })
    );
    const refused = await refusalOf(
      full.service.createPending(joinInput(), ANCHOR.address)
    );
    expect(refused).toMatchObject({ code: 'TOO_MANY_WAITING_CHANGES' });
    expect((refused as { message: string }).message).toContain(
      'your identity already has 32 changes waiting, the most the 6529 Network holds'
    );
    expect(full.db.ops.size).toBe(0);
    // Changes that lapsed don't count: the chain deletes them first.
    const lapsed = setup();
    lapsed.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: [pendingChange(ANCHOR, 1)],
        lapsed: Array.from({ length: 31 }, (_, i) => ({
          ...pendingChange(ANCHOR, 100 + i),
          lapsedMs: START,
          reason: 'wallet bound',
          reasonCode: 4
        }))
      })
    );
    expect(
      (await lapsed.service.createPending(joinInput(), ANCHOR.address)).status
    ).toBe('PENDING');
  });

  it('refuses a listed wallet that is not a wallet of the identity, or not yet long-standing', async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, [CO_2, 'probation']])
    );
    expect(
      await refusalOf(
        service.createPending(cosigned([STRANGER]), ANCHOR.address)
      )
    ).toEqual({
      status: 400,
      code: 'NOT_IDENTITY_WALLET',
      message: `${addr(STRANGER)} is not a wallet of your identity`
    });
    expect(
      await refusalOf(service.createPending(cosigned([CO_2]), ANCHOR.address))
    ).toEqual({
      status: 400,
      code: 'WALLET_TOO_NEW',
      message: `${addr(CO_2)} is too new to sign a change to your identity's wallets. Only long-standing wallets can also sign.`
    });
    expect(db.ops.size).toBe(0);
  });

  it('refuses a list of other wallets with one twice, out of order, naming entry 0 or the joining wallet, or past 14, before reading the chain', async () => {
    const { service, gateway, db } = setup();
    const refused = async (input: PendingOperationInput, words: string) => {
      const refusal = await refusalOf(
        service.createPending(input, ANCHOR.address)
      );
      expect(refusal).toMatchObject({ status: 400 });
      expect((refusal as { message: string }).message).toContain(words);
    };
    await refused(cosigned([CO_1, CO_1]), 'is listed twice');
    await refused(
      cosigned([CO_1.address.toUpperCase().replace('0X', '0x'), CO_1]),
      'is listed twice'
    );
    await refused(cosigned([CO_2, CO_1]), 'in ascending order of address');
    await refused(cosigned([JOINER]), 'is the wallet joining');
    await refused(cosigned([ANCHOR]), 'starts this join');
    const fifteen = Array.from(
      { length: 15 },
      (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0')
    );
    await refused(cosigned(fifteen), 'At most 14 other wallets');
    // A co-signer that isn't a wallet's (keyType 1).
    await refused(
      {
        ...cosigned([]),
        required: [
          ...joinInput().required,
          { role: 2, keyType: 2, signer: CO_1.address }
        ]
      },
      'required must name'
    );
    expect(gateway.getIdentityControl).not.toHaveBeenCalled();
    expect(db.ops.size).toBe(0);
  });

  it('holds 14 other wallets, the most a join carries', async () => {
    const { service, gateway } = setup();
    const others = Array.from(
      { length: 14 },
      (_, i) => new Wallet('0x' + (i + 101).toString(16).padStart(64, '0'))
    ).sort((a, b) => (addr(a) < addr(b) ? -1 : 1));
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, ...others])
    );
    const held = await service.createPending(cosigned(others), ANCHOR.address);
    expect(held.signers).toHaveLength(16);
    expect(held.signers.slice(2).map((it) => it.signer)).toEqual(
      others.map(addr)
    );
  });

  it('sends a join only once its last listed wallet has signed, in ascending order whatever order they signed in', async () => {
    const { service, gateway } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3])
    );
    await service.createPending(cosigned([CO_1, CO_2]), ANCHOR.address);
    await service.addSignature(TX, joinerSignature(), JOINER.address);
    expect(
      (await service.addSignature(TX, signedBy(CO_2, 2), CO_2.address)).status
    ).toBe('PENDING');
    expect(gateway.submit).not.toHaveBeenCalled();
    expect(
      (await service.awaiting(CO_1.address)).map((it) => it.tx_id)
    ).toEqual([TX]);
    expect(await service.awaiting(CO_2.address)).toEqual([]);
    const done = await service.addSignature(
      TX,
      signedBy(CO_1, 2),
      CO_1.address
    );
    expect(done.status).toBe('SUBMITTED');
    expect(sentSignatures(gateway)).toEqual([
      { role: 0, keyType: 1, sig: sign(ANCHOR) },
      { role: 4, keyType: 1, sig: sign(JOINER) },
      { role: 2, keyType: 1, sig: sign(CO_1) },
      { role: 2, keyType: 1, sig: sign(CO_2) }
    ]);
  });

  it("lets a listed wallet sign only its own place: not another listed wallet's, not the joining wallet's", async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3])
    );
    await service.createPending(cosigned([CO_1, CO_2]), ANCHOR.address);
    // The joining wallet's place.
    expect(
      await refusalOf(service.addSignature(TX, signedBy(CO_1, 4), CO_1.address))
    ).toMatchObject({ status: 403 });
    // Another listed wallet's signature, sent by CO_1: its own place, and
    // not its signature.
    expect(
      await refusalOf(service.addSignature(TX, signedBy(CO_2, 2), CO_1.address))
    ).toMatchObject({ status: 400 });
    // A wallet the join doesn't list.
    expect(
      await refusalOf(service.addSignature(TX, signedBy(CO_3, 2), CO_3.address))
    ).toMatchObject({
      status: 403,
      message: `${addr(CO_3)} is not one of the wallets this join asks to also sign`
    });
    // No place is reached by how it is stored.
    for (const role of [1, 3, 100, 101]) {
      expect(
        await refusalOf(
          service.addSignature(TX, signedBy(CO_1, role), CO_1.address)
        )
      ).toEqual({
        status: 400,
        code: null,
        message: `No signer has role ${role}`
      });
    }
    expect(db.ops.get(TX)!.signers.map((it) => [it.signer, !!it.sig])).toEqual([
      [addr(ANCHOR), true],
      [addr(JOINER), false],
      [addr(CO_1), false],
      [addr(CO_2), false]
    ]);
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it("takes the other wallets' signatures with the post, each placed by the wallet that made it", async () => {
    const { service, gateway } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3])
    );
    const op = await service.createPending(
      cosigned(
        [CO_1, CO_2],
        [signedBy(ANCHOR, 0), signedBy(CO_2, 2), signedBy(JOINER, 4)]
      ),
      ANCHOR.address
    );
    expect(op.signers.map((it) => [it.signer, !!it.sig])).toEqual([
      [addr(ANCHOR), true],
      [addr(JOINER), true],
      [addr(CO_1), false],
      [addr(CO_2), true]
    ]);
    // A signature by a wallet the join doesn't list.
    const fresh = setup();
    fresh.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3])
    );
    expect(
      await refusalOf(
        fresh.service.createPending(
          cosigned([CO_1], [signedBy(ANCHOR, 0), signedBy(CO_3, 2)]),
          ANCHOR.address
        )
      )
    ).toMatchObject({ status: 400 });
    expect(fresh.db.ops.size).toBe(0);
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it('refuses a post of a held join that lists other wallets than it holds', async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3])
    );
    await service.createPending(cosigned([CO_1]), ANCHOR.address);
    expect(
      await refusalOf(
        service.createPending(
          cosigned([CO_2], [signedBy(ANCHOR, 0), signedBy(CO_2, 2)]),
          ANCHOR.address
        )
      )
    ).toMatchObject({ status: 400 });
    expect(
      await refusalOf(service.createPending(joinInput(), ANCHOR.address))
    ).toMatchObject({ status: 400 });
    expect(db.ops.get(TX)!.signers.map((it) => [it.signer, !!it.sig])).toEqual([
      [addr(ANCHOR), true],
      [addr(JOINER), false],
      [addr(CO_1), false]
    ]);
  });

  it("checks only that each listed wallet is a wallet of the identity while a policy is in force, by the identity's wallets in its one control read", async () => {
    const { service, gateway } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, [CO_1, 'probation']], {
        decides: false,
        policyInForce: true
      })
    );
    const held = await service.createPending(cosigned([CO_1]), ANCHOR.address);
    expect(held.status).toBe('PENDING');
    // No other wallet's identity is read: one state, at one height.
    expect(gateway.getIdentityByWallet).not.toHaveBeenCalledWith(addr(CO_1));
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(1);
    // A wallet the control read doesn't list is refused, whatever a read
    // of that wallet would say.
    const fresh = setup();
    fresh.gateway.getIdentityByWallet.mockImplementation(
      async (wallet: string) =>
        [addr(ANCHOR), addr(CO_1)].includes(wallet) ? IDENTITY : null
    );
    fresh.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR], { decides: false, policyInForce: true })
    );
    expect(
      await refusalOf(
        fresh.service.createPending(cosigned([CO_1]), ANCHOR.address)
      )
    ).toEqual({
      status: 400,
      code: 'NOT_IDENTITY_WALLET',
      message: `${addr(CO_1)} is not a wallet of your identity`
    });
    expect(fresh.db.ops.size).toBe(0);
  });

  it('holds two-signer joins as before, and no others, where the chain runs no control rule', async () => {
    const { service, gateway } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([[ANCHOR, 'probation']], { controlRule: false, decides: false })
    );
    expect(
      (await service.createPending(bothSigned(), ANCHOR.address)).status
    ).toBe('SUBMITTED');
    const fresh = setup();
    fresh.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR], { controlRule: false, decides: false })
    );
    expect(
      await refusalOf(
        fresh.service.createPending(cosigned([CO_1]), ANCHOR.address)
      )
    ).toEqual({
      status: 400,
      code: 'COSIGNERS_NOT_TAKEN',
      message:
        "This relay doesn't take other wallets' signatures on a join yet. Draft it with your identity's wallet and the joining wallet only."
    });
  });

  it("answers 503 and holds nothing when the identity's control cannot be read", async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockRejectedValueOnce(
      new ChainGatewayError('down', null, 'network', '/v1/identities')
    );
    expect(
      await refusalOf(service.createPending(joinInput(), ANCHOR.address))
    ).toMatchObject({ status: 503, code: 'CHAIN_UNAVAILABLE' });
    gateway.getIdentityControl.mockImplementationOnce(
      () => new Promise<never>(() => undefined)
    );
    expect(
      await refusalOf(service.createPending(joinInput(), ANCHOR.address))
    ).toMatchObject({ status: 503, code: 'CHAIN_UNAVAILABLE' });
    gateway.getIdentityControl.mockResolvedValueOnce(null);
    expect(
      await refusalOf(service.createPending(joinInput(), ANCHOR.address))
    ).toMatchObject({ status: 503, code: 'CHAIN_UNAVAILABLE' });
    expect(db.ops.size).toBe(0);
  });

  it('counts only its own signature for a wallet with its own signing rules, and neither counts nor checks the other wallets', async () => {
    const { service, gateway } = setup();
    // Two of three long-standing wallets sign, but the anchor has a policy
    // of its own: the chain counts it as the identity's one signer, and
    // checks no other wallet's standing or rules. One too new, and one
    // with rules of its own, may sign.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, [CO_2, 'probation'], CO_3])
    );
    gateway.getWalletRules.mockImplementation(async (wallet: string) =>
      [addr(ANCHOR), addr(CO_1)].includes(wallet)
        ? { wallet, policy: {} }
        : null
    );
    const held = await service.createPending(
      cosigned([CO_1, CO_2, CO_3]),
      ANCHOR.address
    );
    expect(held.status).toBe('PENDING');
    expect(gateway.getWalletRules).toHaveBeenCalledWith(addr(ANCHOR));
    expect((held as { notice?: string }).notice).toBe(
      `${addr(ANCHOR)} has its own signing rules, so the 6529 Network counts its signature alone and holds this join for 7 days after it takes it. Any long-standing wallet of your identity can cancel it until then.`
    );
    // The identity's one long-standing wallet: its signature alone is more
    // than half, so the join applies at once.
    const alone = setup();
    alone.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, [CO_1, 'probation']])
    );
    alone.gateway.getWalletRules.mockImplementation(async (wallet: string) =>
      wallet === addr(ANCHOR) ? { wallet, policy: {} } : null
    );
    const atOnce = await alone.service.createPending(
      cosigned([CO_1]),
      ANCHOR.address
    );
    expect(atOnce.status).toBe('PENDING');
    expect((atOnce as { notice?: string }).notice).toBeUndefined();
    // With 2 of its changes already waiting, refused up front.
    const busy = setup();
    busy.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: [pendingChange(ANCHOR, 1), pendingChange(ANCHOR, 2)]
      })
    );
    busy.gateway.getWalletRules.mockResolvedValue({
      wallet: addr(ANCHOR),
      policy: {}
    });
    const refused = await refusalOf(
      busy.service.createPending(cosigned([CO_1]), ANCHOR.address)
    );
    expect(refused).toMatchObject({
      status: 400,
      code: 'TOO_MANY_WAITING_CHANGES'
    });
    expect((refused as { message: string }).message).toContain(
      `${addr(ANCHOR)} has its own signing rules, so the 6529 Network counts its signature alone and this join would wait`
    );
    expect(busy.db.ops.size).toBe(0);
    // Its rules unreadable: nothing held unchecked.
    const down = setup();
    down.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2])
    );
    down.gateway.getWalletRules.mockRejectedValue(
      new ChainGatewayError('down', null, 'network', '/v1/wallets')
    );
    expect(
      await refusalOf(
        down.service.createPending(cosigned([CO_1]), ANCHOR.address)
      )
    ).toMatchObject({ status: 503, code: 'CHAIN_UNAVAILABLE' });
    expect(down.db.ops.size).toBe(0);
  });

  it('refuses another wallet with its own signing rules, which the relay cannot check, before holding and again just before sending', async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2])
    );
    // The anchor has no rules of its own, so the chain counts each other
    // wallet, and one with rules of its own needs them met by the join.
    gateway.getWalletRules.mockImplementation(async (wallet: string) =>
      wallet === addr(CO_2) ? { wallet, policy: {} } : null
    );
    expect(
      await refusalOf(
        service.createPending(cosigned([CO_1, CO_2]), ANCHOR.address)
      )
    ).toEqual({
      status: 400,
      code: 'WALLET_HAS_OWN_RULES',
      message: `${addr(CO_2)} has its own signing rules, which the relay can't check for a join. Only wallets of your identity without their own signing rules can also sign.`
    });
    expect(db.ops.size).toBe(0);
    // Held while it had none; it set rules of its own before the join was
    // complete: the join fails just before sending, and nothing is sent.
    gateway.getWalletRules.mockResolvedValue(null);
    await service.createPending(cosigned([CO_1]), ANCHOR.address);
    gateway.getWalletRules.mockImplementation(async (wallet: string) =>
      wallet === addr(CO_1) ? { wallet, policy: {} } : null
    );
    await service.addSignature(TX, signedBy(CO_1, 2), CO_1.address);
    const op = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(op.status).toBe('FAILED');
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'refused',
      code: 'WALLET_HAS_OWN_RULES'
    });
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it("asks every signer's own rules at once, and waits for them only so long", async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2])
    );
    const asked: string[] = [];
    gateway.getWalletRules.mockImplementation((wallet: string) => {
      asked.push(wallet);
      return new Promise<never>(() => undefined);
    });
    expect(
      await refusalOf(
        service.createPending(cosigned([CO_1, CO_2]), ANCHOR.address)
      )
    ).toMatchObject({ status: 503, code: 'CHAIN_UNAVAILABLE' });
    // All asked, though none answered.
    expect(asked).toEqual([addr(ANCHOR), addr(CO_1), addr(CO_2)]);
    expect(db.ops.size).toBe(0);
  });

  it("recovers another wallet's signature given with the post once", async () => {
    const { service, gateway } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3])
    );
    const checked = jest.spyOn(
      service as unknown as {
        checkSignature: (...args: unknown[]) => void;
      },
      'checkSignature'
    );
    const op = await service.createPending(
      cosigned(
        [CO_1, CO_2],
        [signedBy(ANCHOR, 0), signedBy(CO_2, 2), signedBy(JOINER, 4)]
      ),
      ANCHOR.address
    );
    expect(op.signers.map((it) => !!it.sig)).toEqual([true, true, false, true]);
    // Entry 0's and the joining wallet's are checked against their place;
    // the other wallet's is placed by the wallet it recovers to, and not
    // recovered again.
    expect(
      checked.mock.calls.map(
        ([, signer]) => (signer as { signer: string }).signer
      )
    ).toEqual([addr(ANCHOR), addr(JOINER)]);
  });

  it('checks a complete join on the chain while it is still pending, then claims it and sends it', async () => {
    const { service, gateway, db } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    const seen: string[] = [];
    gateway.getIdentityControl.mockImplementation(async () => {
      seen.push(`read ${db.ops.get(TX)!.status}`);
      return controlOf([ANCHOR]);
    });
    gateway.submit.mockImplementation(async () => {
      seen.push(`send ${db.ops.get(TX)!.status}`);
      return { txId: TX, accepted: true };
    });
    const done = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(done.status).toBe('SUBMITTED');
    // A process that stops while the chain is read leaves it pending, for
    // a retry, never as one that may have been sent.
    expect(seen).toEqual(['read PENDING', 'send SUBMITTED']);
  });

  it('counts the joins it sent that the chain does not show yet against the 2 a wallet can have waiting, and keeps the next one pending', async () => {
    const { service, gateway } = setup();
    gateway.submit.mockImplementation(async (request: unknown) => ({
      txId: (request as { txId: string }).txId,
      accepted: true
    }));
    // Three long-standing wallets: a join the anchor signs alone waits.
    // One change it started already waits.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], { pending: [pendingChange(ANCHOR, 1)] })
    );
    // Another join it started, sent: in the pool, not yet in a block.
    const joiner = new Wallet('0x' + '29'.repeat(32));
    const first = join({
      signer: ANCHOR.address,
      joiner: joiner.address,
      expiresAt: EXPIRES
    });
    const sent = await service.createPending(
      {
        ...joinInput([
          { role: 0, keyType: 1, sig: first.sign(ANCHOR) },
          { role: 4, keyType: 1, sig: first.sign(joiner) }
        ]),
        txId: first.txId,
        typedData: first.typedData,
        required: [
          { role: 0, keyType: 1, signer: ANCHOR.address },
          { role: 4, keyType: 1, signer: joiner.address }
        ]
      },
      ANCHOR.address
    );
    expect(sent.status).toBe('SUBMITTED');
    // This join, complete, would be its third: kept pending, not sent.
    await service.createPending(joinInput(), ANCHOR.address);
    const op = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(op.status).toBe('PENDING');
    expect(op.last_error).toBe(
      `This join would wait 7 days, and ${addr(ANCHOR)} already started 2 changes that are waiting or just sent. A wallet can have at most 2 waiting. It stays pending. Retry it after one of them applies, is cancelled or fails.`
    );
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    // The first change applied, and the sent join now waits, found by its
    // change id: this join is the second, and is sent.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: [
          {
            ...pendingChange(ANCHOR, 2, addr(joiner)),
            changeId: changeIdOf(first.txId)
          }
        ]
      })
    );
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
  });

  /**
   * One change the anchor started waits, and another join it started was
   * sent and isn't final: this join, complete, is kept pending for it.
   */
  async function heldForASentJoin() {
    const it = setup();
    it.gateway.submit.mockImplementation(async (request: unknown) => ({
      txId: (request as { txId: string }).txId,
      accepted: true
    }));
    it.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], { pending: [pendingChange(ANCHOR, 1)] })
    );
    const joiner = new Wallet('0x' + '29'.repeat(32));
    const first = join({
      signer: ANCHOR.address,
      joiner: joiner.address,
      expiresAt: EXPIRES
    });
    await it.service.createPending(
      {
        ...joinInput([
          { role: 0, keyType: 1, sig: first.sign(ANCHOR) },
          { role: 4, keyType: 1, sig: first.sign(joiner) }
        ]),
        txId: first.txId,
        typedData: first.typedData,
        required: [
          { role: 0, keyType: 1, signer: ANCHOR.address },
          { role: 4, keyType: 1, signer: joiner.address }
        ]
      },
      ANCHOR.address
    );
    await it.service.createPending(joinInput(), ANCHOR.address);
    const held = await it.service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(held.status).toBe('PENDING');
    expect(held.last_error).toContain('changes that are waiting or just sent');
    expect(it.gateway.submit).toHaveBeenCalledTimes(1);
    return { ...it, first };
  }

  it('asks the chain about a sent join that holds this one: one whose change was cancelled no longer counts', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    // Since, the sent join is final, and its change was cancelled: the head
    // shows neither the change nor its joining wallet. No one has read its
    // row since the check that held this join.
    tick(10_000);
    expect(resultOf(db.ops.get(first.txId)!).tx).toBeUndefined();
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return { txId, status: 'final', height: 12, block: '0xb' };
    });
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
    // Recorded as a read of it would record it.
    expect(resultOf(db.ops.get(first.txId)!).tx).toMatchObject({
      status: 'final'
    });
  });

  it('asks the chain about a sent join that holds this one: one that failed in its block no longer counts', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    // Since, the sent join failed in its block.
    tick(10_000);
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return {
        txId,
        status: 'failed',
        height: 12,
        result: { code: '0x2117', name: 'CHANGE_LIMIT' }
      };
    });
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
    expect(db.ops.get(first.txId)!.status).toBe('FAILED');
  });

  it('keeps counting a sent join the chain still has in its pool, or cannot be asked about', async () => {
    const { service, gateway, first, tick } = await heldForASentJoin();
    tick(10_000);
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return { txId, status: 'pending' };
    });
    const pooled = await service.retry(TX, ANCHOR.address);
    expect(pooled.status).toBe('PENDING');
    expect(pooled.last_error).toContain(
      'changes that are waiting or just sent'
    );
    tick(10_000);
    gateway.getTx.mockRejectedValue(new Error('down'));
    const unread = await service.retry(TX, ANCHOR.address);
    expect(unread.status).toBe('PENDING');
    expect(unread.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  /**
   * The anchor's identity as heldForASentJoin holds it (one change it
   * started waits), as a read of the head at `readHeight` gives it.
   */
  const readAt = (readHeight: number | undefined) =>
    controlOf([ANCHOR, CO_1, CO_2], {
      pending: [pendingChange(ANCHOR, 1)],
      readHeight
    });

  /**
   * A retry of the held join once the sent join is `tx` in a block, with
   * every read of the head at `readHeight`.
   */
  async function retriedWith(
    tx: Record<string, unknown>,
    readHeight: number | undefined
  ) {
    const it = await heldForASentJoin();
    it.tick(10_000);
    it.gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== it.first.txId) throw notHeld();
      return { txId, ...tx };
    });
    it.gateway.getIdentityControl.mockResolvedValue(readAt(readHeight));
    const retried = await it.service.retry(TX, ANCHOR.address);
    return { ...it, retried };
  }

  it('keeps counting a sent join final in a block until a read of the head reaches that block', async () => {
    const final = { status: 'final', height: 12, block: '0xb' };
    const behind = await retriedWith(final, 11);
    expect(behind.retried.status).toBe('PENDING');
    expect(behind.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(behind.gateway.submit).toHaveBeenCalledTimes(1);
    // Recorded final all the same, as a read of it records it.
    expect(resultOf(behind.db.ops.get(behind.first.txId)!).tx).toMatchObject(
      final
    );
    const reached = await retriedWith(final, 12);
    expect(reached.retried.status).toBe('SUBMITTED');
    expect(reached.gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('keeps counting a sent join that failed in a block until a read of the head reaches that block', async () => {
    const failed = {
      status: 'failed',
      height: 12,
      result: { code: '0x2117', name: 'CHANGE_LIMIT' }
    };
    const behind = await retriedWith(failed, 11);
    expect(behind.retried.status).toBe('PENDING');
    expect(behind.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(behind.gateway.submit).toHaveBeenCalledTimes(1);
    expect(behind.db.ops.get(behind.first.txId)!.status).toBe('FAILED');
    const reached = await retriedWith(failed, 13);
    expect(reached.retried.status).toBe('SUBMITTED');
    expect(reached.gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('keeps counting a sent join final in a block when its block or the read of the head has no height', async () => {
    const noBlockHeight = await retriedWith(
      { status: 'final', block: '0xb' },
      50
    );
    expect(noBlockHeight.retried.status).toBe('PENDING');
    expect(noBlockHeight.gateway.submit).toHaveBeenCalledTimes(1);
    const noReadHeight = await retriedWith(
      { status: 'final', height: 12, block: '0xb' },
      undefined
    );
    expect(noReadHeight.retried.status).toBe('PENDING');
    expect(noReadHeight.gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('stops counting at once a sent join that expired held nowhere, whatever the height of the read', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    tick(10_000);
    // The chain, as of a time past its expiry and the grace after it, holds
    // it nowhere: it never landed.
    gateway.getTx.mockRejectedValue(notHeld(EXPIRES + 5 * 60_000 + 1));
    gateway.getIdentityControl.mockResolvedValue(readAt(undefined));
    const retried = await service.retry(TX, ANCHOR.address);
    expect(db.ops.get(first.txId)!.status).toBe('FAILED');
    expect(resultOf(db.ops.get(first.txId)!)).toEqual({
      txId: first.txId,
      outcome: 'refused',
      code: 'expired'
    });
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('keeps counting a sent join whose stored result cannot be read, until the grace after its expiry ends it', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    // Its stored result says nothing of what became of it, and it expires
    // 20 s after the start.
    db.ops.set(first.txId, {
      ...db.ops.get(first.txId)!,
      result_json: JSON.stringify({ txId: first.txId }),
      expires_at: START + 20_000
    });
    tick(10_000);
    const kept = await service.retry(TX, ANCHOR.address);
    expect(kept.status).toBe('PENDING');
    expect(kept.last_error).toContain('changes that are waiting or just sent');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    // At START + 319_999: 1 ms before the 5 minutes after its expiry end.
    tick(309_999);
    const stillKept = await service.retry(TX, ANCHOR.address);
    expect(stillKept.status).toBe('PENDING');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    // At START + 320_001: 1 ms past them.
    tick(2);
    const sent = await service.retry(TX, ANCHOR.address);
    expect(sent.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('asks the chain nothing about a sent join it asked about less than 10 s before', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    // The check that held this join asked about the sent join just now.
    expect(resultOf(db.ops.get(first.txId)!).checkedAt).toBe(START);
    gateway.getTx.mockClear();
    gateway.getIdentityControl.mockClear();
    tick(9_999);
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('PENDING');
    expect(retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(gateway.getTx).not.toHaveBeenCalled();
    // One read of the head, for the check itself, and no second pass.
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(1);
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('keeps counting a sent join when asking about it throws', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    tick(10_000);
    // The chain says the sent join failed in its block, but what the relay
    // writes of it fails.
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return {
        txId,
        status: 'failed',
        height: 12,
        result: { code: '0x2117', name: 'CHANGE_LIMIT' }
      };
    });
    const setStatus = db.setStatus.bind(db);
    jest
      .spyOn(db, 'setStatus')
      .mockImplementation(async (txId, change, fields, now, conn) => {
        if (txId === first.txId) throw new Error('the database is down');
        return await setStatus(txId, change, fields, now, conn);
      });
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('PENDING');
    expect(retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    expect(db.ops.get(first.txId)!.status).toBe('SUBMITTED');
  });

  /**
   * A retry of the held join once a read of the sent join has recorded it
   * as `tx` in a block, before the retry: the retry's first read of the
   * head at `first`, every later one at `later`.
   */
  async function recordedThenRetried(
    tx: Record<string, unknown>,
    first: number | undefined,
    later: number | undefined
  ) {
    const it = await heldForASentJoin();
    it.tick(10_000);
    it.gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== it.first.txId) throw notHeld();
      return { txId, ...tx };
    });
    const recorded = await it.service.get(it.first.txId, ANCHOR.address);
    expect(recorded.status).toBe(
      tx.status === 'failed' ? 'FAILED' : 'SUBMITTED'
    );
    expect(resultOf(recorded).tx).toMatchObject(tx);
    it.gateway.getTx.mockClear();
    it.gateway.getIdentityControl.mockClear();
    it.gateway.getIdentityControl
      .mockResolvedValueOnce(readAt(first))
      .mockResolvedValue(readAt(later));
    const retried = await it.service.retry(TX, ANCHOR.address);
    return { ...it, retried };
  }

  it('counts a sent join recorded final in a block before the retry until a read of the head reaches that block, asking the chain nothing about it', async () => {
    const final = { status: 'final', height: 12, block: '0xb' };
    const behind = await recordedThenRetried(final, 11, 11);
    expect(behind.gateway.getTx).not.toHaveBeenCalled();
    expect(behind.retried.status).toBe('PENDING');
    expect(behind.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(behind.gateway.submit).toHaveBeenCalledTimes(1);
    // The first read is behind its block; the second reaches it.
    const reached = await recordedThenRetried(final, 11, 12);
    expect(reached.gateway.getTx).not.toHaveBeenCalled();
    expect(reached.retried.status).toBe('SUBMITTED');
    expect(reached.gateway.getIdentityControl).toHaveBeenCalledTimes(2);
    expect(reached.gateway.submit).toHaveBeenCalledTimes(2);
    // The first read reaches it: one read.
    const shown = await recordedThenRetried(final, 12, 12);
    expect(shown.retried.status).toBe('SUBMITTED');
    expect(shown.gateway.getIdentityControl).toHaveBeenCalledTimes(1);
  });

  it('counts a sent join recorded failed in a block before the retry until a read of the head reaches that block, asking the chain nothing about it', async () => {
    const failed = {
      status: 'failed',
      height: 12,
      result: { code: '0x2117', name: 'CHANGE_LIMIT' }
    };
    const behind = await recordedThenRetried(failed, 11, 11);
    expect(behind.gateway.getTx).not.toHaveBeenCalled();
    expect(behind.retried.status).toBe('PENDING');
    expect(behind.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(behind.gateway.submit).toHaveBeenCalledTimes(1);
    const reached = await recordedThenRetried(failed, 11, 13);
    expect(reached.gateway.getTx).not.toHaveBeenCalled();
    expect(reached.retried.status).toBe('SUBMITTED');
    expect(reached.gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('neither lists nor counts a sent join recorded as never landed before the retry, whatever the height of the read', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    tick(10_000);
    // The chain, as of a time past its expiry and the grace after it, holds
    // it nowhere: it never landed.
    gateway.getTx.mockRejectedValue(notHeld(EXPIRES + 5 * 60_000 + 1));
    const recorded = await service.get(first.txId, ANCHOR.address);
    expect(recorded.status).toBe('FAILED');
    expect(resultOf(recorded).tx).toBeUndefined();
    gateway.getTx.mockClear();
    gateway.getIdentityControl.mockClear();
    gateway.getIdentityControl.mockResolvedValue(readAt(undefined));
    const listed = jest.spyOn(db, 'sentUnexpired');
    const retried = await service.retry(TX, ANCHOR.address);
    expect(listed).toHaveBeenCalledTimes(1);
    expect(await listed.mock.results[0].value).toEqual([]);
    expect(gateway.getTx).not.toHaveBeenCalled();
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(1);
  });

  /**
   * A retry of the held join `at` ms after the start, every read of the
   * head at `readHeight`, once the sent join, expiring 20 s after the
   * start, was recorded final in a block at height 12 by a read of it.
   */
  async function retriedAfterExpiry(at: number, readHeight: number) {
    const it = await heldForASentJoin();
    const row = it.db.ops.get(it.first.txId)!;
    it.db.ops.set(it.first.txId, { ...row, expires_at: START + 20_000 });
    it.tick(10_000);
    it.gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== it.first.txId) throw notHeld();
      return { txId, status: 'final', height: 12, block: '0xb' };
    });
    const recorded = await it.service.get(it.first.txId, ANCHOR.address);
    expect(recorded.status).toBe('SUBMITTED');
    expect(resultOf(recorded).tx).toMatchObject({
      status: 'final',
      height: 12
    });
    it.tick(at - 10_000);
    it.gateway.getTx.mockClear();
    it.gateway.getIdentityControl.mockClear();
    it.gateway.getIdentityControl.mockResolvedValue(readAt(readHeight));
    const retried = await it.service.retry(TX, ANCHOR.address);
    return { ...it, retried };
  }

  it('counts a sent join recorded final in a block until a read of the head reaches that block, also within the grace after its expiry', async () => {
    // A minute past its expiry, within the 5 minutes after it.
    const behind = await retriedAfterExpiry(20_000 + 60_000, 11);
    expect(behind.retried.status).toBe('PENDING');
    expect(behind.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(behind.gateway.getTx).not.toHaveBeenCalled();
    expect(behind.gateway.submit).toHaveBeenCalledTimes(1);
    const reached = await retriedAfterExpiry(20_000 + 60_000, 12);
    expect(reached.retried.status).toBe('SUBMITTED');
    expect(reached.gateway.submit).toHaveBeenCalledTimes(2);
  });

  it('no longer counts a sent join recorded final in a block once the grace after its expiry has passed, whatever the height of the read', async () => {
    // 1 ms past the 5 minutes after its expiry, read below its block.
    const past = await retriedAfterExpiry(20_000 + 5 * 60_000 + 1, 11);
    expect(past.retried.status).toBe('SUBMITTED');
    expect(past.gateway.submit).toHaveBeenCalledTimes(2);
    // Not listed: no second read of the head.
    expect(past.gateway.getIdentityControl).toHaveBeenCalledTimes(1);
  });

  /**
   * A retry of the held join once the sent join's row reads as `stored`
   * gives it, every read of the head at height 50.
   */
  async function retriedAsStored(
    stored: (txId: string) => Partial<PendingOperation>
  ) {
    const it = await heldForASentJoin();
    const row = it.db.ops.get(it.first.txId)!;
    it.db.ops.set(it.first.txId, { ...row, ...stored(row.tx_id) });
    it.tick(10_000);
    it.gateway.getTx.mockClear();
    it.gateway.getIdentityControl.mockClear();
    const retried = await it.service.retry(TX, ANCHOR.address);
    return { ...it, retried };
  }

  it('keeps counting a listed sent join whose stored result, or the height of its block, cannot be read, asking the chain nothing about it', async () => {
    const unreadable = await retriedAsStored(() => ({
      result_json: '{"outcome":'
    }));
    expect(unreadable.gateway.getTx).not.toHaveBeenCalled();
    expect(unreadable.retried.status).toBe('PENDING');
    expect(unreadable.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(unreadable.gateway.getIdentityControl).toHaveBeenCalledTimes(1);
    expect(unreadable.gateway.submit).toHaveBeenCalledTimes(1);
    const noHeight = await retriedAsStored((txId) => ({
      status: 'FAILED',
      result_json: JSON.stringify({
        txId,
        outcome: 'refused',
        code: 'CHANGE_LIMIT',
        tx: {
          txId,
          status: 'failed',
          result: { code: '0x2117', name: 'CHANGE_LIMIT' }
        }
      })
    }));
    expect(noHeight.gateway.getTx).not.toHaveBeenCalled();
    expect(noHeight.retried.status).toBe('PENDING');
    expect(noHeight.retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(noHeight.gateway.getIdentityControl).toHaveBeenCalledTimes(1);
    expect(noHeight.gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('keeps the join pending when the second read of the head is older than the first, which showed a change the second misses', async () => {
    const { service, gateway, first, tick } = await heldForASentJoin();
    tick(10_000);
    // Since, the sent join is final at height 55, waiting as a change.
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return { txId, status: 'final', height: 55, block: '0xb' };
    });
    gateway.getTx.mockClear();
    // The first read, at height 50, shows the change the anchor started
    // before. Once the chain is asked about the sent join, every read comes
    // from a node further behind, at height 45, from before that change.
    const older = controlOf([ANCHOR, CO_1, CO_2], { readHeight: 45 });
    gateway.getIdentityControl.mockClear();
    gateway.getIdentityControl.mockImplementation(async () =>
      gateway.getTx.mock.calls.length ? older : readAt(50)
    );
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('PENDING');
    expect(retried.last_error).toContain(
      'changes that are waiting or just sent'
    );
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    // The first read, the outcome the final join records, the second read.
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(3);
  });

  it('counts on the second read of the head no sent join the first read already showed settled', async () => {
    const { service, gateway, db, first, tick } = await heldForASentJoin();
    // Another join the anchor sent earlier failed in its block at height
    // 12, recorded so before this retry: it left no change.
    const earlier = '0x' + 'ee'.repeat(32);
    const otherJoiner = addr(new Wallet('0x' + '2a'.repeat(32)));
    const sent = db.ops.get(first.txId)!;
    db.ops.set(earlier, {
      ...sent,
      tx_id: earlier,
      status: 'FAILED',
      result_json: JSON.stringify({
        txId: earlier,
        outcome: 'refused',
        code: 'CHANGE_LIMIT',
        tx: {
          txId: earlier,
          status: 'failed',
          height: 12,
          result: { code: '0x2117', name: 'CHANGE_LIMIT' }
        }
      }),
      signers: sent.signers.map((it) =>
        it.signer === addr(ANCHOR) ? it : { ...it, signer: otherJoiner }
      )
    });
    tick(10_000);
    // The open sent join, asked of the chain, failed in its block at 25.
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return {
        txId,
        status: 'failed',
        height: 25,
        result: { code: '0x2117', name: 'CHANGE_LIMIT' }
      };
    });
    gateway.getTx.mockClear();
    // Every read shows the change the anchor started before, and no change
    // of either failed join. The first read reaches the earlier join's
    // block (12) but not the other's (25); the second reaches both.
    gateway.getIdentityControl.mockClear();
    gateway.getIdentityControl
      .mockResolvedValueOnce(readAt(20))
      .mockResolvedValue(readAt(25));
    const retried = await service.retry(TX, ANCHOR.address);
    // Only the open one was asked about, and only it held the join.
    expect(gateway.getTx.mock.calls.map(([txId]) => txId)).toEqual([
      first.txId
    ]);
    expect(db.ops.get(first.txId)!.status).toBe('FAILED');
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(2);
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(2);
  });

  it("checks again after asking about a sent join with one more read of the control, and the signers' own rules as first read", async () => {
    const { service, gateway, db, tick } = setup();
    gateway.submit.mockImplementation(async (request: unknown) => ({
      txId: (request as { txId: string }).txId,
      accepted: true
    }));
    // Four long-standing wallets: a join the anchor signs with one other
    // wallet waits. One change the anchor started already waits.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2, CO_3], {
        pending: [pendingChange(ANCHOR, 1)]
      })
    );
    // Another join the anchor started, sent: in the pool, not yet in a block.
    const joiner = new Wallet('0x' + '29'.repeat(32));
    const first = join({
      signer: ANCHOR.address,
      joiner: joiner.address,
      expiresAt: EXPIRES
    });
    const sent = await service.createPending(
      {
        ...joinInput([
          { role: 0, keyType: 1, sig: first.sign(ANCHOR) },
          { role: 4, keyType: 1, sig: first.sign(joiner) }
        ]),
        txId: first.txId,
        typedData: first.typedData,
        required: [
          { role: 0, keyType: 1, signer: ANCHOR.address },
          { role: 4, keyType: 1, signer: joiner.address }
        ]
      },
      ANCHOR.address
    );
    expect(sent.status).toBe('SUBMITTED');
    const held = await service.createPending(
      cosigned(
        [CO_1],
        [signedBy(ANCHOR, 0), signedBy(CO_1, 2), signedBy(JOINER, 4)]
      ),
      ANCHOR.address
    );
    expect(held.status).toBe('PENDING');
    expect(held.last_error).toContain('changes that are waiting or just sent');
    // Since, the sent join failed in its block. The retry reads the control
    // and the signers' own rules, asks about the sent join, and then reads
    // only the control again.
    gateway.getIdentityControl.mockClear();
    gateway.getWalletRules.mockClear();
    tick(10_000);
    gateway.getTx.mockImplementation(async (txId: string) => {
      if (txId !== first.txId) throw notHeld();
      return {
        txId,
        status: 'failed',
        height: 12,
        result: { code: '0x2117', name: 'CHANGE_LIMIT' }
      };
    });
    const retried = await service.retry(TX, ANCHOR.address);
    expect(retried.status).toBe('SUBMITTED');
    expect(db.ops.get(first.txId)!.status).toBe('FAILED');
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(2);
    expect(gateway.getWalletRules.mock.calls.map(([it]) => it)).toEqual([
      addr(ANCHOR),
      addr(CO_1)
    ]);
  });

  it('says nothing of a wait on a join that failed the check just before sending', async () => {
    const { service, gateway } = setup();
    // Held as a join that will wait; by the check before sending, its
    // wallet has 2 waiting changes.
    gateway.getIdentityControl
      .mockResolvedValueOnce(
        controlOf([ANCHOR, CO_1, CO_2], {
          pending: [pendingChange(ANCHOR, 1)]
        })
      )
      .mockResolvedValue(
        controlOf([ANCHOR, CO_1, CO_2], {
          pending: [pendingChange(ANCHOR, 1), pendingChange(ANCHOR, 2)]
        })
      );
    const op = await service.createPending(bothSigned(), ANCHOR.address);
    expect(op.status).toBe('FAILED');
    expect((op as { notice?: string }).notice).toBeUndefined();
    expect(gateway.submit).not.toHaveBeenCalled();
  });

  it('checks again just before sending: a join the chain would now refuse fails, and nothing is sent', async () => {
    const { service, gateway, db } = setup();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2])
    );
    await service.createPending(joinInput(), ANCHOR.address);
    // Meanwhile two changes the anchor started are waiting.
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, CO_1, CO_2], {
        pending: [pendingChange(ANCHOR, 1), pendingChange(ANCHOR, 2)]
      })
    );
    const op = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(gateway.submit).not.toHaveBeenCalled();
    expect(op.status).toBe('FAILED');
    expect(resultOf(op)).toEqual({
      txId: TX,
      outcome: 'refused',
      code: 'TOO_MANY_WAITING_CHANGES'
    });
    expect(op.last_error).toContain(
      `${addr(ANCHOR)} already started 2 changes`
    );
    expect(db.ops.get(TX)!.status).toBe('FAILED');
  });

  it('keeps a complete join pending when the chain cannot be read just before sending, and sends it on retry', async () => {
    const { service, gateway } = setup();
    await service.createPending(joinInput(), ANCHOR.address);
    gateway.getIdentityControl.mockRejectedValueOnce(
      new ChainGatewayError('down', null, 'network', '/v1/identities')
    );
    const op = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(op.status).toBe('PENDING');
    expect(op.last_error).toContain('The 6529 Network could not be read');
    expect(gateway.submit).not.toHaveBeenCalled();
    const retried = await service.retry(TX, JOINER.address);
    expect(retried.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });

  it('holds and sends the two-signer join of an identity with one long-standing wallet exactly as before', async () => {
    const { service, gateway } = setup();
    const held = await service.createPending(joinInput(), ANCHOR.address);
    expect(held.status).toBe('PENDING');
    expect((held as { notice?: string }).notice).toBeUndefined();
    const done = await service.addSignature(
      TX,
      joinerSignature(),
      JOINER.address
    );
    expect(done.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledWith({
      unsigned: '0x0102',
      signatures: [
        { role: 0, keyType: 1, sig: sign(ANCHOR) },
        { role: 4, keyType: 1, sig: sign(JOINER) }
      ],
      txId: TX
    });
    expect(gateway.getWalletRules).not.toHaveBeenCalled();
    expect(resultOf(done)).toEqual({
      txId: TX,
      accepted: true,
      outcome: 'accepted'
    });
  });
});

describe('ChainRelayService.get, what became of a join once it is final', () => {
  const finalTx = { txId: TX, status: 'final', height: 12, block: '0xb' };
  const OTHER = new Wallet('0x' + '44'.repeat(32));

  /** A join sent, its outcome unknown, and 10 s later. */
  async function sentJoin() {
    const it = setup();
    it.gateway.submit.mockRejectedValueOnce(outcomeUnknown());
    await it.service.createPending(bothSigned(), ANCHOR.address);
    it.tick(10_000);
    return it;
  }

  it('says a waiting join waits, with its change id and due time', async () => {
    const { service, gateway, tick } = await sentJoin();
    // Its change, by the id the chain gives it from its txId, after
    // another join of the same wallets that waits too.
    const change = {
      ...pendingChange(ANCHOR, 7, addr(JOINER)),
      changeId: changeIdOf(TX)
    };
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, OTHER], {
        pending: [
          pendingChange(OTHER, 6, addr(STRANGER)),
          { ...pendingChange(ANCHOR, 8, addr(JOINER)), dueMs: START },
          change
        ]
      })
    );
    gateway.getTx.mockResolvedValueOnce(finalTx);
    const op = await service.get(TX, JOINER.address);
    expect(resultOf(op).control).toEqual({
      state: 'waiting',
      changeId: change.changeId,
      dueMs: change.dueMs
    });
    expect(gateway.getIdentityControl).toHaveBeenLastCalledWith(JOIN_PRINCIPAL);
    // Read once: a final result is not asked about again.
    const reads = gateway.getIdentityControl.mock.calls.length;
    tick(60_000);
    await service.get(TX, JOINER.address);
    expect(gateway.getIdentityControl).toHaveBeenCalledTimes(reads);
  });

  it('takes no other change of the same wallets for its own', async () => {
    const { service, gateway } = await sentJoin();
    gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, OTHER], {
        pending: [pendingChange(ANCHOR, 8, addr(JOINER))]
      })
    );
    gateway.getTx.mockResolvedValueOnce(finalTx);
    const op = await service.get(TX, JOINER.address);
    expect(resultOf(op)).toMatchObject({ outcome: 'accepted', tx: finalTx });
    expect(resultOf(op).control).toBeUndefined();
  });

  it('says an applied join applied, and nothing when the read fails or the join is not yet final', async () => {
    const applied = await sentJoin();
    applied.gateway.getIdentityControl.mockResolvedValue(
      controlOf([ANCHOR, JOINER])
    );
    applied.gateway.getTx.mockResolvedValueOnce(finalTx);
    expect(
      resultOf(await applied.service.get(TX, ANCHOR.address)).control
    ).toEqual({ state: 'applied' });

    const inBlock = await sentJoin();
    const reads = inBlock.gateway.getIdentityControl.mock.calls.length;
    inBlock.gateway.getTx.mockResolvedValueOnce({
      ...finalTx,
      status: 'in_block'
    });
    const open = await inBlock.service.get(TX, ANCHOR.address);
    expect(resultOf(open).control).toBeUndefined();
    expect(inBlock.gateway.getIdentityControl).toHaveBeenCalledTimes(reads);

    const unread = await sentJoin();
    unread.gateway.getIdentityControl.mockRejectedValue(new Error('down'));
    unread.gateway.getTx.mockResolvedValueOnce(finalTx);
    const settled = await unread.service.get(TX, ANCHOR.address);
    expect(resultOf(settled)).toMatchObject({
      outcome: 'accepted',
      tx: finalTx
    });
    expect(resultOf(settled).control).toBeUndefined();
  });
});
