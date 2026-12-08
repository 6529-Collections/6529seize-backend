import 'reflect-metadata';
import { Wallet } from 'ethers';
import { CHAIN_PENDING_OPERATION_SIGNERS_TABLE } from '@/constants';
import { CustomApiCompliantException } from '@/exceptions';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  ChainPendingOperationsDb,
  PendingOperation
} from './chain-pending-operations.db';
import { ChainRelayService } from './chain-relay.service';
import { join as joinFixture, JOIN_PRINCIPAL } from './identity-join.fixtures';

const TX = '0x' + '5a'.repeat(32);
const TX2 = '0x' + '5b'.repeat(32);
const TX3 = '0x' + '5c'.repeat(32);
const A = '0x' + '01'.repeat(20);
const B = '0x' + '02'.repeat(20);
const db = new ChainPendingOperationsDb(() => sqlExecutor);

function join(txId = TX): PendingOperation {
  return {
    tx_id: txId,
    op_type: 'IDENTITY_JOIN',
    principal: '0x' + 'ab'.repeat(32),
    unsigned_hex: '0x0102',
    typed_data_json: '{"primaryType":"IdentityJoin"}',
    created_by: A,
    expires_at: 5_000,
    status: 'PENDING',
    result_json: null,
    last_error: null,
    created_at: 1_000,
    updated_at: 1_000,
    signers: [
      {
        role: 0,
        key_type: 1,
        signer: A,
        sig: '0x' + 'aa'.repeat(65),
        signed_at: 1_000
      },
      { role: 4, key_type: 1, signer: B, sig: null, signed_at: null }
    ]
  };
}

/**
 * The control of the join's identity, as the chain gives it at the head:
 * these wallets, all long-standing, and no change waiting.
 */
function controlOf(...wallets: string[]) {
  return {
    principalId: JOIN_PRINCIPAL,
    controlRule: true,
    decides: true,
    policyInForce: false,
    tdhDay: 20_794,
    wallets: wallets.map((wallet) => ({
      wallet: wallet.toLowerCase(),
      standing: 'senior'
    })),
    seniors: wallets.length,
    atOnceSigners: Math.floor(wallets.length / 2) + 1,
    memberChangeDelayMs: 604_800_000,
    pending: [],
    lapsed: []
  };
}

/**
 * How often a barrier reads information_schema.innodb_trx. InnoDB refreshes
 * what that table shows only once it has gone unread for 0.1 s, so a read
 * every 10 ms would see the first answer for ever.
 */
const INNODB_TRX_POLL_MS = 200;

/**
 * Resolves once the transaction on the connection `threadOf()` names is
 * blocked waiting for a row lock: the database's own state, not a sleep.
 */
async function untilWaitingForALock(
  threadOf: () => number | undefined
): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const threadId = threadOf();
    const trx =
      threadId === undefined
        ? null
        : await sqlExecutor.oneOrNull<{ trx_state: string }>(
            `select trx_state from information_schema.innodb_trx
             where trx_mysql_thread_id = :threadId`,
            { threadId }
          );
    if (trx?.trx_state === 'LOCK WAIT') return;
    if (Date.now() > deadline) {
      throw new Error(
        `The cancel never waited for the claim's lock: ${JSON.stringify(trx)}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, INNODB_TRX_POLL_MS));
  }
}

/**
 * Resolves once `count` transactions of this test's database are blocked
 * waiting for a row lock in a statement on the signers table (a post on
 * its wallet's lock), so no other test's wait on the server counts.
 */
async function untilAnyWaitsForALock(count = 1): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row = await sqlExecutor.oneOrNull<{ n: number }>(
      `select count(*) as n
       from information_schema.innodb_trx t
       join information_schema.processlist p on p.id = t.trx_mysql_thread_id
       where t.trx_state = 'LOCK WAIT' and p.db = database()
         and t.trx_query like :statement`,
      { statement: `%from ${CHAIN_PENDING_OPERATION_SIGNERS_TABLE}%` }
    );
    if (Number(row?.n) >= count) return;
    if (Date.now() > deadline) {
      throw new Error('No post waited for the lock');
    }
    await new Promise((resolve) => setTimeout(resolve, INNODB_TRX_POLL_MS));
  }
}

describeWithSeed('ChainPendingOperationsDb', [], () => {
  it('stores an operation, its signatures and its status', async () => {
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.insert(join(), conn)
    );
    expect((await db.awaiting(B, 2_000)).map((it) => it.tx_id)).toEqual([TX]);
    expect(await db.awaiting(A, 2_000)).toEqual([]);
    expect(await db.awaiting(B, 6_000)).toEqual([]);

    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.setSignature(TX, 4, '0x' + 'bb'.repeat(65), 2_500, conn)
    );
    expect(
      await db.setStatus(
        TX,
        { from: 'PENDING', to: 'SUBMITTED' },
        { result_json: '{"accepted":true}' },
        3_000
      )
    ).toBe(true);
    const op = await db.find(TX);
    expect(op).toEqual(
      expect.objectContaining({
        tx_id: TX,
        status: 'SUBMITTED',
        result_json: '{"accepted":true}',
        expires_at: 5_000,
        updated_at: 3_000
      })
    );
    expect(op?.signers).toEqual([
      {
        role: 0,
        key_type: 1,
        signer: A,
        sig: '0x' + 'aa'.repeat(65),
        signed_at: 1_000
      },
      {
        role: 4,
        key_type: 1,
        signer: B,
        sig: '0x' + 'bb'.repeat(65),
        signed_at: 2_500
      }
    ]);
    expect(await db.awaiting(B, 2_000)).toEqual([]);
  });

  it('lists the joins waiting for a wallet in one query, with their signers and what they sign', async () => {
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      await db.insert(join(), conn);
      await db.insert({ ...join(TX2), created_at: 1_500 }, conn);
      await db.insert({ ...join(TX3), status: 'CANCELLED' }, conn);
    });
    const listed = await db.awaiting(B, 2_000);
    expect(listed.map((it) => it.tx_id)).toEqual([TX2, TX]);
    expect(listed[1]).toEqual(
      expect.objectContaining({
        tx_id: TX,
        unsigned_hex: '0x0102',
        typed_data_json: '{"primaryType":"IdentityJoin"}',
        created_by: A,
        expires_at: 5_000,
        status: 'PENDING',
        created_at: 1_000
      })
    );
    expect(listed[1].signers).toEqual(join().signers);
  });

  it("counts a wallet's pending, unexpired joins", async () => {
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      await db.insert(join(), conn);
      await db.insert(join(TX2), conn);
      await db.insert({ ...join(TX3), status: 'CANCELLED' }, conn);
    });
    const count = (wallet: string, now: number) =>
      sqlExecutor.executeNativeQueriesInTransaction((conn) =>
        db.countOpenCreatedBy(wallet, now, conn)
      );
    expect(await count(A, 2_000)).toBe(2);
    expect(await count(B, 2_000)).toBe(0);
    expect(await count(A, 6_000)).toBe(0);
  });

  it("lists a wallet's unexpired sent joins to one identity, and those that failed in a block, with their signers", async () => {
    const sent = (txId: string, result: Record<string, unknown>) => ({
      ...join(txId),
      status: 'SUBMITTED' as const,
      result_json: JSON.stringify({ txId, ...result })
    });
    const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      // Listed: sent, whatever the chain made of it (its outcome unknown,
      // or accepted and in the pool, a block, or a final block), or failed
      // in a block, the chain's tx stored.
      await db.insert(sent(tx(1), { outcome: 'unknown' }), conn);
      await db.insert(
        sent(tx(2), { outcome: 'accepted', tx: { status: 'in_block' } }),
        conn
      );
      await db.insert(
        { ...sent(tx(3), { outcome: 'accepted' }), created_at: 2_000 },
        conn
      );
      await db.insert(
        sent(tx(4), { outcome: 'accepted', tx: { status: 'final' } }),
        conn
      );
      await db.insert(
        {
          ...sent(tx(11), {
            outcome: 'refused',
            code: 'CHANGE_LIMIT',
            tx: { status: 'failed', height: 12 }
          }),
          status: 'FAILED'
        },
        conn
      );
      // Not listed: failed with no tx stored (refused before it landed, or
      // expired held nowhere, or no result at all), pending, the one
      // asking, another wallet's, another identity's, or expired.
      await db.insert(
        { ...sent(tx(5), { outcome: 'refused' }), status: 'FAILED' },
        conn
      );
      await db.insert(
        {
          ...sent(tx(12), { outcome: 'refused', code: 'expired' }),
          status: 'FAILED'
        },
        conn
      );
      await db.insert({ ...join(tx(13)), status: 'FAILED' }, conn);
      await db.insert(join(tx(6)), conn);
      await db.insert(sent(tx(7), { outcome: 'unknown' }), conn);
      await db.insert(
        { ...sent(tx(8), { outcome: 'unknown' }), created_by: B },
        conn
      );
      await db.insert(
        {
          ...sent(tx(9), { outcome: 'unknown' }),
          principal: '0x' + 'ac'.repeat(32)
        },
        conn
      );
      await db.insert(
        { ...sent(tx(10), { outcome: 'unknown' }), expires_at: 2_500 },
        conn
      );
      await db.insert(
        {
          ...sent(tx(14), {
            outcome: 'refused',
            code: 'CHANGE_LIMIT',
            tx: { status: 'failed', height: 12 }
          }),
          status: 'FAILED',
          expires_at: 2_500
        },
        conn
      );
    });
    const listed = await db.sentUnexpired(A, join().principal!, tx(7), 3_000);
    // Newest first.
    expect(listed.map((it) => it.tx_id)).toEqual([
      tx(3),
      tx(1),
      tx(2),
      tx(4),
      tx(11)
    ]);
    expect(listed[0].signers).toEqual(join().signers);
  });

  it("moves a status only while the result's checkedAt is the one given, as MySQL compares it", async () => {
    const result = (checkedAt?: number | null) =>
      JSON.stringify({
        txId: TX,
        outcome: 'accepted',
        ...(checkedAt === undefined ? {} : { checkedAt })
      });
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.insert(
        { ...join(), status: 'SUBMITTED', result_json: result(2_000) },
        conn
      )
    );
    const moved = (ifCheckedAt: number | null, next: string) =>
      db.setStatus(
        TX,
        { from: 'SUBMITTED', to: 'SUBMITTED', ifCheckedAt },
        { result_json: next },
        3_000
      );
    // A number: only the same one.
    expect(await moved(1_999, result(3_000))).toBe(false);
    expect(await moved(null, result(3_000))).toBe(false);
    expect(await moved(2_000, result())).toBe(true);
    // No checkedAt: only null.
    expect(await moved(2_000, result(3_000))).toBe(false);
    expect(await moved(null, result(null))).toBe(true);
    // A JSON null is a value, not a missing key: null doesn't match it.
    expect(await moved(null, result(4_000))).toBe(false);
    expect((await db.find(TX))?.result_json).toBe(result(null));
  });

  it("moves a status only while the result's outcome is the one given", async () => {
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.insert(
        {
          ...join(),
          status: 'SUBMITTED',
          result_json: JSON.stringify({ txId: TX, outcome: 'accepted' })
        },
        conn
      )
    );
    expect(
      await db.setStatus(
        TX,
        { from: 'SUBMITTED', to: 'FAILED', ifOutcome: 'unknown' },
        { result_json: '{"outcome":"refused"}' },
        2_000
      )
    ).toBe(false);
    expect((await db.find(TX))?.status).toBe('SUBMITTED');
    expect(
      await db.setStatus(
        TX,
        { from: 'SUBMITTED', to: 'SUBMITTED', ifOutcome: 'accepted' },
        { result_json: '{"outcome":"accepted","checkedAt":2000}' },
        2_000
      )
    ).toBe(true);
    expect((await db.find(TX))?.result_json).toBe(
      '{"outcome":"accepted","checkedAt":2000}'
    );
  });

  it('moves a status only from the one given, and drops signatures but not when they were given', async () => {
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.insert(join(), conn)
    );
    expect(
      await db.setStatus(TX, { from: 'SUBMITTED', to: 'FAILED' }, {}, 2_000)
    ).toBe(false);
    expect((await db.find(TX))?.status).toBe('PENDING');
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      expect(
        await db.setStatus(
          TX,
          { from: 'PENDING', to: 'CANCELLED' },
          {},
          2_000,
          conn
        )
      ).toBe(true);
      await db.clearSignatures(TX, conn);
    });
    const op = await db.find(TX);
    expect(op?.status).toBe('CANCELLED');
    expect(op?.signers.map((it) => [it.role, it.sig, it.signed_at])).toEqual([
      [0, null, 1_000],
      [4, null, null]
    ]);
    expect(
      await db.setStatus(TX, { from: 'PENDING', to: 'SUBMITTED' }, {}, 3_000)
    ).toBe(false);
    expect((await db.find(TX))?.status).toBe('CANCELLED');
  });

  it('holds a cancel on the locked row until the claim commits, then finds it moved', async () => {
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.insert(join(), conn)
    );
    let releaseClaim!: () => void;
    const claimHeld = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    let locked!: () => void;
    const rowLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const claim = sqlExecutor.executeNativeQueriesInTransaction(
      async (conn) => {
        expect((await db.find(TX, conn))?.status).toBe('PENDING');
        locked();
        await claimHeld;
        return db.setStatus(
          TX,
          { from: 'PENDING', to: 'SUBMITTED' },
          {},
          2_000,
          conn
        );
      }
    );
    await rowLocked;
    let cancelSawStatus: string | undefined;
    let cancelThread: number | undefined;
    const cancel = sqlExecutor.executeNativeQueriesInTransaction(
      async (conn) => {
        cancelThread = conn.connection.threadId;
        cancelSawStatus = (await db.find(TX, conn))?.status;
        return db.setStatus(
          TX,
          { from: 'PENDING', to: 'CANCELLED' },
          {},
          2_500,
          conn
        );
      }
    );
    // The cancel waits on the row while the claim holds it.
    await untilWaitingForALock(() => cancelThread);
    expect(cancelSawStatus).toBeUndefined();
    releaseClaim();
    expect(await claim).toBe(true);
    expect(await cancel).toBe(false);
    expect(cancelSawStatus).toBe('SUBMITTED');
    expect((await db.find(TX))?.status).toBe('SUBMITTED');
  });

  it('holds two first posts of a join, sent at once, as one join sent once', async () => {
    const anchor = new Wallet('0x' + '11'.repeat(32));
    const joiner = new Wallet('0x' + '22'.repeat(32));
    const expiresAt = Date.now() + 3_600_000;
    const held = joinFixture({
      signer: anchor.address,
      joiner: joiner.address,
      expiresAt
    });
    const gateway = {
      submit: jest.fn(async () => ({ txId: held.txId, accepted: true })),
      getTx: jest.fn(),
      getOps: jest.fn(async () => ({ maxValidityMs: 86_400_000 })),
      getIdentityByWallet: jest.fn(async () => ({
        principalId: JOIN_PRINCIPAL
      })),
      getIdentityControl: jest.fn(async () => controlOf(anchor.address)),
      getWalletRules: jest.fn(async () => null)
    };
    const relay = new ChainRelayService(gateway as never, db);
    // The identity's wallet posts it twice at once, the second time with
    // the joining wallet's signature too.
    const post = (signers: { wallet: Wallet; role: number }[]) =>
      relay.createPending(
        {
          txId: held.txId,
          opType: 'IDENTITY_JOIN',
          principal: JOIN_PRINCIPAL,
          unsigned: '0x0102',
          typedData: held.typedData,
          expiresAt,
          required: [
            { role: 0, keyType: 1, signer: anchor.address },
            { role: 4, keyType: 1, signer: joiner.address }
          ],
          signatures: signers.map(({ wallet, role }) => ({
            role,
            keyType: 1,
            sig: held.sign(wallet)
          }))
        },
        anchor.address
      );
    const both = await Promise.all([
      post([{ wallet: anchor, role: 0 }]),
      post([
        { wallet: anchor, role: 0 },
        { wallet: joiner, role: 4 }
      ])
    ]);
    expect(both.map((it) => it.tx_id)).toEqual([held.txId, held.txId]);
    const op = await db.find(held.txId);
    expect(op?.status).toBe('SUBMITTED');
    expect(op?.signers.map((it) => !!it.sig)).toEqual([true, true]);
    expect(gateway.submit).toHaveBeenCalledTimes(1);
  });
  it('answers a repeat of a fifth join with its state, when the first post landed while it waited', async () => {
    const anchor = new Wallet('0x' + '11'.repeat(32));
    const me = anchor.address.toLowerCase();
    const expiresAt = Date.now() + 3_600_000;
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      for (let n = 0; n < 4; n++) {
        await db.insert(
          {
            ...join('0x' + (0x60 + n).toString(16).repeat(32)),
            created_by: me,
            expires_at: expiresAt,
            signers: [
              {
                role: 0,
                key_type: 1,
                signer: me,
                sig: '0x' + 'aa'.repeat(65),
                signed_at: 1_000
              },
              { role: 4, key_type: 1, signer: B, sig: null, signed_at: null }
            ]
          },
          conn
        );
      }
    });
    const relay = new ChainRelayService(
      {
        submit: jest.fn(),
        getTx: jest.fn(),
        getOps: jest.fn(async () => ({ maxValidityMs: 86_400_000 })),
        getIdentityByWallet: jest.fn(async () => ({
          principalId: JOIN_PRINCIPAL
        })),
        getIdentityControl: jest.fn(async () => controlOf(anchor.address)),
        getWalletRules: jest.fn(async () => null)
      } as never,
      db
    );
    const joiner = '0x' + '77'.repeat(20);
    const fifth = joinFixture({ signer: anchor.address, joiner, expiresAt });
    const post = () =>
      relay
        .createPending(
          {
            txId: fifth.txId,
            opType: 'IDENTITY_JOIN',
            principal: JOIN_PRINCIPAL,
            unsigned: '0x0102',
            typedData: fifth.typedData,
            expiresAt,
            required: [
              { role: 0, keyType: 1, signer: anchor.address },
              { role: 4, keyType: 1, signer: joiner }
            ],
            signatures: [{ role: 0, keyType: 1, sig: fifth.sign(anchor) }]
          },
          anchor.address
        )
        .catch((e: unknown) => e);
    // Another post of this wallet holds its lock, so both posts of the
    // fifth join find no row and wait on it; then they go one at a time.
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const other = sqlExecutor.executeNativeQueriesInTransaction(
      async (conn) => {
        await db.lockHeldBy(me, conn);
        locked();
        await released;
      },
      { isolationLevel: 'READ COMMITTED' }
    );
    await lockTaken;
    const posts = [post(), post()];
    await untilAnyWaitsForALock(2);
    release();
    await other;
    const answers = (await Promise.all(posts)) as PendingOperation[];
    expect(answers.map((it) => [it.tx_id, it.status])).toEqual([
      [fifth.txId, 'PENDING'],
      [fifth.txId, 'PENDING']
    ]);
    const open = await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.countOpenCreatedBy(me, Date.now(), conn)
    );
    expect(open).toBe(5);
  });

  it("counts one wallet's open joins one post at a time, under its lock", async () => {
    const anchor = new Wallet('0x' + '11'.repeat(32));
    const me = anchor.address.toLowerCase();
    const expiresAt = Date.now() + 3_600_000;
    const open = (n: number): PendingOperation => ({
      ...join('0x' + (0x60 + n).toString(16).repeat(32)),
      created_by: me,
      expires_at: expiresAt,
      signers: [
        {
          role: 0,
          key_type: 1,
          signer: me,
          sig: '0x' + 'aa'.repeat(65),
          signed_at: 1_000
        },
        { role: 4, key_type: 1, signer: B, sig: null, signed_at: null }
      ]
    });
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      for (let n = 0; n < 4; n++) await db.insert(open(n), conn);
    });
    const relay = new ChainRelayService(
      {
        submit: jest.fn(),
        getTx: jest.fn(),
        getOps: jest.fn(async () => ({ maxValidityMs: 86_400_000 })),
        getIdentityByWallet: jest.fn(async () => ({
          principalId: JOIN_PRINCIPAL
        })),
        getIdentityControl: jest.fn(async () => controlOf(anchor.address)),
        getWalletRules: jest.fn(async () => null)
      } as never,
      db
    );
    const fifth = joinFixture({
      signer: anchor.address,
      joiner: '0x' + '77'.repeat(20),
      expiresAt
    });
    // Another post of this wallet holds its lock while its own fifth join
    // lands: this one waits, then counts five.
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const other = sqlExecutor.executeNativeQueriesInTransaction(
      async (conn) => {
        await db.lockHeldBy(me, conn);
        await db.insert(open(4), conn);
        locked();
        await released;
      },
      { isolationLevel: 'READ COMMITTED' }
    );
    await lockTaken;
    const post = relay
      .createPending(
        {
          txId: fifth.txId,
          opType: 'IDENTITY_JOIN',
          principal: JOIN_PRINCIPAL,
          unsigned: '0x0102',
          typedData: fifth.typedData,
          expiresAt,
          required: [
            { role: 0, keyType: 1, signer: anchor.address },
            { role: 4, keyType: 1, signer: '0x' + '77'.repeat(20) }
          ],
          signatures: [{ role: 0, keyType: 1, sig: fifth.sign(anchor) }]
        },
        anchor.address
      )
      .catch((e: unknown) => e);
    await untilAnyWaitsForALock();
    release();
    await other;
    const answer = await post;
    expect(answer).toBeInstanceOf(CustomApiCompliantException);
    expect((answer as CustomApiCompliantException).getStatusCode()).toBe(429);
    expect(await db.find(fifth.txId)).toBeNull();
  });

  it("stores each other wallet that also signs in a row of its own, read back in the chain's order", async () => {
    const C = ['03', '04', '05'].map((it) => '0x' + it.repeat(20));
    const SIG_C = '0x' + 'cc'.repeat(65);
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.insert(
        {
          ...join(),
          // Written out of order: the rows come back in the chain's.
          signers: [
            {
              role: 102,
              key_type: 1,
              signer: C[2],
              sig: null,
              signed_at: null
            },
            ...join().signers,
            {
              role: 100,
              key_type: 1,
              signer: C[0],
              sig: null,
              signed_at: null
            },
            { role: 101, key_type: 1, signer: C[1], sig: null, signed_at: null }
          ]
        },
        conn
      )
    );
    expect(
      (await db.find(TX))?.signers.map((it) => [it.role, it.signer])
    ).toEqual([
      [0, A],
      [4, B],
      [100, C[0]],
      [101, C[1]],
      [102, C[2]]
    ]);
    // Each waits for its own signature; the second signs.
    expect((await db.awaiting(C[1], 2_000)).map((it) => it.tx_id)).toEqual([
      TX
    ]);
    await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
      db.setSignature(TX, 101, SIG_C, 2_500, conn)
    );
    expect(await db.awaiting(C[1], 2_000)).toEqual([]);
    const listed = await db.awaiting(C[2], 2_000);
    expect(listed.map((it) => it.tx_id)).toEqual([TX]);
    expect(listed[0].signers.map((it) => [it.role, it.signer, it.sig])).toEqual(
      [
        [0, A, '0x' + 'aa'.repeat(65)],
        [4, B, null],
        [100, C[0], null],
        [101, C[1], SIG_C],
        [102, C[2], null]
      ]
    );
    // Withdrawn: every signature dropped, when each was given kept.
    await sqlExecutor.executeNativeQueriesInTransaction(async (conn) => {
      await db.setStatus(
        TX,
        { from: 'PENDING', to: 'CANCELLED' },
        {},
        3_000,
        conn
      );
      await db.clearSignatures(TX, conn);
    });
    expect(
      (await db.find(TX))?.signers.map((it) => [it.role, it.sig, it.signed_at])
    ).toEqual([
      [0, null, 1_000],
      [4, null, null],
      [100, null, null],
      [101, null, 2_500],
      [102, null, null]
    ]);
  });

  it("holds a join two other wallets also sign, and sends it once all have, in the chain's order", async () => {
    const anchor = new Wallet('0x' + '11'.repeat(32));
    const joiner = new Wallet('0x' + '22'.repeat(32));
    const [first, second] = [
      new Wallet('0x' + '44'.repeat(32)),
      new Wallet('0x' + '55'.repeat(32))
    ].sort((a, b) =>
      a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1
    );
    const expiresAt = Date.now() + 3_600_000;
    const held = joinFixture({
      signer: anchor.address,
      joiner: joiner.address,
      expiresAt
    });
    const gateway = {
      submit: jest.fn(async () => ({ txId: held.txId, accepted: true })),
      getTx: jest.fn(),
      getOps: jest.fn(async () => ({ maxValidityMs: 86_400_000 })),
      getIdentityByWallet: jest.fn(async () => ({
        principalId: JOIN_PRINCIPAL
      })),
      getIdentityControl: jest.fn(async () =>
        controlOf(anchor.address, first.address, second.address)
      ),
      getWalletRules: jest.fn(async () => null)
    };
    const relay = new ChainRelayService(gateway as never, db);
    const signed = (wallet: Wallet, role: number) => ({
      role,
      keyType: 1,
      sig: held.sign(wallet)
    });
    const op = await relay.createPending(
      {
        txId: held.txId,
        opType: 'IDENTITY_JOIN',
        principal: JOIN_PRINCIPAL,
        unsigned: '0x0102',
        typedData: held.typedData,
        expiresAt,
        required: [
          { role: 0, keyType: 1, signer: anchor.address },
          { role: 4, keyType: 1, signer: joiner.address },
          { role: 2, keyType: 1, signer: first.address },
          { role: 2, keyType: 1, signer: second.address }
        ],
        signatures: [signed(anchor, 0)]
      },
      anchor.address
    );
    expect(op.status).toBe('PENDING');
    const rows = await sqlExecutor.execute<{ role: number; signer: string }>(
      `select role, signer from ${CHAIN_PENDING_OPERATION_SIGNERS_TABLE}
       where tx_id = :txId order by role`,
      { txId: held.txId }
    );
    expect(rows.map((it) => [Number(it.role), it.signer])).toEqual([
      [0, anchor.address.toLowerCase()],
      [4, joiner.address.toLowerCase()],
      [100, first.address.toLowerCase()],
      [101, second.address.toLowerCase()]
    ]);
    await relay.addSignature(held.txId, signed(second, 2), second.address);
    await relay.addSignature(held.txId, signed(joiner, 4), joiner.address);
    expect(gateway.submit).not.toHaveBeenCalled();
    const sent = await relay.addSignature(
      held.txId,
      signed(first, 2),
      first.address
    );
    expect(sent.status).toBe('SUBMITTED');
    expect(gateway.submit).toHaveBeenCalledTimes(1);
    expect(gateway.submit).toHaveBeenCalledWith({
      unsigned: '0x0102',
      signatures: [
        signed(anchor, 0),
        signed(joiner, 4),
        signed(first, 2),
        signed(second, 2)
      ],
      txId: held.txId
    });
  });
});
