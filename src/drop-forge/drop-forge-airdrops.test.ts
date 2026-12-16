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
    getTransactionCount: nonce
  } as unknown as JsonRpcProvider);
  jest.spyOn(dropForgeRepository, 'source').mockResolvedValue(testSource);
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
  jest.spyOn(airdropAttempts, 'confirm').mockImplementation(async (id) => {
    ledger.find((a) => a.id === id)!.confirmed = true;
  });
  jest.spyOn(airdropAttempts, 'release').mockImplementation(async (id) => {
    ledger = ledger.filter((a) => a.id !== id);
  });
  jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
  jest
    .spyOn(chain, 'inspectDropForgeTransaction')
    .mockResolvedValue({ calldata, receipt: null });
});
afterEach(() => jest.restoreAllMocks());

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
    const attempt = request(operator, {
      operation: Op.ReserveAirdrop,
      batches: [
        {
          action: 'NETWORK_MUSEUM_AIRDROP',
          recipients: [{ wallet: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 }]
        }
      ]
    });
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
  const result = await request(operator, {
    operation: Op.RecordAirdrop,
    lease_id,
    hash
  });
  expect(result.reservations).toMatchObject([
    { hash, state: 'SUBMITTED', error: expect.stringContaining('predates') }
  ]);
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
    const target =
      action === 'RESEARCH_AIRDROP' ? RESEARCH_AIRDROP_ADDRESS : wallet;
    const input = { action, recipients: [{ wallet: target, amount: 1 }] };
    const source = {
      ...testSource,
      rows: [
        { ...testSource.rows[0], phase },
        { ...testSource.rows[0], phase: 'Phase 1', wallet: other }
      ]
    };
    const attempts = [
      { wallet: operator, nonce: 0, id: 'a', batches: [input] }
    ];
    await expect(
      assertAvailableBatches(1, source, [input], [])
    ).resolves.toBeUndefined();
    await expect(
      assertAvailableBatches(1, source, [input], attempts)
    ).rejects.toThrow('already reserved');
    await expect(
      assertAvailableBatches(
        1,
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

it('credits a mixed transaction by category when the Museum also subscribed', async () => {
  const data = testLaunchData();
  data.actions[1].label = 'Phase 0 Subscription Airdrops';
  data.actions.push({
    ...data.actions[1],
    label: 'Airdrop - Network Museum',
    id: 'museum'
  });
  const record: LaunchRecord = {
    data,
    id: 'mixed',
    revision: 0,
    state: 'ARMED',
    updated_at: 0,
    error: null
  };
  const batches = [batch, { ...batch, action: 'NETWORK_MUSEUM_AIRDROP' }];
  const source = {
    ...testSource,
    rows: [
      ...testSource.rows,
      { ...testSource.rows[0], phase: 'Airdrop - Network Museum' }
    ]
  };
  ledger = [{ id: 'one', wallet: operator, nonce: 0, batches, hash }];
  const attempts = ledger.map((attempt) => ({ ...attempt }));
  await assertAvailableBatches(595, source, batches, [], data);
  await expect(
    assertAvailableBatches(595, source, [batch], attempts, data)
  ).rejects.toThrow('already reserved');
  expect(() => assertReservedTransfer(batches, calldata)).toThrow(
    'does not match'
  );
  const inspectTransaction = jest.fn().mockResolvedValue({
    calldata: chain.claimAbi.encodeFunctionData('airdrop', [
      testConfig.creator,
      1,
      [wallet],
      [2]
    ]),
    receipt
  });
  await reconcileAirdrops(
    attempts,
    testConfig,
    1,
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
    1,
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
