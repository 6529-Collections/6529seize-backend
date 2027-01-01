import { DropForgeWorker } from '@/drop-forge/drop-forge.worker';
import { Transaction } from 'ethers';
import { MEMES_CONTRACT } from '@/constants';
import { mintingClaimActionsDb } from '@/api/minting-claims/minting-claim-actions.db';
import {
  DropForgeRecovery,
  originalRecovery
} from '@/drop-forge/drop-forge.recovery';
import { DropForgeRepository } from '@/drop-forge/drop-forge.repository';
import { LaunchChain, encodeLaunchAction } from '@/drop-forge/drop-forge.chain';
import {
  LaunchAction,
  LaunchRecord,
  LaunchRpcUnavailableError,
  SupplyEvidenceError
} from '@/drop-forge/drop-forge.types';
import { ApiDropForgeRecoveryRequest } from '@/api/generated/models/ApiDropForgeRecoveryRequest';
import {
  testConfig,
  testLaunchData,
  testSource,
  testWallet
} from '@/drop-forge/drop-forge.test-fixtures';
import { readForgeSettings } from '@/drop-forge/drop-forge.settings';
import { mapLaunch } from '@/drop-forge/drop-forge.service';
jest.mock('@/drop-forge/drop-forge.settings', () => ({
  ...jest.requireActual('@/drop-forge/drop-forge.settings'),
  readForgeSettings: jest.fn(async () => ({
    id: 'settings',
    revision: 1,
    automation_enabled: true,
    pay_artist_enabled: true,
    max_artist_payment_wei: '1000000000000000000',
    updated_by: null,
    updated_at: 0
  }))
}));
jest.mock('@/api/minting-claims/minting-claim-actions.db', () => ({
  mintingClaimActionsDb: {
    upsertAction: jest.fn().mockResolvedValue(undefined)
  }
}));
function setup(actionId?: string, config = testConfig) {
  const data = { ...testLaunchData(), contract: config.creator };
  const action = actionId
    ? data.actions.find((entry) => entry.id === actionId)!
    : data.actions[1];
  const record: LaunchRecord = {
    id: 'launch',
    revision: 1,
    state: 'BLOCKED',
    error: 'stuck',
    data,
    updated_at: 0
  };
  const pending = {
    launch_id: 'launch' as string | null,
    action_id: action.id as string | null
  };
  const evidence = new Map<
    string,
    {
      receipt: {
        status: number;
        blockNumber: number;
        blockHash: string;
        confirmations: number;
      };
      finalized: boolean;
      total: number;
    }
  >();
  const chain = {
    now: jest.fn().mockResolvedValue(2000),
    verify: jest.fn().mockResolvedValue(undefined),
    completed: jest.fn().mockResolvedValue(null),
    receipt: jest.fn(),
    broadcast: jest.fn().mockResolvedValue(undefined),
    prepareRecovery: jest.fn(
      async (_: unknown, __: unknown, operation: string) =>
        Transaction.from({
          to: operation === 'CANCEL' ? data.signer : data.proxy,
          data:
            operation === 'CANCEL' ? '0x' : encodeLaunchAction(data, action),
          nonce: 7,
          chainId: data.chain_id,
          value: BigInt(0),
          gasLimit: BigInt(50000),
          gasPrice: BigInt(2)
        }).unsignedSerialized
    ),
    recoveryEvidence: jest.fn(
      async (_: unknown, __: unknown, attempt: { hash: string }) =>
        evidence.get(attempt.hash) ?? null
    )
  };
  const repository = {
    wallet: async (
      _: string,
      fn: (row: typeof pending, ctx: object) => Promise<unknown>
    ) => fn(pending, {}),
    lockLaunch: async () => record,
    source: async () => testSource,
    save: jest.fn(async () => {
      record.revision++;
    }),
    change: async (_: string, fn: (r: LaunchRecord) => Promise<void>) =>
      fn(record)
  } as unknown as DropForgeRepository;
  const signer = {
    sign: jest.fn(async (unsigned: string) =>
      testWallet.signTransaction(Transaction.from(unsigned))
    )
  };
  const recovery = new DropForgeRecovery(
    config,
    repository,
    chain as unknown as LaunchChain,
    signer
  );
  const start = async () => {
    action.signed_tx = await testWallet.signTransaction({
      to: data.proxy,
      nonce: 7,
      chainId: data.chain_id,
      data: encodeLaunchAction(data, action),
      gasLimit: BigInt(50000),
      gasPrice: BigInt(1)
    });
    action.hash = Transaction.from(action.signed_tx).hash!;
    action.state = 'SIGNED';
  };
  const request = (operation: string, id = 'request') =>
    recovery.request(
      'launch',
      testWallet.address,
      {
        revision: record.revision,
        request_id: id,
        action_id: action.id,
        expected_hash: action.hash!,
        operation
      } as ApiDropForgeRecoveryRequest,
      {}
    );
  const ack = () =>
    data.events.forEach((event) => {
      event.drop_id = 'posted';
    });
  const mined = (hash: string, status = 1, finalized = true) =>
    evidence.set(hash, {
      receipt: {
        status,
        blockNumber: 100,
        blockHash: 'canonical',
        confirmations: 12
      },
      finalized,
      total: status ? 1 : 0
    });
  return {
    data,
    action,
    record,
    pending,
    chain,
    repository,
    signer,
    recovery,
    start,
    request,
    ack,
    mined,
    evidence
  };
}
it.each([true, false])(
  'keeps the original recovery hash reserved during finality (receipt still present: %s)',
  async (receiptPresent) => {
    const f = setup('research-airdrop');
    await f.start();
    await f.request('CANCEL');
    f.ack();
    const hash = f.action.hash!;
    f.mined(hash);
    f.chain.recoveryEvidence.mockRejectedValueOnce(
      new SupplyEvidenceError(
        { status: 'WAITING', checked_at: 1 },
        'Finality',
        'FINALITY'
      )
    );
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000000);
    try {
      await f.recovery.tick('launch');
      await f.recovery.tick('launch');
      expect(f.chain.recoveryEvidence).toHaveBeenCalledTimes(1);
      expect(f.pending.launch_id).toBe('launch');
      expect(f.action.settlement_retry_at).toBe(1060);
      expect(f.data.events.filter((event) => !event.drop_id)).toEqual([]);
      clock.mockReturnValue(1060000);
      if (!receiptPresent) f.evidence.clear();
      await f.recovery.tick('launch');
      if (receiptPresent) {
        expect(f.action.state).toBe('CONFIRMED');
        expect(f.pending.launch_id).toBeNull();
      } else {
        expect(f.record.error).toContain('receipt disappeared');
        expect(f.action.supply_evidence?.wait_for).toBeUndefined();
        expect(f.action.settlement_retry_at).toBe(1060);
        expect(f.pending.launch_id).toBe('launch');
      }
      expect(f.action.hash).toBe(hash);
      expect(f.signer.sign).not.toHaveBeenCalled();
      expect(f.chain.broadcast).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  }
);

it('holds a requested speed-up during indexing lag while still checking for the original receipt', async () => {
  const f = setup('research-airdrop');
  await f.start();
  await f.request('SPEED_UP');
  f.ack();
  f.chain.verify.mockRejectedValueOnce(
    new SupplyEvidenceError(
      { status: 'WAITING', checked_at: 1 },
      'Waiting for indexing',
      'INDEXING'
    )
  );
  const clock = jest.spyOn(Date, 'now').mockReturnValue(2000000);
  try {
    await f.recovery.tick('launch');
    await f.recovery.tick('launch');
    expect(f.record.error).toBeNull();
    expect(f.action.retry_at).toBe(2060);
    expect(f.data.events.filter((event) => event.error)).toEqual([]);
    f.mined(f.action.hash!);
    await f.recovery.tick('launch');
    expect(f.action.state).toBe('CONFIRMED');
    expect(f.pending.launch_id).toBeNull();
    expect(f.signer.sign).not.toHaveBeenCalled();
    expect(f.chain.broadcast).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('retains the recovery ledger and reservation when receipt block evidence is unavailable', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  const before = structuredClone(f.record);
  f.chain.recoveryEvidence.mockRejectedValueOnce(
    new LaunchRpcUnavailableError('Receipt block unavailable')
  );
  await expect(f.recovery.tick('launch')).rejects.toBeInstanceOf(
    LaunchRpcUnavailableError
  );
  expect(f.record).toEqual(before);
  expect(f.pending).toMatchObject({
    launch_id: 'launch',
    action_id: f.action.id
  });
  expect(f.signer.sign).not.toHaveBeenCalled();
  expect(f.chain.broadcast).not.toHaveBeenCalled();
});
it('keeps the same action/nonce and persists signed speed-up bytes before broadcast; restarts rebroadcast only those bytes', async () => {
  const f = setup();
  await f.start();
  await f.request('SPEED_UP');
  f.ack();
  f.chain.broadcast.mockImplementation(async (raw: string) => {
    expect(
      f.action.recovery!.attempts.some((attempt) => attempt.signed_tx === raw)
    ).toBe(true);
    throw new Error('broadcast timeout after acceptance');
  });
  await f.recovery.tick('launch');
  const attempt = f.action.recovery!.attempts[1];
  expect(Transaction.from(attempt.signed_tx!).nonce).toBe(7);
  await f.recovery.tick('launch');
  expect(f.signer.sign).toHaveBeenCalledTimes(1);
  expect(
    f.data.events.some(
      (event) => event.error && event.content.includes('uncertain')
    )
  ).toBe(true);
  expect(f.chain.broadcast.mock.calls.map(([raw]) => raw)).toEqual([
    attempt.signed_tx,
    attempt.signed_tx
  ]);
});
it.each(['original', 'replacement'])(
  'credits only the canonical %s winner of a speed-up race',
  async (winner) => {
    const f = setup();
    await f.start();
    await f.request('SPEED_UP');
    f.ack();
    await f.recovery.tick('launch');
    const attempt = f.action.recovery!.attempts[winner === 'original' ? 0 : 1];
    f.mined(attempt.hash!);
    await f.recovery.tick('launch');
    expect(f.action.state).toBe('CONFIRMED');
    expect(f.record.state).toBe('RUNNING');
    expect(f.pending.launch_id).toBeNull();
    expect(f.action.recovery!.winner_hash).toBe(attempt.hash);
    const events = f.data.events.length;
    await f.recovery.tick('launch');
    expect(f.data.events).toHaveLength(events);
  }
);
it('records a late original winner even after cancellation was requested; refuses fresh-nonce retry', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  f.ack();
  await f.recovery.tick('launch');
  f.chain.now.mockResolvedValue(9000);
  f.mined(f.action.recovery!.attempts[0].hash!);
  await f.recovery.tick('launch');
  expect(f.action.state).toBe('CONFIRMED');
  await expect(f.request('RETRY', 'retry')).rejects.toThrow('outstanding work');
});
it('cancellation consumes the nonce but does not credit allocations; allows a reviewed retry only after finality', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  f.ack();
  await f.recovery.tick('launch');
  const cancel = f.action.recovery!.attempts[1];
  f.mined(cancel.hash!);
  await f.recovery.tick('launch');
  expect(f.action.state).toBe('CANCELLED');
  expect(f.action.credited_tokens).toBeUndefined();
  expect(f.action.recipients[0].amount).toBe(1);
  const retryBody = {
    revision: f.record.revision,
    request_id: 'retry',
    action_id: f.action.id,
    expected_hash: f.action.hash!,
    operation: 'RETRY'
  } as ApiDropForgeRecoveryRequest;
  await f.recovery.request('launch', testWallet.address, retryBody, {});
  expect(f.action.state).toBe('PENDING');
  expect(f.action.signed_tx).toBeUndefined();
  expect(f.action.recovery_history![0].outcome).toBe('CANCELLED');
  await f.recovery.request('launch', testWallet.address, retryBody, {});
  expect(f.action.recovery_history).toHaveLength(1);
});
it('does not release a mined but unfinalized winner and survives its reorg before another attempt wins', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  f.ack();
  await f.recovery.tick('launch');
  const [original, cancel] = f.action.recovery!.attempts;
  f.mined(original.hash!, 1, false);
  await f.recovery.tick('launch');
  expect(f.pending.launch_id).toBe('launch');
  expect(f.action.state).toBe('SIGNED');
  f.evidence.delete(original.hash!);
  f.mined(cancel.hash!);
  await f.recovery.tick('launch');
  expect(f.action.state).toBe('CANCELLED');
  expect(f.pending.launch_id).toBeNull();
});
it('blocks retry when previously finalized cancellation evidence disappears', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  f.ack();
  await f.recovery.tick('launch');
  f.mined(f.action.recovery!.attempts[1].hash!);
  await f.recovery.tick('launch');
  f.evidence.clear();
  await expect(f.request('RETRY', 'retry')).rejects.toThrow('canonical');
  expect(f.action.state).toBe('CANCELLED');
});
it('deduplicates request retries, rejects stale inspection and exposes no signed/unsigned bytes', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  await f.request('CANCEL');
  expect(f.action.recovery!.attempts).toHaveLength(2);
  await expect(
    f.recovery.request(
      'launch',
      testWallet.address,
      {
        revision: f.record.revision,
        request_id: 'request',
        action_id: f.action.id,
        expected_hash: 'different',
        operation: 'CANCEL'
      } as ApiDropForgeRecoveryRequest,
      {}
    )
  ).rejects.toThrow('different instruction');
  await expect(
    f.recovery.request(
      'launch',
      testWallet.address,
      {
        revision: 1,
        action_id: f.action.id,
        expected_hash: f.action.hash!,
        operation: 'CANCEL',
        request_id: 'other'
      } as ApiDropForgeRecoveryRequest,
      {}
    )
  ).rejects.toThrow('changed');
  const response = JSON.stringify(mapLaunch(f.record));
  expect(response).not.toContain('signed_tx');
  expect(response).not.toContain(f.action.signed_tx!);
});
it('never broadcasts the original after cancellation and resumes unsigned cancellation preparation after a crash', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  f.ack();
  f.signer.sign.mockRejectedValueOnce(new Error('KMS unavailable'));
  await f.recovery.tick('launch');
  expect(f.pending.launch_id).toBe('launch');
  expect(f.chain.broadcast).not.toHaveBeenCalled();
  f.ack();
  await f.recovery.tick('launch');
  const raw = f.chain.broadcast.mock.calls[0][0];
  expect(Transaction.from(raw).data).toBe('0x');
  expect(Transaction.from(raw).to).toBe(testWallet.address);
});
it('refuses speed-ups after the deadline and permits cancellation instead', async () => {
  const f = setup();
  await f.start();
  f.chain.now.mockResolvedValue(f.action.deadline);
  await expect(f.request('SPEED_UP')).rejects.toThrow('closed');
});
it('retains entitlement and explicitly schedules late delivery only after all minting closes', async () => {
  const f = setup();
  await f.start();
  await f.request('CANCEL');
  f.ack();
  await f.recovery.tick('launch');
  f.mined(f.action.recovery!.attempts[1].hash!);
  await f.recovery.tick('launch');
  f.chain.now.mockResolvedValue(9000);
  await f.request('DELIVER_REMAINING', 'late');
  expect(f.action.late_delivery).toBe(true);
  expect(f.action.recipients[0].amount).toBe(1);
  expect(f.action.state).toBe('PENDING');
});
it.each([
  { name: 'review block', state: { research_review_block: 100 } },
  {
    name: 'verification retry',
    state: { research_recheck: { block: 100, failures: 6, retry_at: 3000 } }
  },
  { name: 'unverified receipt', state: { manual_hashes: ['manual-research'] } }
])(
  'rejects fresh Research delivery during a $name without altering the recovery',
  async ({ state }) => {
    const f = setup('research-airdrop');
    await f.start();
    f.action.recovery = {
      ...originalRecovery(f.action),
      outcome: 'CANCELLED',
      winner_hash: f.action.hash,
      block_hash: 'canonical'
    };
    f.action.state = 'CANCELLED';
    f.pending.launch_id = null;
    f.pending.action_id = null;
    f.chain.now.mockResolvedValue(9000);
    f.mined(f.action.hash!);
    f.data.manual_transactions = [
      {
        hash: 'manual-research',
        action: 'RESEARCH_AIRDROP',
        state: 'CONFIRMED',
        block_number: 100
      }
    ];
    Object.assign(f.action, state);
    const deadline = f.action.deadline;
    await expect(f.request('DELIVER_REMAINING', 'late')).rejects.toThrow(
      'Research needs manual reconciliation'
    );
    expect(f.action.late_delivery).toBeUndefined();
    expect(f.action.deadline).toBe(deadline);

    delete f.action.research_review_block;
    delete f.action.research_recheck;
    f.action.supply_evidence = {
      status: 'VERIFIED',
      block_number: 100,
      checked_at: 1
    };
    await f.request('DELIVER_REMAINING', 'late');
    expect(f.action.late_delivery).toBe(true);
  }
);

it.each(['RETRY', 'DELIVER_REMAINING'])(
  'refreshes finalized supply before authorizing %s after a cancelled Research top-up',
  async (operation) => {
    const f = setup('research-airdrop');
    await f.start();
    await f.request('CANCEL');
    f.ack();
    await f.recovery.tick('launch');
    const cancellation = f.action.recovery!.attempts[1].hash!;
    f.mined(cancellation);
    await f.recovery.tick('launch');
    expect(f.action.state).toBe('CANCELLED');

    const manualHash = 'manual-research';
    f.data.manual_transactions = [
      {
        hash: manualHash,
        action: 'RESEARCH_AIRDROP',
        state: 'CONFIRMED',
        block_number: 99
      }
    ];
    f.action.manual_hashes = [manualHash];
    f.action.supply_evidence = { status: 'WAITING', checked_at: 1 };
    f.chain.now.mockResolvedValue(
      operation === 'RETRY' ? f.action.due : f.action.deadline + 1
    );
    const before = structuredClone(f.record);
    f.chain.completed
      .mockRejectedValueOnce(
        new SupplyEvidenceError(
          { status: 'WAITING', checked_at: 2 },
          'Waiting for finalized post-mint evidence'
        )
      )
      .mockImplementationOnce(async (_data, action: LaunchAction) => {
        action.supply_evidence = {
          status: 'VERIFIED',
          block_number: 98,
          checked_at: 2
        };
        return null;
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      )
      .mockImplementationOnce(async (_data, action: LaunchAction) => {
        expect(action.state).toBe('CANCELLED');
        action.supply_evidence = {
          status: 'VERIFIED',
          block_number: 100,
          checked_at: 3
        };
        return null;
      });

    await expect(f.request(operation, 'retry-research')).rejects.toThrow(
      'Waiting for finalized post-mint evidence'
    );
    expect(f.record).toEqual(before);
    await expect(f.request(operation, 'retry-research')).rejects.toThrow(
      'Research needs manual reconciliation'
    );
    expect(f.record).toEqual(before);
    await expect(f.request(operation, 'retry-research')).rejects.toThrow(
      'Research supply verification is temporarily unavailable'
    );
    expect(f.record).toEqual(before);

    f.signer.sign.mockClear();
    f.chain.broadcast.mockClear();
    await f.request(operation, 'retry-research');
    expect(f.action.state).toBe('PENDING');
    expect(f.action.supply_evidence?.block_number).toBe(100);
    expect(f.action.recovery_history?.at(-1)?.winner_hash).toBe(cancellation);
    expect(f.action.late_delivery).toBe(
      operation === 'RETRY' ? undefined : true
    );
    expect(f.signer.sign).not.toHaveBeenCalled();
    expect(f.chain.broadcast).not.toHaveBeenCalled();
  }
);

it.each([
  { name: 'the launch when all work is done', paymentPending: false },
  {
    name: 'Research and resumes the pending artist payment',
    paymentPending: true
  }
])(
  'settles $name when finalized supply meets the Research target',
  async ({ paymentPending }) => {
    const f = setup('research-airdrop', {
      ...testConfig,
      creator: MEMES_CONTRACT
    });
    await f.start();
    await f.request('CANCEL');
    f.ack();
    await f.recovery.tick('launch');
    const cancellation = f.action.recovery!.attempts[1].hash!;
    f.mined(cancellation);
    await f.recovery.tick('launch');
    expect(f.action.state).toBe('CANCELLED');

    for (const action of f.data.actions) {
      if (action !== f.action) action.state = 'CONFIRMED';
    }
    const payArtist = f.data.actions.find(
      (action) => action.kind === 'PAY_ARTIST'
    )!;
    if (paymentPending) payArtist.state = 'PENDING';
    f.record.state = 'BLOCKED';
    f.record.error = 'Research top-up blocked';
    const manualHash = 'manual-research';
    f.action.manual_hashes = [manualHash];
    f.action.supply_evidence = { status: 'WAITING', checked_at: 1 };
    f.data.manual_transactions = [
      {
        hash: manualHash,
        action: 'RESEARCH_AIRDROP',
        method: 'airdrop',
        state: 'CONFIRMED',
        block_number: 99,
        block_hash: 'manual-block'
      }
    ];
    f.chain.receipt.mockImplementation(async (hash: string) => {
      if (hash === cancellation) return f.evidence.get(hash)?.receipt;
      return {
        status: 1,
        blockNumber: 99,
        blockHash: 'manual-block',
        confirmations: 12
      };
    });
    const deadline = f.action.deadline;
    f.chain.now.mockResolvedValue(deadline + 1);
    f.chain.completed.mockImplementation(
      async (_data, action: LaunchAction) => {
        action.supply_evidence = {
          status: 'VERIFIED',
          block_number: 100,
          checked_at: 3
        };
        return { total: f.data.edition_size };
      }
    );
    f.signer.sign.mockClear();
    f.chain.broadcast.mockClear();

    for (const method of ['airdrop', 'updateClaim'] as const) {
      f.data.manual_transactions!.push({
        hash: 'pending-proof',
        method,
        state: 'PENDING',
        confirmations: 2
      });
      const pendingRecord = structuredClone(f.record);
      await expect(
        f.request('DELIVER_REMAINING', 'settle-research')
      ).rejects.toThrow(
        'Reconcile manual work before recovering the operational signer'
      );
      expect(f.record).toEqual(pendingRecord);
      f.data.manual_transactions!.pop();
    }
    expect(f.chain.completed).not.toHaveBeenCalled();

    const before = structuredClone(f.record);
    f.chain.receipt.mockRejectedValueOnce(
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    );
    await expect(
      f.request('DELIVER_REMAINING', 'settle-research')
    ).rejects.toBeInstanceOf(LaunchRpcUnavailableError);
    expect(f.record).toEqual(before);

    await f.request('DELIVER_REMAINING', 'settle-research');

    expect(f.record.state).toBe(paymentPending ? 'RUNNING' : 'COMPLETED');
    expect(f.record.error).toBeNull();
    expect(payArtist.state).toBe(paymentPending ? 'PENDING' : 'CONFIRMED');
    expect(f.repository.save).toHaveBeenLastCalledWith(f.record, {}, true);
    expect(f.action).toMatchObject({
      state: 'CONFIRMED',
      observed: true,
      hash: manualHash,
      deadline,
      supply_evidence: { status: 'VERIFIED', block_number: 100 }
    });
    expect(f.action.late_delivery).toBeUndefined();
    expect(f.action.recovery_history?.at(-1)?.winner_hash).toBe(cancellation);
    expect(f.data.completion_flags).toContain('RESEARCH_AIRDROP');
    expect(mintingClaimActionsDb.upsertAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'RESEARCH_AIRDROP', completed: true }),
      {}
    );
    expect(f.signer.sign).not.toHaveBeenCalled();
    expect(f.chain.broadcast).not.toHaveBeenCalled();
  }
);

it('constructs an original recovery ledger only from persisted signed evidence', () => {
  expect(() => originalRecovery(testLaunchData().actions[1])).toThrow(
    'persisted'
  );
});

it('imports only a verified same-nonce cancellation and never signs another replacement while its receipt is pending', async () => {
  const f = setup();
  await f.start();
  const raw = await testWallet.signTransaction({
    to: testWallet.address,
    nonce: 7,
    chainId: f.data.chain_id,
    data: '0x',
    value: BigInt(0),
    gasLimit: BigInt(21000),
    gasPrice: BigInt(5)
  });
  const hash = Transaction.from(raw).hash!;
  const inspector = jest.fn().mockResolvedValue(raw);
  const chain = { ...f.chain, inspectRecovery: inspector };
  const recovery = new DropForgeRecovery(
    testConfig,
    f.repository,
    chain as unknown as LaunchChain,
    f.signer
  );
  await recovery.request(
    'launch',
    testWallet.address,
    {
      revision: f.record.revision,
      request_id: 'existing',
      action_id: f.action.id,
      expected_hash: f.action.hash!,
      operation: 'RECORD_WINNER',
      transaction_hash: hash
    } as ApiDropForgeRecoveryRequest,
    {}
  );
  f.mined(hash);
  await recovery.tick('launch');
  expect(f.action.state).toBe('CANCELLED');
  expect(f.signer.sign).not.toHaveBeenCalled();
});
it('allows cancellation to supersede an unsigned speed-up after its window closes', async () => {
  const f = setup();
  await f.start();
  await f.request('SPEED_UP', 'speed');
  f.chain.now.mockResolvedValue(f.action.deadline);
  await f.request('CANCEL', 'cancel');
  expect(f.action.recovery!.attempts.map((it) => it.operation)).toEqual([
    'ORIGINAL',
    'CANCEL'
  ]);
  f.ack();
  await f.recovery.tick('launch');
  expect(Transaction.from(f.chain.broadcast.mock.calls[0][0]).data).toBe('0x');
});

it.each(['RETRY', 'DELIVER_REMAINING'])(
  'rejects %s when the persisted Automatic launch switch is Off',
  async (operation) => {
    const f = setup();
    await f.start();
    jest.mocked(readForgeSettings).mockResolvedValueOnce({
      ...(await readForgeSettings(testConfig)),
      automation_enabled: false
    });
    await expect(f.request(operation)).rejects.toThrow(
      'Enable Automatic launch'
    );
  }
);

it('recovery-only execution releases unsigned reservations without signing or starting any phase', async () => {
  const f = setup();
  f.action.state = 'RESERVED';
  jest.mocked(readForgeSettings).mockResolvedValueOnce({
    ...(await readForgeSettings(testConfig)),
    automation_enabled: false
  });
  await new DropForgeWorker(
    testConfig,
    f.repository,
    f.chain as unknown as LaunchChain,
    f.signer
  ).tick();
  expect(f.action.state).toBe('PENDING');
  expect(f.pending.launch_id).toBeNull();
  expect(f.signer.sign).not.toHaveBeenCalled();
  expect(f.chain.broadcast).not.toHaveBeenCalled();
});

it('preserves an explicit operator pause after finalized recovery instead of reopening scheduled execution', async () => {
  const f = setup();
  await f.start();
  f.record.state = 'PAUSED';
  await f.request('CANCEL');
  f.ack();
  await f.recovery.tick('launch');
  f.mined(f.action.recovery!.attempts[1].hash!);
  await f.recovery.tick('launch');
  expect(f.pending.launch_id).toBeNull();
  expect(f.record.state).toBe('PAUSED');
});
