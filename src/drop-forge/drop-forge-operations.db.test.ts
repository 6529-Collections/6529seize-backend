import * as chain from './drop-forge.chain';
import { coordinateAirdrop } from './drop-forge.airdrops';
import { ApiDropForgeManualRequestOperationEnum as Op } from '@/api/generated/models/ApiDropForgeManualRequest';
import * as policy from './drop-forge.policy';
import { JsonRpcProvider } from 'ethers';
import * as rpc from '@/ethereum-rpc/ethereum-rpc-provider';
import {
  readyLaunch,
  requestMetadataUpdate,
  coordinateManual
} from '@/drop-forge/drop-forge.operations';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  DISTRIBUTION_TABLE,
  DROP_FORGE_EVIDENCE_TABLE,
  MINTING_MERKLE_ROOTS_TABLE
} from '@/constants';
import { populateDistributionNormalized } from '@/api/distributions/api.distributions.service';
import { insertMintingMerkleRoot } from '@/api/minting-claims/api.minting-claims.db';
import { sqlExecutor } from '@/sql-executor';
import {
  evidenceForClaim,
  storeEvidence
} from '@/drop-forge/drop-forge.evidence';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { airdropAttempts } from './drop-forge.airdrops.repository';
import {
  dropForgeRepository,
  launchId
} from '@/drop-forge/drop-forge.repository';
import * as config from '@/drop-forge/drop-forge.config';
import * as schedule from '@/drop-forge/drop-forge.schedule';
import * as reporting from '@/drop-forge/drop-forge.reporting-access';
import * as wake from '@/drop-forge/drop-forge.wake';
import { claimAbi, EthereumLaunchChain } from '@/drop-forge/drop-forge.chain';
import {
  testConfig,
  testMuseumSource,
  testSource,
  testPlan,
  testLaunchData
} from '@/drop-forge/drop-forge.test-fixtures';
import * as settings from '@/drop-forge/drop-forge.settings';
import { clearDropForgeTestTables } from '@/drop-forge/drop-forge.db-test-fixtures';
beforeEach(async () => {
  await clearDropForgeTestTables();
  jest.spyOn(config, 'getDropForgeConfig').mockReturnValue(testConfig);
  jest.spyOn(config, 'launchConfigured').mockReturnValue(true);
  jest
    .spyOn(rpc, 'getEthereumRpcProvider')
    .mockReturnValue({} as JsonRpcProvider);
  jest.spyOn(EthereumLaunchChain.prototype, 'now').mockResolvedValue(1100);
  jest.spyOn(EthereumLaunchChain.prototype, 'nonce').mockResolvedValue(0);
  jest.spyOn(dropForgeRepository, 'source').mockResolvedValue(testSource);
  jest.spyOn(dropForgeRepository, 'assertPrepared').mockResolvedValue();
  jest
    .spyOn(schedule, 'standardLaunchPlan')
    .mockReturnValue({ ...testPlan, initialize_at: 1100 });
  jest.spyOn(reporting, 'validateForgeReporting').mockResolvedValue('bot');
  jest.spyOn(wake, 'wakeDropForge').mockResolvedValue();
});
afterEach(() => {
  jest.restoreAllMocks();
});
it('rejects a new Ready request when Automatic launch is off', async () => {
  await settings.updateForgeSettings(testConfig, testConfig.signer, {
    revision: 0,
    automation_enabled: false
  });
  await expect(readyLaunch(1, {})).rejects.toThrow('Automatic launch is off');
  expect(wake.wakeDropForge).not.toHaveBeenCalled();
});
it('accepts concurrent Ready clicks as one immediately due launch', async () => {
  const [a, b] = await Promise.all([readyLaunch(1, {}), readyLaunch(1, {})]);
  expect(a.id).toBe(b.id);
  expect(a.state).toBe('ARMED');
  expect(b.state).toBe('ARMED');
  expect(a.data.actions[0].due).toBe(1100);
  expect(a.data.managed).toBe(true);
});
it('keeps the Museum marker and original action when building Launch from saved evidence', async () => {
  const hash = '0x' + 'ab'.repeat(32);
  jest.mocked(dropForgeRepository.source).mockResolvedValue(testMuseumSource);
  await storeEvidence(
    testConfig,
    595,
    hash,
    'PHASE0_AIRDROP',
    {},
    undefined,
    true
  );
  const launch = await readyLaunch(595, {});
  const saved = await dropForgeRepository.find(launch.id, {});
  expect(saved?.data.manual_transactions).toEqual([
    { hash, action: 'PHASE0_AIRDROP', museum_transfer: true, state: 'PENDING' }
  ]);
});
it('accepts a legacy finalized distribution and rejects stale allocations', async () => {
  jest.mocked(dropForgeRepository.assertPrepared).mockRestore();
  const claim = 91;
  const contract = testConfig.creator;
  const distribution = testSource.rows[0];
  const { phase, wallet, count, count_airdrop, count_allowlist } = distribution;
  const params = {
    claim,
    contract,
    phase,
    wallet,
    count,
    count_airdrop,
    count_allowlist
  };

  try {
    await sqlExecutor.execute(
      `INSERT INTO ${DISTRIBUTION_TABLE} (card_id, contract, phase, wallet, count, count_airdrop, count_allowlist) VALUES (:claim, :contract, :phase, :wallet, :count, :count_airdrop, :count_allowlist)`,
      params
    );
    await insertMintingMerkleRoot(
      contract,
      claim,
      phase,
      testLaunchData().phases[0].root
    );
    await populateDistributionNormalized(contract, claim);

    const changed = {
      ...distribution,
      count: count + 1,
      count_airdrop: count_airdrop + 1
    };
    jest
      .mocked(dropForgeRepository.source)
      .mockResolvedValue({ ...testSource, rows: [changed] });
    await expect(readyLaunch(claim, {})).rejects.toThrow(
      'Finalize the current distribution'
    );
    expect(wake.wakeDropForge).not.toHaveBeenCalled();

    jest.mocked(dropForgeRepository.source).mockResolvedValue(testSource);
    await expect(readyLaunch(claim, {})).resolves.toMatchObject({
      state: 'ARMED'
    });
  } finally {
    for (const table of [
      DISTRIBUTION_NORMALIZED_TABLE,
      DISTRIBUTION_TABLE,
      MINTING_MERKLE_ROOTS_TABLE
    ])
      await sqlExecutor.execute(
        `DELETE FROM ${table} WHERE contract = :contract AND card_id = :claim`,
        params
      );
  }
});

it('queues one published metadata update without replaying initialized or airdrop actions', async () => {
  const ready = await readyLaunch(1, {});
  await dropForgeRepository.change(
    ready.id,
    async (record) => {
      record.data.actions[0].state = 'CONFIRMED';
    },
    {}
  );
  jest
    .spyOn(dropForgeRepository, 'source')
    .mockResolvedValue({ ...testSource, metadata: 'new-publication' });
  const updated = await requestMetadataUpdate(1, {});
  const repeated = await requestMetadataUpdate(1, {});
  expect(
    updated.data.actions.filter((action) => action.kind === 'METADATA')
  ).toHaveLength(1);
  expect(
    repeated.data.actions.filter((action) => action.kind === 'METADATA')
  ).toHaveLength(1);
  expect(updated.data.actions[0].state).toBe('CONFIRMED');
  await dropForgeRepository.change(
    ready.id,
    async (record) => {
      record.state = 'BLOCKED';
      record.error =
        'A newer Craft publication exists; request its metadata update';
    },
    {}
  );
  jest
    .spyOn(dropForgeRepository, 'source')
    .mockResolvedValue({ ...testSource, metadata: 'newest-publication' });
  const newest = await requestMetadataUpdate(1, {});
  expect(newest.state).toBe('RUNNING');
  expect(
    newest.data.actions.filter((it) => it.kind === 'METADATA')
  ).toHaveLength(1);
  expect(
    newest.data.actions.find((it) => it.kind === 'METADATA')?.target_metadata
  ).toBe('newest-publication');
  expect(newest.data.actions[0].state).toBe('CONFIRMED');
});
it('pauses for manual work and cancels only when no nonce was consumed', async () => {
  const ready = await readyLaunch(1, {});
  const lease = await coordinateManual(
    1,
    testConfig.signer,
    'BEGIN',
    undefined,
    undefined,
    undefined,
    {}
  );
  expect(lease).not.toBeNull();
  expect((await dropForgeRepository.find(ready.id, {}))?.state).toBe('PAUSED');
  await coordinateManual(
    1,
    testConfig.signer,
    'CANCEL',
    undefined,
    undefined,
    undefined,
    {}
  );
  expect((await dropForgeRepository.find(ready.id, {}))?.state).toBe('ARMED');
  const next = await coordinateManual(
    1,
    testConfig.signer,
    'BEGIN',
    undefined,
    undefined,
    undefined,
    {}
  );
  jest.spyOn(EthereumLaunchChain.prototype, 'nonce').mockResolvedValue(1);
  await expect(
    coordinateManual(
      1,
      testConfig.signer,
      'CANCEL',
      next ?? undefined,
      undefined,
      undefined,
      {}
    )
  ).rejects.toThrow('uncertain');
});

it('records direct ETH payment evidence under its manual lease without treating it as a contract call', async () => {
  const ready = await readyLaunch(1, {});
  const payment = jest
    .spyOn(EthereumLaunchChain.prototype, 'inspectPaymentSubmission')
    .mockResolvedValue();
  const contract = jest.spyOn(
    EthereumLaunchChain.prototype,
    'inspectTransaction'
  );
  const lease = await coordinateManual(
    1,
    testConfig.signer,
    'BEGIN',
    undefined,
    undefined,
    'PAY_ARTIST',
    {}
  );
  const hash = '0x' + 'ab'.repeat(32);
  await coordinateManual(
    1,
    testConfig.signer,
    'SUBMIT',
    lease!,
    hash,
    'PAY_ARTIST',
    {}
  );
  expect(payment).toHaveBeenCalledWith(hash, testConfig.signer);
  expect(contract).not.toHaveBeenCalled();
  const stored = (await dropForgeRepository.find(ready.id, {}))!;
  expect(stored.data.manual_transactions).toEqual([
    expect.objectContaining({ hash, action: 'PAY_ARTIST', state: 'PENDING' })
  ]);
  expect(stored.data.manual_lease).toBeUndefined();
});
it.each([undefined, 'TEAM_AIRDROP'])(
  'keeps Museum evidence after a Launch update rolls back with prior category %s',
  async (priorAction) => {
    const ready = await readyLaunch(1, {});
    const hint = 'NETWORK_MUSEUM_AIRDROP';
    jest.mocked(dropForgeRepository.source).mockResolvedValue({
      ...testSource,
      rows: [
        ...testSource.rows,
        {
          ...testSource.rows[0],
          phase: 'Airdrop - Network Museum',
          wallet: NETWORK_MUSEUM_ALLOCATION.address,
          count: 1,
          count_airdrop: 1
        }
      ]
    });
    const hash = '0x' + 'ab'.repeat(32);
    if (priorAction) {
      await storeEvidence(testConfig, 1, hash, priorAction, {});
      await dropForgeRepository.change(
        ready.id,
        (record) => {
          record.data.manual_transactions = [
            {
              hash,
              state: 'PENDING',
              action: priorAction,
              verification_error: 'Manual airdrop category is ambiguous'
            }
          ];
        },
        {}
      );
    }
    const lease = await coordinateManual(
      1,
      testConfig.signer,
      'BEGIN',
      undefined,
      undefined,
      hint,
      {}
    );
    expect(lease).not.toBeNull();
    jest
      .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
      .mockResolvedValue({
        calldata: claimAbi.encodeFunctionData('airdrop', [
          testConfig.creator,
          1,
          [NETWORK_MUSEUM_ALLOCATION.address],
          [1]
        ]),
        receipt: null
      });
    const save = dropForgeRepository.save.bind(dropForgeRepository);
    jest
      .spyOn(dropForgeRepository, 'save')
      .mockImplementationOnce(async (...args) => {
        await save(...args);
        throw new Error('Launch update rolled back');
      });

    await expect(
      coordinateManual(1, testConfig.signer, 'SUBMIT', lease!, hash, hint, {})
    ).rejects.toThrow('Launch update rolled back');
    await expect(evidenceForClaim(testConfig, 1, {})).resolves.toEqual([
      { hash, action: priorAction ?? hint, museum_transfer: true }
    ]);
    const stored = await dropForgeRepository.find(ready.id, {});
    expect(stored?.data.manual_lease?.id).toBe(lease);
    expect(stored?.data.manual_transactions?.[0]?.action).toBe(priorAction);
    jest
      .spyOn(EthereumLaunchChain.prototype, 'receipt')
      .mockResolvedValue(null);
    await expect(
      coordinateManual(
        1,
        testConfig.signer,
        'BEGIN',
        undefined,
        undefined,
        hint,
        {}
      )
    ).rejects.toThrow('requires a confirmed revert');
  }
);
it('retains the Museum flag when later evidence updates change the category', async () => {
  const hash = '0x' + 'fe'.repeat(32);
  await storeEvidence(testConfig, 1, hash, 'TEAM_AIRDROP', {}, undefined, true);
  await storeEvidence(testConfig, 1, hash, undefined, {});
  await expect(evidenceForClaim(testConfig, 1, {})).resolves.toEqual([
    { hash, action: 'TEAM_AIRDROP', museum_transfer: true }
  ]);
  await storeEvidence(
    testConfig,
    1,
    hash,
    'PHASE0_AIRDROP',
    {},
    'TEAM_AIRDROP'
  );
  await expect(
    storeEvidence(
      testConfig,
      2,
      hash,
      'ARTIST_AIRDROP',
      {},
      'PHASE0_AIRDROP',
      true
    )
  ).rejects.toThrow('already assigned');
  await expect(evidenceForClaim(testConfig, 1, {})).resolves.toEqual([
    { hash, action: 'PHASE0_AIRDROP', museum_transfer: true }
  ]);
  await expect(evidenceForClaim(testConfig, 2, {})).resolves.toEqual([]);
});

it('refuses reusing payment evidence on another claim without relabeling the original proof', async () => {
  const hash = '0x' + 'cd'.repeat(32);
  await storeEvidence(testConfig, 1, hash, undefined, {});
  await expect(
    storeEvidence(testConfig, 2, hash, 'PAY_ARTIST', {})
  ).rejects.toThrow('already assigned');
  const row = await sqlExecutor.oneOrNull<{
    claim_id: number;
    action: string | null;
  }>(
    `SELECT claim_id, action FROM ${DROP_FORGE_EVIDENCE_TABLE} WHERE hash = :hash`,
    { hash }
  );
  expect(row).toMatchObject({ claim_id: 1, action: null });
});

it('includes an uncommitted manual reservation in a status snapshot in the same transaction without taking a signer lock', async () => {
  jest.mocked(config.launchConfigured).mockReturnValue(false);
  jest
    .spyOn(policy, 'getDropForgePolicy')
    .mockReturnValue({ ...testConfig, chainId: 11155111 } as ReturnType<
      typeof policy.getDropForgePolicy
    >);
  const lock = jest.spyOn(dropForgeRepository, 'wallet');
  const id = launchId(testConfig.chainId, testConfig.creator, 1);
  const attempt = {
    id: '98ad9c68-4fdb-4652-871c-599a3be3eb59',
    wallet: testConfig.signer.toLowerCase(),
    nonce: 0,
    batches: [
      {
        action: 'PHASE0_AIRDROP',
        recipients: [{ wallet: testSource.rows[0].wallet, amount: 1 }]
      }
    ]
  };
  await sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
    const ctx = { connection };
    await airdropAttempts.insert(id, testConfig.chainId, attempt, ctx);
    const status = await coordinateAirdrop(
      1,
      testConfig.receiver,
      { operation: Op.AirdropStatus },
      ctx
    );
    expect(status.reservations).toMatchObject([
      { id: attempt.id, state: 'RESERVED', owned: false }
    ]);
    expect(lock).not.toHaveBeenCalled();
  });
});

it.each([
  {
    claim: 594,
    action: 'PHASE0_AIRDROP',
    source: testSource,
    recipient: testSource.rows[0].wallet
  },
  {
    claim: 595,
    action: 'NETWORK_MUSEUM_AIRDROP',
    source: testMuseumSource,
    recipient: NETWORK_MUSEUM_ALLOCATION.address
  }
])(
  'serializes competing manual-only $action operators before the wallet and after recording the hash',
  async ({ claim, action, source, recipient }) => {
    jest.mocked(dropForgeRepository.source).mockResolvedValue(source);
    jest.mocked(config.launchConfigured).mockReturnValue(false);
    jest
      .spyOn(policy, 'getDropForgePolicy')
      .mockReturnValue({ ...testConfig, chainId: 11155111 } as ReturnType<
        typeof policy.getDropForgePolicy
      >);
    const getTransaction = jest.fn().mockResolvedValue(null);
    jest.mocked(rpc.getEthereumRpcProvider).mockReturnValue({
      getTransactionCount: async () => 0,
      getTransaction,
      getTransactionReceipt: async () => null
    } as unknown as JsonRpcProvider);
    const reserve = {
      operation: Op.ReserveAirdrop,
      batches: [
        {
          action,
          recipients: [{ wallet: recipient, amount: 1 }]
        }
      ]
    };
    const operators = [testConfig.receiver, testConfig.signer];
    const results = await Promise.allSettled(
      operators.map((wallet) => coordinateAirdrop(claim, wallet, reserve, {}))
    );
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    const result = results[winner];
    const loser = results[1 - winner];
    expect(loser).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({
        message: expect.stringContaining('already reserved')
      })
    });
    if (result.status !== 'fulfilled') throw new Error('Reservation failed');
    const hash = '0x' + 'aa'.repeat(32);
    await expect(
      coordinateAirdrop(
        claim,
        operators[winner],
        {
          operation: Op.RecordAirdrop,
          lease_id: result.value.lease_id!,
          hash: '0x' + 'dd'.repeat(32)
        },
        {}
      )
    ).rejects.toThrow('not yet available');
    getTransaction.mockResolvedValue({
      chainId: BigInt(11155111),
      from: operators[winner],
      nonce: 0,
      to: testConfig.proxy,
      data: claimAbi.encodeFunctionData('airdrop', [
        testConfig.creator,
        claim,
        [recipient],
        [1]
      ]),
      value: BigInt(0)
    });
    const recorded = await coordinateAirdrop(
      claim,
      operators[winner],
      {
        operation: Op.RecordAirdrop,
        lease_id: result.value.lease_id!,
        hash
      },
      {}
    );
    expect(recorded.reservations).toMatchObject([{ hash, state: 'SUBMITTED' }]);
    await expect(
      coordinateAirdrop(claim, operators[1 - winner], reserve, {})
    ).rejects.toThrow('already reserved');
  }
);

it('keeps a speed-up and verified wallet nonce across separate manual-only requests until the replacement confirms', async () => {
  jest.mocked(config.launchConfigured).mockReturnValue(false);
  const chainId = 11155111;
  jest
    .spyOn(policy, 'getDropForgePolicy')
    .mockReturnValue({ ...testConfig, chainId } as ReturnType<
      typeof policy.getDropForgePolicy
    >);
  const wallet = testConfig.signer;
  const recipient = testSource.rows[0].wallet;
  const calldata = claimAbi.encodeFunctionData('airdrop', [
    testConfig.creator,
    1,
    [recipient],
    [1]
  ]);
  const original = '0x' + 'aa'.repeat(32);
  const replacement = '0x' + 'bb'.repeat(32);
  const receipt = {
    status: 1,
    confirmations: 6,
    blockHash: 'canonical',
    blockNumber: 1,
    fee_wei: '0'
  };
  const nonce = 7;
  jest.mocked(rpc.getEthereumRpcProvider).mockReturnValue({
    getTransactionCount: async () => 5,
    getTransaction: async (hash: string) =>
      hash === replacement
        ? {
            from: wallet,
            to: testConfig.proxy,
            chainId: BigInt(chainId),
            value: BigInt(0),
            nonce,
            data: calldata
          }
        : null
  } as unknown as JsonRpcProvider);
  const inspect = jest
    .spyOn(chain, 'inspectDropForgeTransaction')
    .mockResolvedValue({ calldata, nonce, receipt: null });
  const read = jest
    .spyOn(chain, 'readDropForgeReceipt')
    .mockResolvedValue(null);
  const reserve = {
    operation: Op.ReserveAirdrop,
    batches: [
      {
        action: 'PHASE0_AIRDROP',
        recipients: [{ wallet: recipient, amount: 1 }]
      }
    ]
  };
  const lease_id = (await coordinateAirdrop(1, wallet, reserve, {})).lease_id!;
  await coordinateAirdrop(
    1,
    wallet,
    { operation: Op.RecordAirdrop, lease_id, hash: original },
    {}
  );
  inspect.mockRejectedValue(new Error('Original transaction dropped'));
  await coordinateAirdrop(
    1,
    wallet,
    { operation: Op.RecoverAirdrop, lease_id, hash: replacement },
    {}
  );
  const status = () =>
    coordinateAirdrop(
      1,
      testConfig.receiver,
      { operation: Op.AirdropStatus },
      {}
    );
  expect((await status()).reservations).toMatchObject([
    {
      owned: false,
      hash: original,
      replacement_hash: replacement,
      state: 'SUBMITTED'
    }
  ]);
  await expect(
    coordinateAirdrop(1, testConfig.receiver, reserve, {})
  ).rejects.toThrow('already reserved');
  read.mockResolvedValue(receipt);
  inspect.mockResolvedValue({ calldata, nonce, receipt });
  expect((await status()).reservations).toMatchObject([
    { hash: replacement, state: 'CONFIRMED' }
  ]);
  expect((await status()).reservations?.[0]?.replacement_hash).toBeUndefined();
  expect(inspect.mock.calls.map((call) => call[4])).toEqual([
    original,
    original,
    replacement
  ]);
  await expect(
    coordinateAirdrop(1, testConfig.receiver, reserve, {})
  ).rejects.toThrow('already completed');
});
