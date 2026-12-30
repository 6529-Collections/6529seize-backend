import { JsonRpcProvider } from 'ethers';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { assertMuseumAirdropCanStart } from '@/drop-forge/drop-forge.operations';
import {
  claimAbi,
  EthereumLaunchChain,
  LaunchChain
} from '@/drop-forge/drop-forge.chain';
import * as supply from '@/drop-forge/drop-forge.supply';
import { deferSupplyVerification } from '@/drop-forge/drop-forge.verification';
import { reconcileManual } from '@/drop-forge/drop-forge.manual';
import { reportPhaseCompletion } from '@/drop-forge/drop-forge.groups';
import { mapLaunch } from '@/drop-forge/drop-forge.service';
import {
  testConfig,
  testLaunchData
} from '@/drop-forge/drop-forge.test-fixtures';
import {
  LaunchRecord,
  SupplyEvidenceError
} from '@/drop-forge/drop-forge.types';
import {
  isResearchAirdrop,
  RESEARCH_AIRDROP_ADDRESS
} from '@/drop-forge/drop-forge.research';
function setup(amount = 2) {
  const data = testLaunchData();
  data.actions[1].recipients[0].amount = amount;
  data.manual_transactions = [{ hash: 'manual-hash', state: 'PENDING' }];
  const record: LaunchRecord = {
    id: 'launch',
    revision: 1,
    state: 'RUNNING',
    error: null,
    data,
    updated_at: 1
  };
  const receipt = {
    status: 1,
    blockNumber: 10,
    blockHash: 'canonical',
    confirmations: 12
  };
  const inspectTransaction = jest.fn().mockResolvedValue({
    receipt,
    calldata: claimAbi.encodeFunctionData('airdrop', [
      data.contract,
      data.claim_id,
      [data.actions[1].recipients[0].address],
      [1]
    ])
  });
  const chain = {
    inspectTransaction,
    receipt: jest.fn().mockResolvedValue(receipt)
  } as unknown as jest.Mocked<LaunchChain>;
  return { record, chain, receipt, inspectTransaction };
}
it('credits only the sent portion and retains the remaining allocation across duplicate reconciliation', async () => {
  const { record, chain } = setup();
  expect(await reconcileManual(record, chain, testConfig)).toBe(true);
  expect(record.data.actions[1].remaining_recipients?.[0].amount).toBe(1);
  expect(record.data.actions[1].state).toBe('PENDING');
  await reconcileManual(record, chain, testConfig);
  expect(chain.inspectTransaction).toHaveBeenCalledTimes(1);
  expect(record.data.actions[1].credited_tokens).toBe(1);
});
it('reports a new partial manual airdrop after an incomplete phase summary', async () => {
  const { record, chain } = setup();
  const [initialize, airdrop] = record.data.actions;
  initialize.state = 'CONFIRMED';
  reportPhaseCompletion(record, airdrop, true);
  await reconcileManual(record, chain, testConfig);
  await reconcileManual(record, chain, testConfig);

  const summaries = record.data.events.filter(
    (event) => !event.audit_only && event.phase_incomplete_summary === 0
  );
  expect(summaries).toHaveLength(2);
  expect(summaries[1].content).toContain(
    '[Phase 0 Subscription Airdrops](https://sepolia.etherscan.io/tx/manual-hash) · 1 card'
  );
  expect(airdrop.state).toBe('PENDING');
});
it('completes a fully credited batch with its canonical transaction evidence', async () => {
  const { record, chain } = setup(1);
  await reconcileManual(record, chain, testConfig);
  expect(record.data.actions[1].state).toBe('CONFIRMED');
  expect(record.data.actions[1].hash).toBe('manual-hash');
  expect(
    record.data.events.some((event) => event.content.includes('manual-hash'))
  ).toBe(true);
});

it('credits a verified Team airdrop while Artist is still confirming', async () => {
  const { record, chain, receipt, inspectTransaction } = setup(1);
  const artist = {
    ...record.data.actions[1],
    id: 'artist',
    label: 'Airdrop - Artist'
  };
  const team = { ...artist, id: 'team', label: 'Airdrop - Team' };
  record.data.actions.splice(1, 1, artist, team);
  record.data.manual_transactions = [
    { hash: 'artist-hash', state: 'PENDING', action: 'ARTIST_AIRDROP' },
    { hash: 'team-hash', state: 'PENDING', action: 'TEAM_AIRDROP' }
  ];
  const calldata = (await inspectTransaction()).calldata;
  inspectTransaction.mockImplementation(async (_contract, _claim, hash) => ({
    calldata,
    receipt: { ...receipt, confirmations: hash === 'artist-hash' ? 1 : 6 }
  }));
  expect(await reconcileManual(record, chain, testConfig)).toBe(false);
  expect(
    mapLaunch(record)
      .actions.slice(1, 3)
      .map((action) => action.manual_transaction)
  ).toEqual([
    {
      hash: 'artist-hash',
      state: 'MINED',
      error: undefined,
      confirmations: 1,
      required_confirmations: 6
    },
    {
      hash: 'team-hash',
      state: 'CONFIRMED',
      error: undefined,
      confirmations: 6,
      required_confirmations: 6
    }
  ]);
  expect(artist.state).toBe('PENDING');
  expect(team.credited_tokens).toBe(1);
});
it('does not credit unconfirmed evidence, excess allocations or a reorg', async () => {
  const { record, chain, receipt } = setup(1);
  receipt.confirmations = 1;
  expect(await reconcileManual(record, chain, testConfig)).toBe(false);
  expect(record.data.actions[1].state).toBe('PENDING');
  receipt.confirmations = 12;
  await reconcileManual(record, chain, testConfig);
  chain.receipt.mockResolvedValue(null);
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'canonical'
  );
  const another = setup(0);
  await expect(
    reconcileManual(another.record, another.chain, testConfig)
  ).rejects.toThrow('exceeds');
  expect(another.record.data.actions[1].credited_tokens).toBeUndefined();
});

it('credits the declared category when artist and team share a recipient', async () => {
  const { record, chain } = setup(1);
  const artist = record.data.actions[1];
  artist.label = 'Airdrop - Artist';
  const team = {
    ...artist,
    id: 'team',
    label: 'Airdrop - Team',
    recipients: artist.recipients.map((row) => ({ ...row }))
  };
  record.data.actions.push(team);
  record.data.manual_transactions![0].action = 'TEAM_AIRDROP';
  await reconcileManual(record, chain, testConfig);
  expect(artist.state).toBe('PENDING');
  expect(artist.credited_tokens).toBeUndefined();
  expect(team.state).toBe('CONFIRMED');
  expect(team.credited_tokens).toBe(1);
});

it('retains reverted evidence without credit and can reconcile after explicit recovery', async () => {
  const { record, chain, receipt } = setup();
  receipt.status = 0;
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'reverted'
  );
  expect(record.data.manual_transactions![0].state).toBe('FAILED');
  expect(record.data.actions[1].credited_tokens).toBeUndefined();
  expect(await reconcileManual(record, chain, testConfig)).toBe(true);
  expect(chain.inspectTransaction).toHaveBeenCalledTimes(1);
});

it('blocks ambiguous undeclared categories before allocating any credits', async () => {
  const { record, chain } = setup(1);
  const first = record.data.actions[1];
  first.label = 'Airdrop - Artist';
  record.data.actions.push({ ...first, id: 'team', label: 'Airdrop - Team' });
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'ambiguous'
  );
  expect(first.credited_tokens).toBeUndefined();
  const proof = record.data.manual_transactions![0];
  expect(proof.state).toBe('PENDING');
  expect(proof.verification_error).toContain('ambiguous');
  expect(await reconcileManual(record, chain, testConfig)).toBe(false);
  expect(first.credited_tokens).toBeUndefined();
  proof.action = 'ARTIST_AIRDROP';
  delete proof.verification_error;
  expect(await reconcileManual(record, chain, testConfig)).toBe(true);
  expect(first.credited_tokens).toBe(1);
  expect(
    record.data.actions.find((action) => action.id === 'team')?.credited_tokens
  ).toBeUndefined();
});

it('records confirmed manual research without crediting phase allocations or repeating the proof', async () => {
  const { record, chain, inspectTransaction, receipt } = setup();
  record.data.edition_size = 305;
  record.data.manual_transactions![0].action = 'RESEARCH_AIRDROP';
  const researchProgress = () =>
    mapLaunch(record).actions.find((action) => action.id === 'research-airdrop')
      ?.manual_transaction;
  expect(researchProgress()).toMatchObject({
    hash: 'manual-hash',
    state: 'SUBMITTED'
  });
  inspectTransaction.mockResolvedValue({
    receipt,
    calldata: claimAbi.encodeFunctionData('airdrop', [
      record.data.contract,
      record.data.claim_id,
      [RESEARCH_AIRDROP_ADDRESS],
      [18]
    ])
  });
  await reconcileManual(record, chain, testConfig);
  const research = record.data.actions.find(isResearchAirdrop)!;
  expect(research.credited_tokens).toBe(18);
  expect(research.manual_hashes).toEqual(['manual-hash']);
  expect(researchProgress()).toMatchObject({
    hash: 'manual-hash',
    state: 'CONFIRMED'
  });
  expect(research.state).toBe('PENDING');
  expect(record.data.actions[1].credited_tokens).toBeUndefined();
  await reconcileManual(record, chain, testConfig);
  expect(inspectTransaction).toHaveBeenCalledTimes(1);
  expect(research.credited_tokens).toBe(18);
  expect(record.data.events.filter((event) => !event.audit_only)).toMatchObject(
    [
      {
        content: expect.stringContaining(
          'Research airdrop confirmed manually: manual-hash'
        )
      }
    ]
  );
  chain.receipt.mockResolvedValue(null);
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'canonical'
  );
});

it('keeps a completed batch linked to its own proof when the next batch is submitted', () => {
  const { record } = setup(1);
  const first = record.data.actions[1];
  const second = { ...first, id: 'second-team-batch', label: 'Airdrop - Team' };
  Object.assign(first, {
    state: 'CONFIRMED',
    hash: 'first',
    label: 'Airdrop - Team'
  });
  record.data.actions.push(second);
  record.data.manual_transactions = [
    { hash: 'first', action: 'TEAM_AIRDROP', state: 'CONFIRMED' },
    { hash: 'second', action: 'TEAM_AIRDROP', state: 'PENDING' }
  ];
  const mapped = mapLaunch(record).actions;
  expect(mapped[1].manual_transaction).toMatchObject({
    hash: 'first',
    state: 'CONFIRMED'
  });
  expect(
    mapped.find((action) => action.id === second.id)?.manual_transaction
  ).toMatchObject({
    hash: 'second',
    state: 'SUBMITTED'
  });
});

it.each(['CONFIRMED', 'FAILED', 'PENDING'] as const)(
  'keeps the verified setup hash when a later update proof is %s',
  (state) => {
    const { record } = setup(1);
    const action = record.data.actions[0];
    for (const kind of ['INITIALIZE', 'UPDATE'] as const) {
      Object.assign(action, { kind, state: 'CONFIRMED', hash: 'verified' });
      record.data.manual_transactions = [
        {
          hash: 'verified',
          state: 'CONFIRMED',
          method: kind === 'INITIALIZE' ? 'initializeClaim' : 'updateClaim',
          phase: action.phase
        },
        {
          hash: 'newer',
          state,
          method: 'updateClaim',
          display_phase: action.phase
        }
      ];
      expect(mapLaunch(record).actions[0].manual_transaction).toMatchObject({
        hash: 'verified',
        state: 'CONFIRMED'
      });
    }
  }
);

it('marks a mined update with mismatched phase settings as needing review', () => {
  const { record } = setup(1);
  const action = record.data.actions[0];
  action.kind = 'UPDATE';
  record.data.manual_transactions = [
    {
      hash: 'mismatched',
      state: 'CONFIRMED',
      method: 'updateClaim',
      display_phase: action.phase
    }
  ];
  expect(mapLaunch(record).actions[0].manual_transaction).toMatchObject({
    hash: 'mismatched',
    state: 'NEEDS_REVIEW'
  });
});

it('rejects a manual research declaration that sends tokens to another wallet', async () => {
  const { record, chain } = setup();
  record.data.manual_transactions![0].action = 'RESEARCH_AIRDROP';
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'Manual research transaction'
  );
  expect(
    record.data.actions.find(isResearchAirdrop)!.credited_tokens
  ).toBeUndefined();
});

it('keeps the dynamic Research action pending after an ordinary undeclared manual airdrop', async () => {
  const { record, chain } = setup(1);
  const research = record.data.actions.find(isResearchAirdrop)!;
  expect(research.recipients).toEqual([]);
  await reconcileManual(record, chain, testConfig);
  expect(record.data.actions[1].state).toBe('CONFIRMED');
  expect(research.state).toBe('PENDING');
  expect(research.hash).toBeUndefined();
});
it('does not confirm an empty unrelated batch that this proof did not credit', async () => {
  const { record, chain } = setup(1);
  const empty = {
    ...record.data.actions[1],
    id: 'empty-category',
    recipients: []
  };
  record.data.actions.push(empty);
  await reconcileManual(record, chain, testConfig);
  expect(empty.state).toBe('PENDING');
});

it('credits a confirmed manual artist payment once without crediting airdrop allocations', async () => {
  const { record, chain, receipt } = setup();
  record.data.manual_transactions![0].action = 'PAY_ARTIST';
  const inspect = jest.fn().mockResolvedValue(receipt);
  chain.inspectPayment = inspect;
  const payment = record.data.actions.find(
    (action) => action.kind === 'PAY_ARTIST'
  )!;
  expect(await reconcileManual(record, chain, testConfig)).toBe(true);
  expect(payment).toMatchObject({
    state: 'CONFIRMED',
    hash: 'manual-hash',
    observed: true,
    block_hash: 'canonical'
  });
  expect(record.data.actions[1].credited_tokens).toBeUndefined();
  expect(record.data.manual_transactions![0]).toMatchObject({
    state: 'CONFIRMED',
    method: 'PAY_ARTIST'
  });
  await reconcileManual(record, chain, testConfig);
  expect(inspect).toHaveBeenCalledTimes(1);
});
it('preserves the indexing timer across unrelated finality waits and lower-block previews', async () => {
  const { record } = setup();
  const verifier = new EthereumLaunchChain(testConfig, {} as JsonRpcProvider);
  const verify = jest.spyOn(supply, 'verifyIndexedSupply');
  const now = jest.spyOn(Date, 'now').mockReturnValue(1000000);
  const wait = (issue: 'INDEXING' | 'FINALITY', minimumBlock: number) =>
    deferSupplyVerification(
      record,
      new SupplyEvidenceError(
        { status: 'WAITING', checked_at: Date.now() },
        issue,
        issue,
        minimumBlock
      )
    );
  const preview = async (block_number: number) => {
    verify.mockResolvedValueOnce({
      status: 'VERIFIED',
      checked_at: Date.now(),
      block_number
    });
    await verifier.verifiedSupply(record.data);
  };
  try {
    wait('INDEXING', 101);
    now.mockReturnValue(1300000);
    wait('FINALITY', 120);
    wait('INDEXING', 100);
    await preview(100);
    expect(record.data.indexing_delay).toEqual({
      since: 1000,
      minimum_block: 101
    });
    now.mockReturnValue(1600000);
    wait('INDEXING', 101);
    wait('FINALITY', 120);
    await preview(100);
    wait('INDEXING', 101);
    expect(record.data.events).toMatchObject([
      { error: true, content: expect.stringContaining('10 minutes') }
    ]);
    await preview(101);
    expect(record.data.indexing_delay).toBeUndefined();
  } finally {
    verify.mockRestore();
    now.mockRestore();
  }
});
it('pages once for ten elapsed minutes of indexing delay across retries and restarts, excluding finality', async () => {
  const { record, chain } = setup();
  record.data.manual_transactions![0].action = 'PAY_ARTIST';
  const gap = new SupplyEvidenceError(
    { status: 'WAITING', checked_at: 1 },
    'Indexing',
    'INDEXING'
  );
  const finality = new SupplyEvidenceError(
    { status: 'WAITING', checked_at: 1 },
    'Finality',
    'FINALITY'
  );
  chain.inspectPayment = jest
    .fn()
    .mockRejectedValueOnce(finality)
    .mockRejectedValue(gap);
  const clock = jest.spyOn(Date, 'now');
  let saved = record;
  const check = async (now: number) => {
    clock.mockReturnValue(now * 1000);
    saved = structuredClone(saved);
    expect(await reconcileManual(saved, chain, testConfig)).toBe(false);
  };
  try {
    await check(1000);
    expect(saved.data.indexing_delay).toBeUndefined();
    for (let now = 2000; now < 2600; now += 60) await check(now);
    await check(2599);
    expect(saved.data.events).toEqual([]);
    await check(2600);
    await check(2660);
    expect(saved.data.events).toMatchObject([
      { error: true, content: expect.stringContaining('10 minutes') }
    ]);
    expect(saved.data.manual_transactions![0]).toMatchObject({
      hash: 'manual-hash',
      state: 'PENDING'
    });
    expect(saved.data.actions.at(-1)?.state).toBe('PENDING');
  } finally {
    clock.mockRestore();
  }
});

it('reports mined gas for a reverted manual artist payment without crediting it', async () => {
  const { record, chain, receipt } = setup();
  record.data.manual_transactions![0].action = 'PAY_ARTIST';
  chain.inspectPayment = jest.fn().mockResolvedValue({
    ...receipt,
    status: 0,
    fee_wei: '2100000000000000'
  });

  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'artist payment reverted'
  );
  expect(record.data.manual_transactions![0].state).toBe('FAILED');
  expect(
    record.data.actions.find((action) => action.kind === 'PAY_ARTIST')?.state
  ).toBe('PENDING');
  expect(record.data.events).toEqual([
    expect.objectContaining({
      content: expect.stringContaining('manual-hash'),
      error: true,
      fee_wei: '2100000000000000'
    })
  ]);
});
it('defers unconfirmed artist payment evidence and does not release a signed intent', async () => {
  const { record, chain, receipt } = setup();
  record.data.manual_transactions![0].action = 'PAY_ARTIST';
  receipt.confirmations = 1;
  const inspect = jest.fn().mockResolvedValue(receipt);
  chain.inspectPayment = inspect;
  const payment = record.data.actions.find(
    (action) => action.kind === 'PAY_ARTIST'
  )!;
  expect(await reconcileManual(record, chain, testConfig)).toBe(false);
  expect(payment.state).toBe('PENDING');
  payment.state = 'SIGNED';
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'signed intent'
  );
  expect(payment.state).toBe('SIGNED');
  expect(inspect).toHaveBeenCalledTimes(1);
});

it('reconciles one Network Museum copy and protects the managed send against a retry', async () => {
  const { record, receipt, chain, inspectTransaction } = setup(1);
  const proof = record.data.manual_transactions![0];
  const action = record.data.actions[1];
  action.label = DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM;
  action.recipients = [
    {
      address: NETWORK_MUSEUM_ALLOCATION.address,
      amount: NETWORK_MUSEUM_ALLOCATION.count
    }
  ];
  proof.action = 'NETWORK_MUSEUM_AIRDROP';
  inspectTransaction.mockResolvedValue({
    receipt,
    calldata: claimAbi.encodeFunctionData('airdrop', [
      record.data.contract,
      record.data.claim_id,
      [NETWORK_MUSEUM_ALLOCATION.address],
      [1]
    ])
  });
  expect(() => assertMuseumAirdropCanStart(record, proof.action)).toThrow(
    'already submitted'
  );
  await reconcileManual(record, chain, testConfig);
  await reconcileManual(record, chain, testConfig);
  expect(action).toMatchObject({
    state: 'CONFIRMED',
    hash: proof.hash,
    credited_tokens: 1
  });
  expect(inspectTransaction).toHaveBeenCalledTimes(1);
  expect(record.data.events.filter((event) => !event.audit_only)).toMatchObject(
    [
      {
        content: expect.stringContaining(
          'Network Museum airdrop confirmed: manual-hash'
        )
      }
    ]
  );
  expect(() => assertMuseumAirdropCanStart(record, proof.action)).toThrow(
    'already submitted or completed'
  );
  expect(() =>
    assertMuseumAirdropCanStart(record, 'PHASE0_AIRDROP')
  ).not.toThrow();
});

it('flags an unclassified repeat Museum transfer when the original allocation is settled', async () => {
  const { record, receipt, chain, inspectTransaction } = setup(1);
  const action = record.data.actions[1];
  action.label = DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM;
  for (const planned of record.data.actions) {
    if (planned.kind === 'AIRDROP') planned.state = 'CONFIRMED';
  }
  action.recipients = [
    { address: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 }
  ];
  inspectTransaction.mockResolvedValue({
    receipt,
    calldata: claimAbi.encodeFunctionData('airdrop', [
      record.data.contract,
      record.data.claim_id,
      [NETWORK_MUSEUM_ALLOCATION.address],
      [1]
    ])
  });
  await expect(reconcileManual(record, chain, testConfig)).rejects.toThrow(
    'Network Museum airdrop already completed'
  );
  expect(record.data.manual_transactions?.[0].state).toBe('PENDING');
});
