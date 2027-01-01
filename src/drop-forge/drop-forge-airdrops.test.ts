import { MEMES_CONTRACT } from '@/constants';
import { JsonRpcProvider } from 'ethers';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { ApiDropForgeManualRequestOperationEnum as Op } from '@/api/generated/models/ApiDropForgeManualRequest';
import * as rpc from '@/ethereum-rpc/ethereum-rpc-provider';
import { buildLaunchPlan } from './drop-forge.plan';
import { coordinateAirdrop, reconcileAirdrops } from './drop-forge.airdrops';
import {
  assertReservedTransfer,
  assertAvailableBatches
} from './drop-forge.airdrop-allocations';
import {
  airdropAttempts,
  AirdropAttempt
} from './drop-forge.airdrops.repository';
import { dropForgeRepository } from './drop-forge.repository';
import * as config from './drop-forge.config';
import * as policy from './drop-forge.policy';
import * as evidence from './drop-forge.evidence';
import * as chain from './drop-forge.chain';
import {
  museumReceiptCases,
  testMuseumSource,
  testSource,
  testConfig,
  testPlan,
  testLaunchData
} from './drop-forge.test-fixtures';
import { LaunchRecord } from './drop-forge.types';
import { RESEARCH_AIRDROP_ADDRESS } from './drop-forge.research';
import { reconcileManual } from './drop-forge.manual';

const wallet = testSource.rows[0].wallet;
const operator = testConfig.signer;
const other = testConfig.receiver;
const hash = '0x' + 'ab'.repeat(32);
const receipt = {
  status: 1,
  confirmations: 6,
  blockHash: 'canonical',
  blockNumber: 1,
  fee_wei: '0'
};
const calldata = chain.claimAbi.encodeFunctionData('airdrop', [
  testConfig.creator,
  1,
  [wallet],
  [1]
]);
const batch = { action: 'PHASE0_AIRDROP', recipients: [{ wallet, amount: 1 }] };
const reserve = { operation: Op.ReserveAirdrop, batches: [batch] };
const request = (
  wallet: string,
  body: Parameters<typeof coordinateAirdrop>[2]
) => coordinateAirdrop(1, wallet, body, {});
const status = () => request(operator, { operation: Op.AirdropStatus });
let ledger: AirdropAttempt[];
const nonce = jest.fn();
const replacementTx = jest.fn();
beforeEach(() => {
  ledger = [];
  nonce.mockReset().mockResolvedValue(0);
  jest.spyOn(config, 'launchConfigured').mockReturnValue(false);
  jest.spyOn(config, 'getDropForgeConfig').mockImplementation(() => {
    throw new Error('No KMS');
  });
  jest
    .spyOn(policy, 'getDropForgePolicy')
    .mockReturnValue({ ...testConfig, chainId: 11155111 } as ReturnType<
      typeof policy.getDropForgePolicy
    >);
  jest.spyOn(rpc, 'getEthereumRpcProvider').mockReturnValue({
    getTransactionCount: nonce,
    getTransaction: replacementTx,
    getCode: async () => '0x'
  } as unknown as JsonRpcProvider);
  jest.spyOn(dropForgeRepository, 'source').mockResolvedValue(testSource);
  jest.spyOn(dropForgeRepository, 'lockClaim').mockResolvedValue(true);
  jest.spyOn(dropForgeRepository, 'find').mockResolvedValue(null);
  jest
    .spyOn(dropForgeRepository, 'wallet')
    .mockImplementation(async (_key, fn) =>
      fn({ launch_id: null, action_id: null }, {})
    );
  jest
    .spyOn(airdropAttempts, 'list')
    .mockImplementation(async () => ledger.map((row) => ({ ...row })));
  jest
    .spyOn(airdropAttempts, 'insert')
    .mockImplementation(async (_id, _chain, attempt) => {
      ledger.push({ ...attempt });
    });
  jest
    .spyOn(airdropAttempts, 'record')
    .mockImplementation(async (id, value) => {
      ledger.find((a) => a.id === id)!.hash = value;
    });
  jest
    .spyOn(airdropAttempts, 'rememberSubmission')
    .mockImplementation(async (id, submission) => {
      ledger.find((a) => a.id === id)!.submission = submission;
    });
  jest
    .spyOn(airdropAttempts, 'candidate')
    .mockImplementation(async (id, value) => {
      ledger.find((a) => a.id === id)!.replacement_hash = value;
    });
  jest.spyOn(airdropAttempts, 'adopt').mockImplementation(async (id, value) => {
    Object.assign(ledger.find((a) => a.id === id)!, {
      hash: value,
      replacement_hash: undefined
    });
  });
  jest.spyOn(airdropAttempts, 'confirm').mockImplementation(async (id) => {
    ledger.find((a) => a.id === id)!.confirmed = true;
  });
  jest.spyOn(airdropAttempts, 'release').mockImplementation(async (id) => {
    ledger = ledger.filter((a) => a.id !== id);
  });
  jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
  jest
    .spyOn(chain, 'inspectDropForgeTransaction')
    .mockResolvedValue({ calldata, nonce: 0, receipt: null });
});
afterEach(() => jest.restoreAllMocks());

it('holds Public subscriptions through the last instant of Phase 2', async () => {
  const now = jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse('2027-01-01T17:19:59.999Z'));
  jest
    .mocked(policy.getDropForgePolicy)
    .mockReturnValue({ ...testConfig, creator: MEMES_CONTRACT } as ReturnType<
      typeof policy.getDropForgePolicy
    >);
  jest.mocked(dropForgeRepository.source).mockResolvedValue({
    ...testMuseumSource,
    subscriptions: [{ phase: 'Public', wallet, amount: 1 }]
  });
  const send = () =>
    coordinateAirdrop(
      595,
      operator,
      { ...reserve, batches: [{ ...batch, action: 'PUBLIC_PHASE_AIRDROP' }] },
      {}
    );
  await expect(send()).rejects.toThrow('Wait for Phase 2');
  expect(ledger).toHaveLength(0);
  now.mockReturnValue(Date.parse('2027-01-01T17:20:01Z'));
  await send();
  expect(ledger).toHaveLength(1);
});

it('rejects a manual Museum batch even if it matches a stale saved address', async () => {
  const stale = {
    ...testMuseumSource,
    rows: testMuseumSource.rows.map((row) => ({ ...row, wallet: other }))
  };
  const batch = {
    action: 'NETWORK_MUSEUM_AIRDROP' as const,
    recipients: [{ wallet: other, amount: 1 }]
  };
  await expect(assertAvailableBatches(595, stale, [batch], [])).rejects.toThrow(
    'Network Museum recipient is missing or invalid'
  );
});

it.each(museumReceiptCases)(
  'checks flagged Team evidence before a manual-only Museum reservation for a $description',
  async ({ receipt: outcome, error }) => {
    jest.mocked(dropForgeRepository.source).mockResolvedValue(testMuseumSource);
    jest
      .spyOn(evidence, 'evidenceForClaim')
      .mockResolvedValue([
        { hash, action: 'TEAM_AIRDROP', museum_transfer: true }
      ]);
    const read = jest
      .spyOn(chain, 'readDropForgeReceipt')
      .mockResolvedValue(outcome);
    const attempt = coordinateAirdrop(
      595,
      operator,
      {
        operation: Op.ReserveAirdrop,
        batches: [
          {
            action: 'NETWORK_MUSEUM_AIRDROP',
            recipients: [
              { wallet: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 }
            ]
          }
        ]
      },
      {}
    );
    if (error) {
      await expect(attempt).rejects.toThrow(
        'already complete or pending verification'
      );
      expect(ledger).toHaveLength(0);
    } else {
      await expect(attempt).resolves.toMatchObject({
        lease_id: expect.any(String)
      });
      expect(ledger).toHaveLength(1);
    }
    expect(read).toHaveBeenCalledWith(expect.anything(), hash);
  }
);

it('holds the same manual-only batch across operators before and after the hash and across reloads', async () => {
  const id = (await request(operator, reserve)).lease_id!;
  const submit = { operation: Op.RecordAirdrop, lease_id: id, hash };
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
  await expect(request(other, submit)).rejects.toThrow('does not belong');
  expect((await request(operator, submit)).reservations).toMatchObject([
    { state: 'SUBMITTED', hash, owned: true }
  ]);
  expect(
    (await request(other, { operation: Op.AirdropStatus })).reservations
  ).toMatchObject([{ hash, owned: false }]);
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
  await expect(
    request(operator, { ...submit, hash: '0x' + 'cc'.repeat(32) })
  ).rejects.toThrow('different transaction');
  await expect(
    request(operator, { operation: Op.RejectAirdrop, lease_id: id })
  ).rejects.toThrow('cannot be cancelled');
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockResolvedValue({ calldata, receipt });
  expect((await status()).reservations).toMatchObject([
    { state: 'CONFIRMED', hash }
  ]);
  await expect(request(operator, reserve)).rejects.toThrow('already completed');
  expect(evidence.storeEvidence).toHaveBeenCalledTimes(1);
});

it('permits retry after definite rejection, and only after a verified revert for a submitted transaction', async () => {
  const cancel = {
    operation: Op.RejectAirdrop,
    lease_id: (await request(operator, reserve)).lease_id!
  };
  nonce.mockResolvedValueOnce(1);
  await expect(request(operator, cancel)).rejects.toThrow(
    'Wallet activity changed'
  );
  await request(operator, cancel);
  const lease_id = (await request(operator, reserve)).lease_id!;
  jest.mocked(chain.inspectDropForgeTransaction).mockResolvedValue({
    calldata,
    nonce: 0,
    receipt: { ...receipt, status: 0, confirmations: 5 }
  });
  await request(operator, { operation: Op.RecordAirdrop, lease_id, hash });
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockResolvedValue({ calldata, receipt: { ...receipt, status: 0 } });
  expect((await status()).reservations).toEqual([]);
  expect((await request(other, reserve)).lease_id).toBeTruthy();
});

it('does not unlock a new reservation with an earlier reverted transaction', async () => {
  nonce.mockResolvedValue(17);
  const lease_id = (await request(operator, reserve)).lease_id!;
  jest.mocked(chain.inspectDropForgeTransaction).mockResolvedValue({
    calldata,
    nonce: 16,
    receipt: { ...receipt, status: 0 }
  });
  await expect(
    request(operator, { operation: Op.RecordAirdrop, lease_id, hash })
  ).rejects.toThrow('predates');
  expect(ledger[0].hash).toBeUndefined();
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
});

it('keeps the submitted hash even if Launch cannot save it and an RPC later fails', async () => {
  const lease_id = (await request(operator, reserve)).lease_id!;
  const record: LaunchRecord = {
    data: testLaunchData(),
    id: 'test',
    revision: 0,
    state: 'ARMED',
    updated_at: 0,
    error: null
  };
  jest.mocked(dropForgeRepository.find).mockResolvedValue(record);
  jest.spyOn(dropForgeRepository, 'lockLaunch').mockResolvedValue(record);
  jest
    .spyOn(dropForgeRepository, 'save')
    .mockRejectedValue(new Error('Launch save failed'));
  await expect(
    request(operator, { operation: Op.RecordAirdrop, lease_id, hash })
  ).rejects.toThrow('Launch save failed');
  expect(ledger[0].hash).toEqual(hash);
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockRejectedValue(new Error('offline'));
  expect((await status()).reservations).toMatchObject([
    { hash, state: 'SUBMITTED', error: expect.any(String) }
  ]);
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
});

it('blocks a manual prompt while the signer is active and holds automation before a manual hash exists', async () => {
  jest
    .mocked(dropForgeRepository.wallet)
    .mockImplementationOnce(async (_key, fn) =>
      fn(
        {
          launch_id: `11155111:${testConfig.creator}:1`,
          action_id: 'automatic'
        },
        {}
      )
    );
  await expect(request(operator, reserve)).rejects.toThrow(
    'automatic transaction'
  );
  await request(operator, reserve);
  expect(
    (await reconcileAirdrops(ledger, testConfig, 1, null, jest.fn(), {})).held
  ).toBe(true);
});

it.each([
  ['ARTIST_AIRDROP', 'Airdrop - Artist'],
  ['TEAM_AIRDROP', 'Airdrop - Team'],
  ['NETWORK_MUSEUM_AIRDROP', 'Airdrop - Network Museum'],
  ['PHASE0_AIRDROP', 'Phase 0'],
  ['PHASE1_AIRDROP', 'Phase 1'],
  ['PHASE2_AIRDROP', 'Phase 2'],
  ['PUBLIC_PHASE_AIRDROP', 'Public'],
  ['RESEARCH_AIRDROP', 'Research']
])(
  'protects %s without locking unrelated wallets or categories',
  async (action, phase) => {
    const claim = action === 'NETWORK_MUSEUM_AIRDROP' ? 595 : 594;
    let target = wallet;
    if (action === 'RESEARCH_AIRDROP') target = RESEARCH_AIRDROP_ADDRESS;
    if (action === 'NETWORK_MUSEUM_AIRDROP')
      target = NETWORK_MUSEUM_ALLOCATION.address;
    const input = { action, recipients: [{ wallet: target, amount: 1 }] };
    const source = {
      ...testSource,
      rows: [
        { ...testSource.rows[0], phase, wallet: target },
        { ...testSource.rows[0], phase: 'Phase 1', wallet: other }
      ]
    };
    const attempts = [
      { wallet: operator, nonce: 0, id: 'a', batches: [input] }
    ];
    await expect(
      assertAvailableBatches(claim, source, [input], [])
    ).resolves.toBeUndefined();
    await expect(
      assertAvailableBatches(claim, source, [input], attempts)
    ).rejects.toThrow('already reserved');
    await expect(
      assertAvailableBatches(
        claim,
        source,
        [
          {
            action: 'PHASE1_AIRDROP',
            recipients: [{ wallet: other, amount: 1 }]
          }
        ],
        attempts
      )
    ).resolves.toBeUndefined();
  }
);

it('rejects a conflicting Museum allocation on an Epoch 1 claim without blocking subscriptions', async () => {
  const museum = {
    action: 'NETWORK_MUSEUM_AIRDROP',
    recipients: [{ wallet: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 }]
  };
  const source = {
    ...testMuseumSource,
    rows: [...testSource.rows, testMuseumSource.rows[1]]
  };
  await expect(
    assertAvailableBatches(594, source, [museum], [])
  ).rejects.toThrow('Network Museum');
  await expect(
    assertAvailableBatches(594, source, [batch], [])
  ).resolves.toBeUndefined();
});

it('credits a mixed transaction by category when the Museum also subscribed', async () => {
  const safe = NETWORK_MUSEUM_ALLOCATION.address;
  const source = {
    ...testSource,
    rows: [{ ...testSource.rows[0], wallet: safe }, testMuseumSource.rows[1]]
  };
  const data = buildLaunchPlan(testConfig, 595, testPlan, source, 0);
  const subscription = { ...batch, recipients: [{ wallet: safe, amount: 1 }] };
  const record: LaunchRecord = {
    data,
    id: 'mixed',
    revision: 0,
    state: 'ARMED',
    updated_at: 0,
    error: null
  };
  const batches = [
    subscription,
    { ...subscription, action: 'NETWORK_MUSEUM_AIRDROP' }
  ];
  ledger = [{ id: 'one', wallet: operator, nonce: 0, batches, hash }];
  const attempts = ledger.map((attempt) => ({ ...attempt }));
  await assertAvailableBatches(595, source, batches, [], data);
  await expect(
    assertAvailableBatches(595, source, [subscription], attempts, data)
  ).rejects.toThrow('already reserved');
  const oneCopy = chain.claimAbi.encodeFunctionData('airdrop', [
    testConfig.creator,
    595,
    [safe],
    [1]
  ]);
  expect(() => assertReservedTransfer(batches, oneCopy)).toThrow(
    'does not match'
  );
  const inspectTransaction = jest.fn().mockResolvedValue({
    calldata: chain.claimAbi.encodeFunctionData('airdrop', [
      testConfig.creator,
      595,
      [safe],
      [2]
    ]),
    receipt
  });
  await reconcileAirdrops(
    attempts,
    testConfig,
    595,
    record,
    inspectTransaction,
    {}
  );
  await reconcileManual(
    record,
    { inspectTransaction } as unknown as chain.LaunchChain,
    testConfig
  );
  expect(
    data.actions.filter((action) => action.manual_hashes?.includes(hash))
  ).toHaveLength(2);
  expect(evidence.storeEvidence).toHaveBeenCalledWith(
    testConfig,
    595,
    hash,
    undefined,
    {},
    undefined,
    true
  );
});

it('requires a complete subscription allocation unless the last wallet exhausts live supply', async () => {
  jest.mocked(dropForgeRepository.source).mockResolvedValue({
    ...testSource,
    rows: [{ ...testSource.rows[0], count_airdrop: 3, count: 4 }]
  });
  const live = (remaining: number) =>
    ({
      tokenId: BigInt(1),
      totalMax: BigInt(testSource.edition),
      total: BigInt(testSource.edition - remaining)
    }) as unknown as Awaited<ReturnType<typeof chain.readDropForgeClaim>>;
  const read = jest
    .spyOn(chain, 'readDropForgeClaim')
    .mockResolvedValueOnce(live(3))
    .mockResolvedValueOnce(live(1));
  await expect(request(operator, reserve)).rejects.toThrow(
    'outstanding allocations'
  );
  expect(ledger).toHaveLength(0);
  await expect(request(operator, reserve)).resolves.toMatchObject({
    lease_id: expect.any(String)
  });
  expect(read).toHaveBeenCalledTimes(2);
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
});

function selloutBatch(savedPlan: boolean) {
  // The first wallet ranks ahead of the second even though its address sorts later.
  const source = {
    ...testSource,
    subscriptions: [wallet, other, operator].map((recipient) => ({
      phase: 'Phase 0',
      wallet: recipient,
      amount: 2
    }))
  };
  const data = savedPlan
    ? buildLaunchPlan(testConfig, 1, testPlan, source, 0)
    : undefined;
  const supply = jest.fn().mockResolvedValue(3);
  const validate = (
    recipients: typeof batch.recipients,
    attempts: AirdropAttempt[] = []
  ) =>
    assertAvailableBatches(
      1,
      source,
      [{ ...batch, recipients }],
      attempts,
      data,
      supply
    );
  return { validate, supply, data };
}

it.each([false, true])(
  'uses subscription rank for the sellout split regardless of request order (saved plan: %s)',
  async (savedPlan) => {
    const { validate, supply } = selloutBatch(savedPlan);
    const earlierSplit = [
      { wallet, amount: 1 },
      { wallet: other, amount: 2 }
    ];
    await expect(validate(earlierSplit)).rejects.toThrow(
      'outstanding allocations'
    );
    await expect(validate([...earlierSplit].reverse())).rejects.toThrow(
      'outstanding allocations'
    );
    await validate([{ wallet, amount: 2 }]);
    expect(supply).not.toHaveBeenCalled();

    const lastSplit = [
      { wallet, amount: 2 },
      { wallet: other, amount: 1 }
    ];
    await validate(lastSplit);
    await validate([...lastSplit].reverse());
    expect(supply).toHaveBeenCalledTimes(2);
  }
);

it.each([false, true])(
  'requires all earlier subscribers before a sellout split (saved plan: %s)',
  async (savedPlan) => {
    const { validate, supply } = selloutBatch(savedPlan);
    const skipMiddle = [
      { wallet, amount: 2 },
      { wallet: operator, amount: 1 }
    ];
    const middle = {
      id: 'middle',
      wallet: operator,
      nonce: 0,
      hash,
      confirmed: true,
      batches: [{ ...batch, recipients: [{ wallet: other, amount: 2 }] }]
    };
    await expect(validate(skipMiddle)).rejects.toThrow(
      'outstanding allocations'
    );
    await expect(validate([...skipMiddle].reverse())).rejects.toThrow(
      'outstanding allocations'
    );
    await expect(
      validate(skipMiddle, [{ ...middle, confirmed: false }])
    ).rejects.toThrow('outstanding allocations');
    await expect(
      validate(skipMiddle, [
        {
          ...middle,
          batches: [{ ...middle.batches[0], action: 'PHASE1_AIRDROP' }]
        }
      ])
    ).rejects.toThrow('outstanding allocations');
    await expect(
      validate(skipMiddle, [
        {
          ...middle,
          batches: [{ ...batch, recipients: [{ wallet: other, amount: 1 }] }]
        }
      ])
    ).rejects.toThrow('outstanding allocations');

    // Independent full batches remain available even while another send is pending.
    await validate(
      [{ wallet: operator, amount: 2 }],
      [{ ...middle, confirmed: false }]
    );
    expect(supply).not.toHaveBeenCalled();
    await validate(skipMiddle, [middle]);
    expect(supply).toHaveBeenCalledTimes(1);
  }
);

it('does not count a confirmed copy again after Launch credits it', async () => {
  const { validate, data, supply } = selloutBatch(true);
  const action = data!.actions.find(
    (a) => a.ranked_subscription && a.phase === 0
  )!;
  action.manual_hashes = [hash];
  action.remaining_recipients = action.recipients.map((row) =>
    row.address.toLowerCase() === other.toLowerCase()
      ? { ...row, amount: 1 }
      : row
  );
  const prior = {
    id: 'credited',
    wallet: operator,
    nonce: 0,
    hash,
    confirmed: true,
    batches: [{ ...batch, recipients: [{ wallet: other, amount: 1 }] }]
  };
  await expect(
    validate(
      [
        { wallet, amount: 2 },
        { wallet: operator, amount: 1 }
      ],
      [prior]
    )
  ).rejects.toThrow('outstanding allocations');
  expect(supply).not.toHaveBeenCalled();
});

it('releases adjacent verified reverts without skipping a later confirmation', async () => {
  ledger = ['ab', 'cd', 'ef'].map((id) => ({
    id,
    hash: '0x' + id.repeat(32),
    wallet: operator,
    nonce: 0,
    batches: [batch]
  }));
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockResolvedValueOnce({ calldata, receipt: { ...receipt, status: 0 } })
    .mockResolvedValueOnce({ calldata, receipt: { ...receipt, status: 0 } })
    .mockResolvedValueOnce({ calldata, receipt });
  expect((await status()).reservations).toMatchObject([
    { id: 'ef', state: 'CONFIRMED' }
  ]);
  expect(ledger).toMatchObject([{ id: 'ef', confirmed: true }]);
});

const replacementHash = '0x' + 'ef'.repeat(32);
async function submitForRecovery() {
  const lease_id = (await request(operator, reserve)).lease_id!;
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockResolvedValue({ nonce: 4, calldata, receipt: null });
  await request(operator, { operation: Op.RecordAirdrop, lease_id, hash });
  return { operation: Op.RecoverAirdrop, lease_id, hash: replacementHash };
}
const repriced = {
  chainId: BigInt(11155111),
  from: operator,
  nonce: 4,
  to: testConfig.proxy,
  data: calldata,
  value: BigInt(0)
};
it('uses the verified nonce after reload and adopts only the confirmed speed-up', async () => {
  const recover = await submitForRecovery();
  replacementTx.mockResolvedValue(repriced);
  const read = jest
    .spyOn(chain, 'readDropForgeReceipt')
    .mockResolvedValue(null);
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockRejectedValue(new Error('original dropped'));
  const pending = await request(operator, recover);
  expect(pending.reservations?.[0]?.error).toBeUndefined();
  expect(ledger[0]).toMatchObject({ hash, replacement_hash: replacementHash });
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
  read.mockResolvedValue(receipt);
  jest
    .mocked(chain.inspectDropForgeTransaction)
    .mockResolvedValue({ nonce: 4, calldata, receipt });
  expect((await status()).reservations).toMatchObject([
    { hash: replacementHash, state: 'CONFIRMED' }
  ]);
  expect(evidence.storeEvidence).toHaveBeenCalledWith(
    expect.anything(),
    1,
    replacementHash,
    batch.action,
    {},
    undefined,
    false
  );
  await expect(request(other, reserve)).rejects.toThrow('already completed');
});
it('matches a mixed-case stored hash on repeated submissions and recovery', async () => {
  const recover = await submitForRecovery();
  ledger[0].hash = '0x' + 'Ab'.repeat(32);
  await request(operator, { ...recover, operation: Op.RecordAirdrop, hash });
  await request(operator, { ...recover, hash });
  expect(airdropAttempts.record).toHaveBeenCalledTimes(1);
  expect(airdropAttempts.candidate).not.toHaveBeenCalled();
});

it('keeps a cancellation reserved until confirmed, clears the stale pending proof and allows retry', async () => {
  const recover = await submitForRecovery();
  ledger[0].hash = '0x' + 'Ab'.repeat(32);
  const record = {
    data: {
      ...testLaunchData(),
      manual_transactions: [{ hash, state: 'PENDING' as const }]
    }
  } as LaunchRecord;
  jest.mocked(dropForgeRepository.find).mockResolvedValue(record);
  jest.spyOn(dropForgeRepository, 'lockLaunch').mockResolvedValue(record);
  jest.spyOn(dropForgeRepository, 'save').mockResolvedValue();
  const read = jest
    .spyOn(chain, 'readDropForgeReceipt')
    .mockResolvedValue({ ...receipt, confirmations: 5 });
  replacementTx.mockResolvedValue({ ...repriced, to: operator, data: '0x' });
  await request(operator, recover);
  expect(ledger).toHaveLength(1);
  expect(record.data.manual_transactions).toHaveLength(1);
  read.mockResolvedValue(receipt);
  expect((await status()).reservations).toEqual([]);
  expect(record.data.manual_transactions).toEqual([]);
  expect(evidence.storeEvidence).not.toHaveBeenCalled();
  jest.mocked(dropForgeRepository.find).mockResolvedValue(null);
  await expect(request(other, reserve)).resolves.toHaveProperty('lease_id');
});
it.each([
  { nonce: 0 },
  { from: other },
  { chainId: BigInt(1) },
  { value: BigInt(1) },
  { data: '0x' },
  { to: other }
])('rejects a different replacement %p', async (difference) => {
  const recover = await submitForRecovery();
  replacementTx.mockResolvedValue({ ...repriced, ...difference });
  await expect(request(operator, recover)).rejects.toThrow('replacement');
  expect(airdropAttempts.candidate).not.toHaveBeenCalled();
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
});
it.each([
  [Op.RecordAirdrop, 'wrong wallet'],
  [Op.RecordAirdrop, 'transaction is not yet available'],
  [Op.RecoverAirdrop, 'wrong wallet']
])(
  'keeps the batch reserved when %s cannot verify a hash (%s)',
  async (operation, error) => {
    const lease_id = (await request(operator, reserve)).lease_id!;
    jest
      .mocked(chain.inspectDropForgeTransaction)
      .mockRejectedValueOnce(new Error(error));
    await expect(
      request(operator, { operation, lease_id, hash })
    ).rejects.toThrow(error);
    expect(ledger[0]).toMatchObject({ id: lease_id });
    expect(ledger[0].hash).toBeUndefined();
    await expect(request(other, reserve)).rejects.toThrow('already reserved');
    jest
      .mocked(chain.inspectDropForgeTransaction)
      .mockResolvedValue({ nonce: 1, calldata, receipt });
    await request(operator, {
      operation: Op.RecoverAirdrop,
      lease_id,
      hash: replacementHash
    });
    expect(ledger[0]).toMatchObject({ hash: replacementHash, confirmed: true });
  }
);
it('allows only the original owner to recover a dismissed prompt with no wallet activity', async () => {
  const lease_id = (await request(operator, reserve)).lease_id!;
  const abandon = { operation: Op.AbandonAirdrop, lease_id };
  await expect(request(other, abandon)).rejects.toThrow('does not belong');
  nonce.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  await expect(request(operator, abandon)).rejects.toThrow('review');
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
  await request(operator, abandon);
  expect(ledger).toHaveLength(0);
  await expect(request(other, reserve)).resolves.toHaveProperty('lease_id');
});
it.each([
  ['pending', 'Wallet activity changed'],
  ['latest', 'Wallet activity needs review']
])(
  'keeps a hashless batch reserved if the wallet %s transaction count moved',
  async (changedCount, message) => {
    const lease_id = (await request(operator, reserve)).lease_id!;
    nonce.mockImplementation(async (_wallet, tag) =>
      tag === changedCount ? 1 : 0
    );

    await expect(
      request(operator, { operation: Op.AbandonAirdrop, lease_id })
    ).rejects.toThrow(message);
    expect(airdropAttempts.release).not.toHaveBeenCalled();
    await expect(request(other, reserve)).rejects.toThrow('already reserved');
  }
);

it('keeps a hashless batch reserved when Launch already has evidence of a pending airdrop', async () => {
  const lease_id = (await request(operator, reserve)).lease_id!;
  const record = { data: testLaunchData() } as LaunchRecord;
  record.data.manual_transactions = [
    {
      action: batch.action,
      method: 'airdrop',
      hash,
      state: 'PENDING',
      submitted_at: 1
    }
  ];
  jest.mocked(dropForgeRepository.find).mockResolvedValue(record);

  await expect(
    request(operator, { operation: Op.AbandonAirdrop, lease_id })
  ).rejects.toThrow('Wallet activity needs review');
  expect(airdropAttempts.release).not.toHaveBeenCalled();
});

it('never abandons an already submitted batch', async () => {
  const { lease_id } = await submitForRecovery();
  await expect(
    request(operator, { operation: Op.AbandonAirdrop, lease_id })
  ).rejects.toThrow('cannot be cancelled');
});
it('avoids the signer lock for empty, wallet-only and settled status snapshots', async () => {
  await status();
  ledger = [{ id: 'one', wallet: operator, batches: [batch], nonce: 0 }];
  await status();
  ledger[0] = { ...ledger[0], hash, confirmed: true };
  expect((await status()).reservations).toMatchObject([{ state: 'CONFIRMED' }]);
  expect(dropForgeRepository.wallet).not.toHaveBeenCalled();
  expect(chain.inspectDropForgeTransaction).not.toHaveBeenCalled();
});
it('rechecks under lock when a confirmed reservation is missing from Launch', async () => {
  ledger = [
    {
      id: 'one',
      wallet: operator,
      batches: [batch],
      nonce: 0,
      hash,
      confirmed: true
    }
  ];
  const record = { data: testLaunchData() } as LaunchRecord;
  jest.mocked(dropForgeRepository.find).mockResolvedValue(record);
  jest.spyOn(dropForgeRepository, 'lockLaunch').mockResolvedValue(record);
  jest.spyOn(dropForgeRepository, 'save').mockResolvedValue();
  await status();
  expect(dropForgeRepository.wallet).toHaveBeenCalledTimes(1);
  expect(record.data.manual_transactions).toMatchObject([
    { hash, batches: [batch] }
  ]);
  await status();
  expect(dropForgeRepository.wallet).toHaveBeenCalledTimes(1);
});

it('holds automation for a pending replacement and credits the original if it wins instead', async () => {
  const recover = await submitForRecovery();
  replacementTx.mockResolvedValue(repriced);
  const read = jest
    .spyOn(chain, 'readDropForgeReceipt')
    .mockResolvedValue(null);
  await request(operator, recover);
  const inspect = jest.fn().mockResolvedValue({ nonce: 4, calldata, receipt });
  const held = await reconcileAirdrops(
    ledger,
    testConfig,
    1,
    null,
    inspect,
    {}
  );
  expect(held.held).toBe(true);
  expect(inspect).not.toHaveBeenCalled();
  read.mockImplementation(async (_provider, txHash) =>
    txHash === hash ? receipt : null
  );
  const result = await reconcileAirdrops(
    ledger,
    testConfig,
    1,
    null,
    inspect,
    {}
  );
  expect(result.held).toBe(false);
  expect(result.retained[0]).toMatchObject({ hash, confirmed: true });
  expect(result.retained[0].replacement_hash).toBeUndefined();
  expect(airdropAttempts.adopt).not.toHaveBeenCalled();
});
it('releases a reverted original only after verification when a speed-up disappears', async () => {
  const recover = await submitForRecovery();
  replacementTx.mockResolvedValue(repriced);
  const reverted = { ...receipt, status: 0 };
  const read = jest
    .spyOn(chain, 'readDropForgeReceipt')
    .mockImplementation(async (_provider, txHash) =>
      txHash === hash ? { ...reverted, confirmations: 5 } : null
    );
  await request(operator, recover);
  await expect(request(other, reserve)).rejects.toThrow('already reserved');
  read.mockImplementation(async (_provider, txHash) =>
    txHash === hash ? reverted : null
  );
  jest.mocked(chain.inspectDropForgeTransaction).mockResolvedValue({
    nonce: 4,
    calldata,
    receipt: reverted
  });
  expect((await status()).reservations).toEqual([]);
  expect(airdropAttempts.confirm).not.toHaveBeenCalled();
  expect(airdropAttempts.adopt).not.toHaveBeenCalled();
  expect(evidence.storeEvidence).not.toHaveBeenCalled();
  await expect(request(other, reserve)).resolves.toHaveProperty('lease_id');
});

it('keeps the original and the replacement on RPC failure without hiding other batches', async () => {
  const recover = await submitForRecovery();
  replacementTx.mockResolvedValue(repriced);
  jest
    .spyOn(chain, 'readDropForgeReceipt')
    .mockRejectedValue(new Error('RPC offline'));
  ledger.push({
    id: 'independent',
    batches: [{ ...batch, action: 'TEAM_AIRDROP' }],
    nonce: 4,
    wallet: other
  });
  const result = await request(operator, recover);
  expect(result.reservations).toMatchObject([
    {
      hash,
      replacement_hash: replacementHash,
      error: expect.stringContaining('reserved')
    },
    { id: 'independent', state: 'RESERVED' }
  ]);
  expect(airdropAttempts.release).not.toHaveBeenCalled();
});

it('clips by payer before merging repeated delivery addresses for manual and planned sends', async () => {
  const source = {
    ...testMuseumSource,
    subscriptions: [wallet, other, wallet].map((w) => ({
      wallet: w,
      phase: 'Phase 0',
      amount: 1
    }))
  };
  const data = buildLaunchPlan(testConfig, 595, testPlan, source, 0);
  expect(
    data.actions
      .find((a) => a.ranked_subscription)
      ?.recipients.map((r) => r.address)
  ).toEqual([wallet, other, wallet]);
  for (const saved of [undefined, data]) {
    const check = (recipients: typeof batch.recipients, n = 2) =>
      assertAvailableBatches(
        595,
        source,
        [{ ...batch, recipients }],
        [],
        saved,
        async () => n
      );
    await expect(check([{ wallet, amount: 2 }])).rejects.toThrow('outstanding');
    await expect(check([{ wallet: other, amount: 1 }])).rejects.toThrow(
      'outstanding'
    );
    const correct = [
      { wallet, amount: 1 },
      { wallet: other, amount: 1 }
    ];
    await expect(check(correct, 3)).rejects.toThrow('outstanding');
    await check(correct);
    await check(
      [
        { wallet, amount: 2 },
        { wallet: other, amount: 1 }
      ],
      3
    );
  }
});
