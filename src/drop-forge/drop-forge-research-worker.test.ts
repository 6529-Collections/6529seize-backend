import { Transaction } from 'ethers';
import { airdropAttempts } from '@/drop-forge/drop-forge.airdrops.repository';
import { MEMES_CONTRACT } from '@/constants';
import { DropForgeWorker } from '@/drop-forge/drop-forge.worker';
import { DropForgeRepository } from '@/drop-forge/drop-forge.repository';
import {
  ChainReceipt,
  claimAbi,
  encodeLaunchAction,
  LaunchChain
} from '@/drop-forge/drop-forge.chain';
import {
  LaunchRecord,
  LaunchRpcReadError,
  LaunchSafetyError,
  SupplyEvidenceError
} from '@/drop-forge/drop-forge.types';
import {
  buildLaunchPlan,
  SUBMISSION_CUTOFF_SECONDS
} from '@/drop-forge/drop-forge.plan';
import {
  testConfig,
  testPlan,
  testSource,
  testWallet
} from '@/drop-forge/drop-forge.test-fixtures';
import {
  isResearchAirdrop,
  researchAirdropAmount,
  verifyResearchSupply
} from '@/drop-forge/drop-forge.research';
import { mintingClaimActionsDb } from '@/api/minting-claims/minting-claim-actions.db';
import { FINALIZED_INDEXING_LAG_WARNING } from '@/drop-forge/drop-forge.supply';

jest.mock('@/drop-forge/drop-forge.settings', () => ({
  ...jest.requireActual('@/drop-forge/drop-forge.settings'),
  readForgeSettings: jest.fn(async () => ({
    revision: 1,
    automation_enabled: true,
    pay_artist_enabled: true
  }))
}));

jest.mock('@/api/minting-claims/minting-claim-actions.db', () => ({
  mintingClaimActionsDb: {
    upsertAction: jest.fn().mockResolvedValue(undefined)
  }
}));

it.each([
  ['INITIALIZE', null],
  ['AIRDROP', 'new-block']
] as const)(
  'settles %s after six confirmations and stops if its receipt changes',
  async (kind, replacementBlock) => {
    const {
      worker,
      data,
      record,
      pending,
      chain,
      acknowledge,
      signer,
      save,
      workerProgressSave
    } = setup();
    const index = data.actions.findIndex(
      (action) => action.kind === kind && action.phase === 0
    );
    const action = data.actions[index];
    const next = data.actions[index + 1];
    Object.assign(action, { state: 'SIGNED', hash: 'original-transaction' });
    next.state = 'PENDING';
    pending.launch_id = record.id;
    pending.action_id = action.id;
    chain.now.mockResolvedValue(action.due);
    chain.completed.mockResolvedValue(null);
    const receipt: ChainReceipt = {
      status: 1,
      blockNumber: 101,
      blockHash: 'original-block',
      confirmations: 5
    };
    chain.receipt.mockResolvedValue(receipt);

    await worker.tick(record.id);
    expect(action).toMatchObject({ state: 'SIGNED', confirmations: 5 });
    expect(pending.action_id).toBe(action.id);
    expect(workerProgressSave).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();

    chain.receipt.mockResolvedValue({ ...receipt, confirmations: 6 });
    await worker.tick(record.id);
    expect(action.state).toBe('CONFIRMED');
    expect(action.confirmations).toBeUndefined();
    expect(pending.action_id).toBeNull();
    expect(save).toHaveBeenCalled();

    acknowledge();
    chain.now.mockResolvedValue(next.due);
    chain.receipt.mockResolvedValue(
      replacementBlock
        ? { ...receipt, confirmations: 7, blockHash: replacementBlock }
        : null
    );
    await worker.tick(record.id);
    expect(record.error).toContain('no longer canonical');
    expect(record.state).toBe('BLOCKED');
    expect(next.state).toBe('PENDING');
    expect(signer.sign).not.toHaveBeenCalled();
  }
);

it('records newer airdrop confirmations without advancing the launch revision while settlement verification is deferred', async () => {
  const {
    worker,
    data,
    record,
    pending,
    chain,
    acknowledge,
    save,
    workerProgressSave
  } = setup();
  save.mockImplementation(async (launch: LaunchRecord) => {
    launch.revision++;
  });
  const action = data.actions.find(
    (item) => item.kind === 'AIRDROP' && item.phase === 0
  )!;
  Object.assign(action, {
    state: 'SIGNED',
    hash: 'airdrop-transaction',
    confirmations: 5
  });
  pending.launch_id = record.id;
  pending.action_id = action.id;
  chain.now.mockResolvedValue(action.due);
  const receipt: ChainReceipt = {
    status: 1,
    blockNumber: 101,
    blockHash: 'canonical',
    confirmations: 6
  };
  chain.receipt.mockResolvedValue(receipt);
  chain.verifySettlement.mockRejectedValueOnce(
    new SupplyEvidenceError(
      { status: 'WAITING', checked_at: 1, block_number: 101 },
      'Waiting for finalized supply'
    )
  );

  await worker.tick(record.id);
  expect(save).toHaveBeenCalledTimes(1);
  expect(workerProgressSave).not.toHaveBeenCalled();
  expect(action).toMatchObject({ state: 'SIGNED', confirmations: 6 });
  expect(pending.action_id).toBe(action.id);
  const revision = record.revision;

  acknowledge();
  chain.receipt.mockResolvedValue({ ...receipt, confirmations: 7 });
  await worker.tick(record.id);
  expect(chain.verifySettlement).toHaveBeenCalledTimes(1);
  expect(action).toMatchObject({ state: 'SIGNED', confirmations: 7 });
  expect(pending.action_id).toBe(action.id);
  expect(record.revision).toBe(revision);
  expect(workerProgressSave).toHaveBeenCalledTimes(1);

  await worker.tick(record.id);
  expect(record.revision).toBe(revision);
  expect(workerProgressSave).toHaveBeenCalledTimes(1);
});

it.each(['UPDATE', 'METADATA', 'PAY_ARTIST'] as const)(
  'keeps %s pending at eleven confirmations',
  async (kind) => {
    const { worker, data, record, pending, chain } = setup();
    const action = data.actions.find((item) => item.kind === kind) ?? {
      ...data.actions[0],
      kind,
      id: 'metadata'
    };
    if (kind === 'METADATA') data.actions.push(action);
    Object.assign(action, { state: 'SIGNED', hash: 'original-transaction' });
    pending.launch_id = record.id;
    pending.action_id = action.id;
    chain.now.mockResolvedValue(action.due);
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 101,
      blockHash: 'original-block',
      confirmations: 11
    });

    await worker.tick(record.id);

    expect(action.state).toBe('SIGNED');
    expect(pending.action_id).toBe(action.id);
  }
);

function setup(total = 287) {
  const config = { ...testConfig, creator: MEMES_CONTRACT };
  const source = { ...testSource, edition: 305 };
  const data = buildLaunchPlan(config, 1, testPlan, source, 0);
  const research = data.actions.find(isResearchAirdrop)!;
  data.actions
    .filter((action) => !isResearchAirdrop(action))
    .forEach((action) => {
      action.state = 'CONFIRMED';
    });
  const record: LaunchRecord = {
    id: 'launch',
    revision: 1,
    state: 'RUNNING',
    error: null,
    data,
    updated_at: 0
  };
  const pending = {
    launch_id: null as string | null,
    action_id: null as string | null
  };
  let now = research.due - 1;
  let receipt = false;
  const chain = {
    verifySettlement: jest.fn().mockResolvedValue(undefined),
    now: jest.fn(async () => now),
    nonce: jest.fn().mockResolvedValue(0),
    completed: jest.fn(async () =>
      researchAirdropAmount(total, data.edition_size) === 0 ? { total } : null
    ),
    prepare: jest.fn(async () => {
      verifyResearchSupply(data, research, total, now, true);
      return Transaction.from({
        to: data.proxy,
        chainId: data.chain_id,
        nonce: 0,
        data: encodeLaunchAction(data, research),
        value: BigInt(0),
        gasLimit: BigInt(50000),
        gasPrice: BigInt(1)
      }).unsignedSerialized;
    }),
    verify: jest.fn(async () =>
      verifyResearchSupply(data, research, total, now, false)
    ),
    receipt: jest.fn<Promise<ChainReceipt | null>, [string]>(async () =>
      receipt
        ? {
            status: 1,
            blockNumber: 100,
            blockHash: 'canonical',
            confirmations: 12
          }
        : null
    ),
    broadcast: jest.fn().mockResolvedValue(undefined)
  };
  const save = jest.fn().mockResolvedValue(undefined);
  const workerProgressSave = jest.fn().mockResolvedValue(undefined);
  const repository = {
    wallet: async (
      _: string,
      operation: (value: typeof pending, ctx: object) => Promise<unknown>
    ) => operation(pending, {}),
    active: async () => [record],
    find: async () => record,
    lockLaunch: async () => record,
    save,
    saveConfirmationProgress: workerProgressSave,
    source: async () => source
  } as unknown as DropForgeRepository;
  const signer = {
    sign: jest.fn(async (unsigned: string) =>
      testWallet.signTransaction(Transaction.from(unsigned))
    )
  };
  const worker = new DropForgeWorker(
    config,
    repository,
    chain as LaunchChain,
    signer
  );
  const acknowledge = () =>
    data.events.forEach((event) => {
      event.drop_id = 'posted';
    });
  return {
    worker,
    data,
    research,
    record,
    pending,
    signer,
    chain,
    repository,
    save,
    workerProgressSave,
    acknowledge,
    advance: (seconds: number) => {
      now += seconds;
    },
    restart: () =>
      new DropForgeWorker(config, repository, chain as LaunchChain, signer),
    start: () => {
      now = research.due;
    },
    confirm: () => {
      receipt = true;
      total = 305;
    }
  };
}
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(airdropAttempts, 'list').mockResolvedValue([]);
});
afterEach(() => jest.restoreAllMocks());

it('stops before preparing or signing without a transactional reservation check', async () => {
  const { worker, start, chain, signer } = setup();
  start();
  jest.mocked(airdropAttempts.list).mockRestore();
  await expect(worker.tick()).rejects.toThrow(
    'Airdrop reservation requires a transaction'
  );
  expect(chain.prepare).not.toHaveBeenCalled();
  expect(signer.sign).not.toHaveBeenCalled();
  expect(chain.broadcast).not.toHaveBeenCalled();
});

it('reports a closed execution window after wallet retries are exhausted', async () => {
  const { worker, research, record, chain, advance, start } = setup();
  const cutoff = research.deadline - SUBMISSION_CUTOFF_SECONDS;
  start();
  advance(cutoff - research.due);
  record.data.wallet_blocks = {
    'post-mint': {
      reason: 'INSUFFICIENT_ETH',
      attempts: 2,
      retry_at: null,
      exhaustion_reported: true
    }
  };
  await worker.tick();
  expect(chain.prepare).not.toHaveBeenCalled();
  expect(research.window_reported).toBe(true);
  expect(record.data.events.filter((event) => event.error)).toMatchObject([
    {
      content: expect.stringContaining('Safe execution window closed'),
      audit_only: undefined
    }
  ]);
});

it('reports new verified airdrops after a Phase 0 reservation expires', async () => {
  const { worker, record, pending, chain, signer, confirm } = setup();
  const airdrop = record.data.actions.find(
    (action) => action.kind === 'AIRDROP' && action.phase === 0
  )!;
  const team: typeof airdrop = {
    ...airdrop,
    id: 'phase-0-team',
    label: 'Airdrop - Team',
    state: 'PENDING'
  };
  record.data.actions.splice(record.data.actions.indexOf(airdrop) + 1, 0, team);
  airdrop.state = 'RESERVED';
  pending.launch_id = record.id;
  pending.action_id = airdrop.id;
  chain.now.mockResolvedValue(airdrop.deadline - SUBMISSION_CUTOFF_SECONDS);
  await worker.tick();
  expect(signer.sign).not.toHaveBeenCalled();
  expect(airdrop.state).toBe('PENDING');
  const phaseProgress = () =>
    record.data.events.filter(
      (event) => !event.audit_only && event.phase_incomplete_summary === 0
    );
  expect(phaseProgress()).toHaveLength(1);
  expect(phaseProgress()[0].content).toContain('Initialized');
  expect(phaseProgress()[0].content).not.toContain('Team airdrops');

  team.state = 'SIGNED';
  team.hash = '0x' + '1'.repeat(64);
  pending.launch_id = record.id;
  pending.action_id = team.id;
  confirm();
  await worker.tick();

  expect(team.state).toBe('CONFIRMED');
  expect(phaseProgress()).toHaveLength(2);
  expect(phaseProgress()[1].content).toContain(
    `[Team airdrops](https://sepolia.etherscan.io/tx/${team.hash}) · 1 card`
  );
  expect(signer.sign).not.toHaveBeenCalled();
});

it('waits for Research instead of finishing at the Public update, then signs one eighteen-token intent and mirrors completion', async () => {
  const {
    worker,
    research,
    record,
    pending,
    signer,
    chain,
    acknowledge,
    start,
    confirm
  } = setup();
  await worker.tick();
  expect(record.state).toBe('RUNNING');
  expect(chain.prepare).not.toHaveBeenCalled();
  start();
  await worker.tick();
  expect(research.state).toBe('RESERVED');
  acknowledge();
  await worker.tick();
  expect(research.state).toBe('SIGNED');
  expect(signer.sign).toHaveBeenCalledTimes(1);
  const args = claimAbi.decodeFunctionData(
    'airdrop',
    Transaction.from(research.signed_tx!).data
  );
  expect(args[3]).toEqual([BigInt(18)]);
  await worker.tick();
  expect(signer.sign).toHaveBeenCalledTimes(1);
  confirm();
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
  expect(pending.launch_id).toBeNull();
  expect(mintingClaimActionsDb.upsertAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'RESEARCH_AIRDROP', completed: true }),
    expect.anything()
  );
  acknowledge();
  await worker.tick();
  expect(record.state).toBe('COMPLETED');
  expect(signer.sign).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
  'keeps mined Research reserved through a supply wait and restart (receipt still present: %s)',
  async (receiptPresent) => {
    const f = setup();
    f.start();
    await f.worker.tick();
    f.acknowledge();
    await f.worker.tick();
    const hash = f.research.hash;
    f.confirm();
    f.advance(61);
    f.chain.verifySettlement.mockRejectedValueOnce(
      new SupplyEvidenceError(
        { status: 'WAITING', checked_at: 1 },
        'Indexing lag',
        'INDEXING'
      )
    );
    f.acknowledge();
    await f.restart().tick();
    expect(f.research.state).toBe('SIGNED');
    expect(f.data.events.filter((event) => event.error)).toEqual([]);
    expect(f.research.settlement_retry_at).toBe((await f.chain.now()) + 60);
    expect(f.pending.launch_id).toBe(f.record.id);
    expect(f.research.hash).toBe(hash);
    f.advance(61);
    f.acknowledge();
    if (!receiptPresent) f.chain.receipt.mockResolvedValueOnce(null);
    await f.restart().tick();
    if (receiptPresent) {
      expect(f.research.state).toBe('CONFIRMED');
      expect(f.pending.launch_id).toBeNull();
    } else {
      expect(f.research.state).toBe('SIGNED');
      expect(f.record.error).toContain('receipt disappeared');
      expect(f.pending.launch_id).toBe(f.record.id);
    }
    expect(f.signer.sign).toHaveBeenCalledTimes(1);
    expect(f.chain.broadcast).toHaveBeenCalledTimes(1);
  }
);

it('blocks unexpected confirmed delivery evidence and keeps its reservation for operator recovery', async () => {
  const f = setup();
  f.start();
  await f.worker.tick();
  f.acknowledge();
  await f.worker.tick();
  f.confirm();
  f.advance(61);
  f.chain.verifySettlement.mockRejectedValue(
    new LaunchSafetyError('Wrong research mint recipient')
  );
  f.acknowledge();
  await f.worker.tick();
  expect(f.record.state).toBe('BLOCKED');
  expect(f.research.state).toBe('SIGNED');
  expect(f.pending.launch_id).toBe(f.record.id);
  f.advance(1000);
  f.acknowledge();
  await f.worker.tick();
  expect(f.chain.verifySettlement).toHaveBeenCalledTimes(1);
  expect(f.signer.sign).toHaveBeenCalledTimes(1);
});
it('observes confirmed manual Research with its transaction link without signing or broadcasting', async () => {
  const {
    worker,
    data,
    record,
    research,
    signer,
    chain,
    acknowledge,
    start,
    confirm
  } = setup(305);
  data.manual_transactions = [
    {
      hash: 'manual-research',
      action: 'RESEARCH_AIRDROP',
      method: 'airdrop',
      state: 'CONFIRMED',
      block_number: 100,
      block_hash: 'canonical'
    }
  ];
  confirm();
  start();
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
  expect(research.observed).toBe(true);
  expect(research.hash).toBe('manual-research');
  expect(signer.sign).not.toHaveBeenCalled();
  expect(chain.broadcast).not.toHaveBeenCalled();
  acknowledge();
  await worker.tick();
  expect(record.state).toBe('COMPLETED');
});

function expiredManualResearch(total: number) {
  const fixture = setup(total);
  const { data, record, research, chain, advance, start } = fixture;
  start();
  advance(research.deadline - research.due + 3600);
  research.manual_hashes = ['manual-research'];
  research.credited_tokens = 127;
  research.window_reported = true;
  research.attempt_error = 'Safe execution window closed';
  data.wallet_blocks = {
    'post-mint': { reason: 'ADMIN_REQUIRED', attempts: 2, retry_at: null }
  };
  data.manual_transactions = [
    {
      hash: 'manual-research',
      action: 'RESEARCH_AIRDROP',
      method: 'airdrop',
      state: 'CONFIRMED',
      block_number: 100,
      block_hash: 'canonical'
    }
  ];
  chain.receipt.mockResolvedValue({
    status: 1,
    blockNumber: 100,
    blockHash: 'canonical',
    confirmations: 12
  });
  return { ...fixture, record };
}

it.each(['RUNNING', 'BLOCKED'] as const)(
  'clears obsolete #584 indexing errors while a %s launch waits for manual Research finality',
  async (state) => {
    const { worker, research, record, chain, signer, advance } =
      expiredManualResearch(305);
    record.state = state;
    if (state === 'BLOCKED') record.error = FINALIZED_INDEXING_LAG_WARNING;
    chain.completed.mockImplementationOnce(async () => {
      const evidence = {
        status: 'WAITING' as const,
        block_number: 99,
        checked_at: 1
      };
      research.supply_evidence = evidence;
      throw new SupplyEvidenceError(
        evidence,
        'Waiting for finalized post-mint evidence',
        'FINALITY'
      );
    });
    await worker.tick();
    expect(research.state).toBe('PENDING');
    expect(record.state).toBe(state === 'BLOCKED' ? 'PAUSED' : state);
    expect(record.error).toBeNull();
    expect(research.research_recheck?.failures).toBe(0);
    expect(record.data.events).toEqual([]);
    expect(record.data.wallet_blocks).toHaveProperty('post-mint');

    advance(60);
    await worker.tick();
    expect(research).toMatchObject({
      state: 'CONFIRMED',
      observed: true,
      hash: 'manual-research',
      credited_tokens: 127
    });
    expect(research.attempt_error).toBeUndefined();
    expect(record.data.wallet_blocks).toEqual({});
    expect(record.state).toBe('COMPLETED');
    expect(record.error).toBeNull();
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
  }
);

it('does not count normal finality as failed Research checks or repeated delivery attempts', async () => {
  const { worker, research, record, chain, advance, signer } =
    expiredManualResearch(305);
  chain.completed.mockRejectedValue(
    new SupplyEvidenceError(
      { status: 'WAITING', checked_at: 1 },
      'Waiting for finality',
      'FINALITY'
    )
  );
  for (let minute = 0; minute <= 15; minute++) {
    await worker.tick();
    expect(research.research_recheck).toMatchObject({
      failures: 0,
      retry_at: (await chain.now()) + 60
    });
    advance(60);
  }
  expect(record.data.events).toEqual([]);
  expect(chain.prepare).not.toHaveBeenCalled();
  expect(signer.sign).not.toHaveBeenCalled();
});

it('immediately flags a real manual Research accounting discrepancy', async () => {
  const { worker, record, research, chain } = expiredManualResearch(305);
  chain.completed.mockRejectedValue(
    new SupplyEvidenceError(
      { status: 'WAITING', checked_at: 1, db_total: 300, rpc_total: 305 },
      'Mint accounting mismatch',
      'INVALID'
    )
  );
  await worker.tick();
  expect(record.data.events).toMatchObject([
    {
      error: true,
      content: expect.stringContaining('Mint accounting mismatch')
    }
  ]);
  expect(research.research_review_block).toBe(100);
  expect(chain.prepare).not.toHaveBeenCalled();
});

it('preserves the supply wait when the pre-broadcast clock refresh fails', async () => {
  const f = setup();
  f.start();
  await f.worker.tick();
  f.acknowledge();
  const verify = f.chain.verify.getMockImplementation()!;
  f.chain.verify.mockImplementation(async () => {
    if (f.research.state !== 'SIGNED') return verify();
    f.chain.now.mockRejectedValueOnce(
      new LaunchRpcReadError('Clock unavailable')
    );
    throw new SupplyEvidenceError(
      { status: 'WAITING', checked_at: Date.now() },
      'Waiting for indexing',
      'INDEXING'
    );
  });
  await f.worker.tick();
  expect(f.research).toMatchObject({
    state: 'SIGNED',
    retry_at: (await f.chain.now()) + 60,
    supply_evidence: { wait_for: 'INDEXING' }
  });
  expect(f.pending.launch_id).toBe(f.record.id);
  expect(f.chain.broadcast).not.toHaveBeenCalled();
  expect(f.data.events.filter((event) => event.error)).toEqual([]);
});

it.each([true, false])(
  'watches an acknowledged broadcast through the cutoff without resending (mined: %s)',
  async (mined) => {
    const f = setup();
    f.start();
    await f.worker.tick();
    f.acknowledge();
    f.advance(
      f.research.deadline -
        SUBMISSION_CUTOFF_SECONDS -
        (await f.chain.now()) -
        10
    );
    await f.worker.tick();
    expect(f.chain.broadcast).toHaveBeenCalledTimes(1);
    const hash = f.research.hash;
    f.acknowledge();
    f.advance(10);
    await f.restart().tick();
    f.advance(61);
    await f.restart().tick();
    expect(f.research).toMatchObject({ state: 'SIGNED', hash });
    expect(f.pending.launch_id).toBe(f.record.id);
    expect(f.research.retry_at).toBeUndefined();
    expect(f.record.state).toBe('RUNNING');
    expect(f.data.events.filter((event) => event.error)).toEqual([]);
    if (mined) f.confirm();
    f.advance(f.research.deadline - (await f.chain.now()));
    await f.restart().tick();
    if (mined) {
      expect(f.research.state).toBe('CONFIRMED');
      expect(f.pending.launch_id).toBeNull();
    } else {
      expect(f.record.state).toBe('BLOCKED');
      expect(f.record.error).toContain('Execution deadline reached');
      expect(f.pending.launch_id).toBe(f.record.id);
    }
    expect(f.chain.broadcast).toHaveBeenCalledTimes(1);
    expect(f.signer.sign).toHaveBeenCalledTimes(1);
  }
);

it('does not treat an unacknowledged broadcast as an accepted submission at cutoff', async () => {
  const f = setup();
  f.start();
  await f.worker.tick();
  f.acknowledge();
  f.chain.broadcast.mockRejectedValueOnce(new Error('RPC timed out'));
  await f.worker.tick();
  expect(f.research.broadcast_possible).toBe(true);
  expect(f.research.broadcast_accepted).toBeUndefined();
  f.acknowledge();
  f.advance(
    f.research.deadline - SUBMISSION_CUTOFF_SECONDS - (await f.chain.now())
  );
  await f.restart().tick();
  expect(f.record.state).toBe('BLOCKED');
  expect(f.record.error).toContain('Execution deadline reached');
  expect(f.pending.launch_id).toBe(f.record.id);
  expect(f.chain.broadcast).toHaveBeenCalledTimes(1);
  expect(f.signer.sign).toHaveBeenCalledTimes(1);
});

it.each(['INDEXING', 'FINALITY', 'READY'] as const)(
  'closes the window when pre-broadcast verification reaches the cutoff (%s)',
  async (result) => {
    const f = setup();
    f.start();
    await f.worker.tick();
    f.acknowledge();
    const verify = f.chain.verify.getMockImplementation()!;
    f.chain.verify.mockImplementation(async () => {
      if (f.research.state !== 'SIGNED') return verify();
      f.advance(
        f.research.deadline - SUBMISSION_CUTOFF_SECONDS - (await f.chain.now())
      );
      if (result !== 'READY')
        throw new SupplyEvidenceError(
          { status: 'WAITING', checked_at: Date.now() },
          result,
          result
        );
    });
    await f.worker.tick();
    expect(f.record.state).toBe('BLOCKED');
    expect(f.record.error).toContain('Execution deadline reached');
    expect(f.research).toMatchObject({
      state: 'SIGNED',
      window_reported: true,
      hash: expect.any(String)
    });
    expect(f.research.retry_at).toBeUndefined();
    expect(f.pending.launch_id).toBe(f.record.id);
    expect(f.chain.broadcast).not.toHaveBeenCalled();
  }
);

it('warns once when an indexing gap threatens a scheduled delivery before ten minutes elapse', async () => {
  const f = setup();
  f.start();
  f.advance(f.research.deadline - f.research.due - 210);
  f.chain.completed.mockRejectedValue(
    new SupplyEvidenceError(
      { status: 'WAITING', checked_at: 1 },
      'Indexing',
      'INDEXING'
    )
  );
  await f.worker.tick();
  f.acknowledge();
  f.advance(60);
  await f.restart().tick();
  expect(f.data.events).toMatchObject([
    { error: true, content: expect.stringContaining('deadline') }
  ]);
  expect(f.chain.prepare).not.toHaveBeenCalled();
  expect(f.signer.sign).not.toHaveBeenCalled();
});

it('closes an already settled blocked launch on a targeted delivery exactly once', async () => {
  const { worker, research, record, chain, signer, save } =
    expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';

  await worker.tick(record.id);
  expect(record.state).toBe('COMPLETED');
  await worker.tick(record.id);

  expect(record.error).toBeNull();
  expect(record.data.events.map(({ content }) => content)).toEqual([
    'Launch complete. Final supply verified after the manual Research airdrop.'
  ]);
  expect(chain.receipt).toHaveBeenCalledWith('manual-research');
  expect(chain.receipt).toHaveBeenCalledTimes(1);
  expect(chain.completed).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledTimes(1);
  expect(signer.sign).not.toHaveBeenCalled();
  expect(chain.broadcast).not.toHaveBeenCalled();
});

it('keeps a settled blocked launch blocked while a manual proof still needs review', async () => {
  const { worker, research, record, data, chain, signer, save } =
    expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';
  data.manual_transactions!.push({
    hash: 'unverified-manual-transaction',
    state: 'PENDING',
    verification_error: 'Manual transaction needs review'
  });

  await worker.tick(record.id);

  expect(record.state).toBe('BLOCKED');
  expect(record.error).toBe(FINALIZED_INDEXING_LAG_WARNING);
  expect(chain.receipt).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(signer.sign).not.toHaveBeenCalled();
});

it('leaves other blocked reasons in place when all actions are settled', async () => {
  const { worker, research, record, chain, save } = expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = 'Operator review required';
  research.state = 'CONFIRMED';

  await worker.tick(record.id);

  expect(record.state).toBe('BLOCKED');
  expect(record.error).toBe('Operator review required');
  expect(chain.receipt).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it.each([
  { reason: 'missing', receipt: null },
  {
    reason: 'reverted',
    receipt: { status: 0, blockHash: 'first', confirmations: 12 }
  },
  {
    reason: 'replaced',
    receipt: { status: 1, blockHash: 'other', confirmations: 12 }
  },
  {
    reason: 'shallow',
    receipt: { status: 1, blockHash: 'first', confirmations: 5 }
  },
  {
    reason: 'verified',
    receipt: { status: 1, blockHash: 'first', confirmations: 6 }
  }
])(
  'checks an earlier manual partial credit at closure ($reason)',
  async ({ reason, receipt }) => {
    const { worker, research, record, data, chain, signer } =
      expiredManualResearch(305);
    record.state = 'PAUSED';
    research.state = 'CONFIRMED';
    research.hash = 'manual-research';
    research.block_hash = 'canonical';
    research.manual_hashes!.unshift('first-credit');
    data.manual_transactions!.unshift({
      hash: 'first-credit',
      action: 'RESEARCH_AIRDROP',
      method: 'airdrop',
      state: 'CONFIRMED',
      block_number: 80,
      block_hash: 'first'
    });
    chain.receipt.mockImplementation(async (hash) =>
      hash === 'first-credit'
        ? receipt && { ...receipt, blockNumber: 80 }
        : {
            status: 1,
            blockNumber: 100,
            blockHash: 'canonical',
            confirmations: 12
          }
    );
    await worker.tick(record.id);
    expect(chain.receipt).toHaveBeenCalledWith('first-credit');
    expect(chain.receipt).toHaveBeenCalledTimes(2);
    if (reason === 'verified') expect(record.state).toBe('COMPLETED');
    else {
      expect(record.state).toBe('BLOCKED');
      expect(record.error).toContain(
        'manual transaction is no longer canonical'
      );
    }
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
  }
);

it('detects a removed Research receipt mined after the artist payment', async () => {
  const { worker, research, record, data, chain, signer, save } =
    expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';
  research.hash = 'automated-research';
  research.block_number = 200;
  research.block_hash = 'research-block';
  const payment = data.actions.find((action) => action.kind === 'PAY_ARTIST')!;
  payment.hash = 'manual-payment';
  payment.block_number = 100;
  payment.block_hash = 'payment-block';
  data.manual_transactions = [
    {
      action: 'PAY_ARTIST',
      hash: payment.hash,
      state: 'CONFIRMED',
      block_number: payment.block_number,
      block_hash: payment.block_hash
    }
  ];
  chain.receipt.mockImplementation(async (hash) =>
    hash === 'manual-payment'
      ? {
          status: 1,
          blockNumber: 100,
          blockHash: 'payment-block',
          confirmations: 12
        }
      : null
  );

  await worker.tick(record.id);
  await worker.tick(record.id);

  expect(record.state).toBe('BLOCKED');
  expect(record.error).toContain('no longer canonical');
  expect(chain.receipt).toHaveBeenCalledWith('automated-research');
  expect(chain.receipt).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledTimes(1);
  expect(signer.sign).not.toHaveBeenCalled();
});

it('retains the indexing block and retries a targeted receipt read failure', async () => {
  const { worker, research, record, chain, save } = expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';
  const unavailable = new LaunchRpcReadError('Receipt temporarily unavailable');
  chain.receipt.mockRejectedValueOnce(unavailable);

  await expect(worker.tick(record.id)).rejects.toBe(unavailable);

  expect(record.state).toBe('BLOCKED');
  expect(record.error).toBe(FINALIZED_INDEXING_LAG_WARNING);
  expect(record.data.events).toEqual([]);
  expect(save).not.toHaveBeenCalled();
});

it('continues a wallet sweep after a settled indexing block hits a transient receipt error', async () => {
  const { worker, research, record, data, chain, repository, save } =
    expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';
  data.manual_transactions!.push({ hash: 'unmined', state: 'PENDING' });
  chain.receipt.mockRejectedValueOnce(
    new LaunchRpcReadError('Receipt temporarily unavailable')
  );
  const next = setup(305);
  next.record.id = 'next-launch';
  next.research.state = 'CONFIRMED';
  repository.active = async () => [record, next.record];
  repository.lockLaunch = async (id) =>
    id === record.id ? record : next.record;

  await worker.tick();

  expect(record.state).toBe('BLOCKED');
  expect(record.error).toBe(FINALIZED_INDEXING_LAG_WARNING);
  expect(record.data.events).toEqual([]);
  expect(next.record.state).toBe('COMPLETED');
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(next.record, {});
});

it('preserves the indexing block and retries after a database deadlock reading the source', async () => {
  const { worker, research, record, repository, save } =
    expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';
  const deadlock = Object.assign(new Error('Source read failed'), {
    driverError: { errno: 1213 }
  });
  repository.source = jest
    .fn(repository.source)
    .mockRejectedValueOnce(deadlock);

  await expect(worker.tick(record.id)).rejects.toBe(deadlock);
  expect(record.error).toBe(FINALIZED_INDEXING_LAG_WARNING);
  expect(save).not.toHaveBeenCalled();

  await worker.tick(record.id);
  expect(record.state).toBe('COMPLETED');
  expect(save).toHaveBeenCalledTimes(1);
});

it.each([
  { code: 'ER_LOCK_WAIT_TIMEOUT', targeted: true },
  { code: 'PROTOCOL_CONNECTION_LOST', targeted: false }
])(
  'rolls back a $code while writing completion flags',
  async ({ code, targeted }) => {
    const { worker, research, record, save } = expiredManualResearch(305);
    record.state = 'BLOCKED';
    record.error = FINALIZED_INDEXING_LAG_WARNING;
    research.state = 'CONFIRMED';
    const unavailable = Object.assign(
      new Error('Completion flag write failed'),
      { code }
    );
    jest
      .mocked(mintingClaimActionsDb.upsertAction)
      .mockRejectedValueOnce(unavailable);

    await expect(worker.tick(targeted ? record.id : undefined)).rejects.toBe(
      unavailable
    );
    expect(record.state).toBe('BLOCKED');
    expect(record.error).toBe(FINALIZED_INDEXING_LAG_WARNING);
    expect(record.data.events).toEqual([]);
    expect(save).not.toHaveBeenCalled();

    await worker.tick(record.id);
    expect(record.state).toBe('COMPLETED');
    expect(save).toHaveBeenCalledTimes(1);
  }
);

it('records a permanent completion failure and stops treating it as indexing lag', async () => {
  const { worker, research, record, chain, save } = expiredManualResearch(305);
  record.state = 'BLOCKED';
  record.error = FINALIZED_INDEXING_LAG_WARNING;
  research.state = 'CONFIRMED';
  const invalid = Object.assign(new Error('Invalid completion data'), {
    code: 'ER_DUP_ENTRY'
  });
  const upsertAction = jest.mocked(mintingClaimActionsDb.upsertAction);
  upsertAction.mockRejectedValueOnce(invalid);

  await worker.tick(record.id);
  await worker.tick(record.id);

  expect(record.state).toBe('BLOCKED');
  expect(record.error).toBe('Manual transaction reconciliation failed');
  expect(record.data.events.map(({ content }) => content)).toEqual([
    'Manual transaction reconciliation failed'
  ]);
  expect(chain.receipt).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
});

it('reports a real shortfall once when expired Research supply includes the manual delivery', async () => {
  const { worker, research, record, chain, acknowledge, signer } =
    expiredManualResearch(304);
  chain.completed.mockImplementation(async () => {
    research.supply_evidence = {
      status: 'VERIFIED',
      block_number: 100,
      checked_at: 1,
      rpc_total: 304,
      db_total: 304
    };
    return null;
  });
  await worker.tick();
  acknowledge();
  await worker.tick();
  expect(research.state).toBe('PENDING');
  expect(research.research_review_block).toBe(100);
  expect(record.data.events.filter((event) => event.error)).toEqual([
    expect.objectContaining({
      content: expect.stringContaining('target is still short by 1')
    })
  ]);
  expect(signer.sign).not.toHaveBeenCalled();
});

it('waits for the Research due time after an early manual receipt', async () => {
  const { record, worker, research, chain, advance } =
    expiredManualResearch(305);
  advance(-(research.deadline - research.due + 3601));
  await worker.tick();
  expect(chain.completed).not.toHaveBeenCalled();
  expect(research.research_review_block).toBeUndefined();
  expect(record.data.events).toEqual([]);

  advance(1);
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
});

it('does not count a chain clock failure before manual Research is due', async () => {
  const { worker, research, record, chain, advance } =
    expiredManualResearch(305);
  record.state = 'PAUSED';
  advance(-(research.deadline - research.due + 3601));
  const wallClock = jest
    .spyOn(Date, 'now')
    .mockReturnValue((research.due - 1) * 1000);
  chain.now
    .mockResolvedValueOnce(research.due - 1)
    .mockRejectedValueOnce(new LaunchRpcReadError('Chain clock timed out'));

  try {
    await worker.tick();
    expect(research.research_recheck).toBeUndefined();
    expect(research.research_review_block).toBeUndefined();
    expect(record.data.events).toEqual([]);
    expect(chain.completed).not.toHaveBeenCalled();
  } finally {
    wallClock.mockRestore();
  }

  advance(1);
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
});

it('alerts once during a verification outage and later settles the same Research receipt', async () => {
  const { worker, research, record, chain, acknowledge, advance, signer } =
    expiredManualResearch(305);
  record.state = 'PAUSED';
  chain.completed.mockRejectedValue(
    new SupplyEvidenceError(
      { status: 'WAITING', checked_at: 1, block_number: 100 },
      'RPC verification timed out'
    )
  );
  for (const delay of [60, 300, 900, 900, 900]) {
    const now = await chain.now();
    await worker.tick();
    expect(research.research_recheck?.retry_at).toBe(now + delay);
    expect(record.data.events).toEqual([]);
    advance(delay);
  }
  await worker.tick();
  expect(research.research_review_block).toBeUndefined();
  expect(research.research_recheck?.failures).toBe(6);
  expect(record.data.events).toEqual([
    expect.objectContaining({
      error: true,
      content: expect.stringContaining('Unable to verify finalized supply')
    })
  ]);
  acknowledge();
  advance(900);
  await worker.tick();
  expect(record.data.events).toHaveLength(1);
  expect(research.research_recheck?.failures).toBe(6);

  advance(900);
  chain.completed.mockResolvedValueOnce({ total: 305 });
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
  expect(research.research_recheck).toBeUndefined();
  expect(chain.completed).toHaveBeenCalledTimes(8);
  expect(signer.sign).not.toHaveBeenCalled();
});

it.each([
  new LaunchRpcReadError('RPC verification timed out'),
  Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
])(
  'backs off a temporary Research RPC failure without blocking the launch (%s)',
  async (failure) => {
    const { worker, research, record, chain, advance } =
      expiredManualResearch(305);
    chain.completed.mockRejectedValueOnce(failure);
    await worker.tick();
    expect(record.state).toBe('RUNNING');
    expect(research.research_review_block).toBeUndefined();
    expect(research.research_recheck?.failures).toBe(1);
    expect(record.data.events).toEqual([]);

    advance(60);
    await worker.tick();
    expect(research.state).toBe('CONFIRMED');
  }
);

it('keeps Research backoff when the chain clock is still unavailable for scheduling', async () => {
  const { worker, research, record, chain, advance, signer } =
    expiredManualResearch(305);
  const now = await chain.now();
  const wallClock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  const offline = Object.assign(new Error('socket hang up'), {
    code: 'ECONNRESET'
  });
  chain.now
    .mockResolvedValueOnce(now)
    .mockRejectedValueOnce(offline)
    .mockRejectedValueOnce(offline);

  try {
    await worker.tick();
    expect(record.state).toBe('RUNNING');
    expect(research.research_recheck).toMatchObject({
      failures: 1,
      retry_at: now + 60
    });
    expect(record.data.events).toEqual([]);
    expect(signer.sign).not.toHaveBeenCalled();
  } finally {
    wallClock.mockRestore();
  }

  advance(60);
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
});

it('preserves verified Research supply when the scheduling clock fails', async () => {
  const { worker, research, record, chain, advance, signer } =
    expiredManualResearch(304);
  const cutoff = research.deadline - SUBMISSION_CUTOFF_SECONDS;
  advance(cutoff - (await chain.now()) - 1);
  chain.completed.mockImplementationOnce(async () => {
    research.supply_evidence = {
      status: 'VERIFIED',
      block_number: 100,
      checked_at: 1,
      rpc_total: 304,
      db_total: 304
    };
    chain.now.mockRejectedValueOnce(
      new LaunchRpcReadError('RPC verification timed out')
    );
    return null;
  });

  await worker.tick();
  expect(record.state).toBe('RUNNING');
  expect(research.research_recheck).toBeUndefined();
  expect(research.research_review_block).toBeUndefined();
  expect(research.supply_evidence?.status).toBe('VERIFIED');
  expect(record.data.events).toEqual([]);
  expect(signer.sign).not.toHaveBeenCalled();
});

it('reports a verified shortfall when the supply check crosses the cutoff', async () => {
  const { worker, research, record, chain, advance, signer } =
    expiredManualResearch(304);
  const cutoff = research.deadline - SUBMISSION_CUTOFF_SECONDS;
  advance(cutoff - (await chain.now()) - 1);
  chain.completed.mockImplementationOnce(async () => {
    research.supply_evidence = {
      status: 'VERIFIED',
      block_number: 100,
      checked_at: 1,
      rpc_total: 304,
      db_total: 304
    };
    advance(1);
    return null;
  });

  await worker.tick();
  expect(research.research_review_block).toBe(100);
  expect(research.research_recheck).toBeUndefined();
  expect(record.data.events).toEqual([
    expect.objectContaining({
      error: true,
      content: expect.stringContaining('target is still short by 1')
    })
  ]);
  expect(signer.sign).not.toHaveBeenCalled();
});

it('flags a confirmed configuration mismatch immediately without scheduling another delivery', async () => {
  const { worker, research, record, chain, signer } =
    expiredManualResearch(305);
  const reason = 'Claim configuration changed before research reconciliation';
  chain.completed.mockRejectedValue(new LaunchSafetyError(reason));
  await worker.tick();
  expect(research.research_review_block).toBe(100);
  expect(research.research_recheck).toBeUndefined();
  expect(record.data.events).toEqual([
    expect.objectContaining({
      error: true,
      content: expect.stringContaining(reason)
    })
  ]);
  expect(signer.sign).not.toHaveBeenCalled();
});

it('waits for other airdrops without spending the Research verification retry budget', async () => {
  const { worker, research, record, chain } = expiredManualResearch(305);
  record.state = 'PAUSED';
  const prerequisite = record.data.actions.find(
    (action) => action.kind === 'AIRDROP' && !isResearchAirdrop(action)
  )!;
  prerequisite.state = 'PENDING';
  await worker.tick();
  expect(chain.completed).not.toHaveBeenCalled();
  expect(research.research_recheck).toBeUndefined();
  expect(record.data.events).toEqual([]);

  prerequisite.state = 'CONFIRMED';
  await worker.tick();
  expect(research.state).toBe('CONFIRMED');
});

it('rechecks a paused launch at the cutoff after initially verifying a shortfall', async () => {
  const { worker, research, record, chain, advance } =
    expiredManualResearch(304);
  const now = await chain.now();
  const cutoff = research.deadline - 120;
  advance(cutoff - now - 1);
  record.state = 'PAUSED';
  chain.completed.mockImplementation(async () => {
    research.supply_evidence = {
      status: 'VERIFIED',
      block_number: 100,
      checked_at: 1,
      rpc_total: 304,
      db_total: 304
    };
    return null;
  });
  await worker.tick();
  expect(research.research_review_block).toBeUndefined();
  expect(record.data.events).toEqual([]);
  advance(1);
  await worker.tick();
  expect(research.research_review_block).toBe(100);
});
