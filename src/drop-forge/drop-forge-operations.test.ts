import { JsonRpcProvider } from 'ethers';
import { airdropAttempts } from '@/drop-forge/drop-forge.airdrops.repository';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import * as config from '@/drop-forge/drop-forge.config';
import * as rpc from '@/ethereum-rpc/ethereum-rpc-provider';
import * as wake from '@/drop-forge/drop-forge.wake';
import {
  claimAbi,
  encodeLaunchAction,
  EthereumLaunchChain
} from '@/drop-forge/drop-forge.chain';
import { mapLaunch } from '@/drop-forge/drop-forge.service';
import { canRetryWalletBlock } from '@/drop-forge/drop-forge.wallet-retry';
import { dropForgeRepository } from '@/drop-forge/drop-forge.repository';
import * as evidence from '@/drop-forge/drop-forge.evidence';
import {
  requestMetadataUpdate,
  coordinateManual
} from '@/drop-forge/drop-forge.operations';
import { hashLaunchDistribution } from '@/drop-forge/drop-forge.plan';
import {
  museumReceiptCases,
  testConfig,
  testSource,
  testLaunchData
} from '@/drop-forge/drop-forge.test-fixtures';
import { LaunchRecord } from '@/drop-forge/drop-forge.types';
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let record: LaunchRecord;
beforeEach(() => {
  record = {
    id: 'launch',
    revision: 1,
    state: 'COMPLETED',
    error: null,
    data: testLaunchData(),
    updated_at: 1
  };
  record.data.managed = true;
  record.data.distribution_hash = hashLaunchDistribution(testSource);
  record.data.actions.forEach((action) => {
    action.state = 'CONFIRMED';
  });
  jest.spyOn(airdropAttempts, 'list').mockResolvedValue([]);
  jest.spyOn(config, 'getDropForgeConfig').mockReturnValue(testConfig);
  jest.spyOn(config, 'launchConfigured').mockReturnValue(true);
  jest
    .spyOn(rpc, 'getEthereumRpcProvider')
    .mockReturnValue({} as JsonRpcProvider);
  jest.spyOn(EthereumLaunchChain.prototype, 'now').mockResolvedValue(1100);
  jest
    .spyOn(dropForgeRepository, 'source')
    .mockResolvedValue({ ...testSource, metadata: 'publication-b' });
  jest
    .spyOn(dropForgeRepository, 'find')
    .mockImplementation(async () => record);
  jest
    .spyOn(dropForgeRepository, 'change')
    .mockImplementation(async (_id, fn) => {
      const result = await fn(record, {});
      record.revision++;
      return result;
    });
  jest.spyOn(wake, 'wakeDropForge').mockResolvedValue();
});
afterEach(() => {
  jest.restoreAllMocks();
});
it('reopens only metadata work and deduplicates requests without replaying completed airdrops', async () => {
  await requestMetadataUpdate(1, {});
  await requestMetadataUpdate(1, {});
  expect(record.state).toBe('RUNNING');
  expect(
    record.data.actions.filter((it) => it.kind === 'METADATA')
  ).toHaveLength(1);
  expect(
    record.data.actions
      .filter((it) => it.kind === 'AIRDROP')
      .every((it) => it.state === 'CONFIRMED')
  ).toBe(true);
});
it('supersedes stale unsigned metadata and recovers its precise publication block', async () => {
  await requestMetadataUpdate(1, {});
  record.state = 'BLOCKED';
  record.error =
    'A newer Craft publication exists; request its metadata update';
  jest
    .spyOn(dropForgeRepository, 'source')
    .mockResolvedValue({ ...testSource, metadata: 'publication-c' });
  await requestMetadataUpdate(1, {});
  expect(record.state).toBe('RUNNING');
  expect(record.error).toBeNull();
  const actions = record.data.actions.filter((it) => it.kind === 'METADATA');
  expect(actions).toHaveLength(1);
  expect(actions[0].target_metadata).toBe('publication-c');
});
it('does not replace a metadata transaction already signed or change allocation inputs', async () => {
  await requestMetadataUpdate(1, {});
  record.data.actions.find((it) => it.kind === 'METADATA')!.state = 'SIGNED';
  jest
    .spyOn(dropForgeRepository, 'source')
    .mockResolvedValue({ ...testSource, metadata: 'publication-c' });
  await expect(requestMetadataUpdate(1, {})).rejects.toThrow('in flight');
  jest.spyOn(dropForgeRepository, 'source').mockResolvedValue({
    ...testSource,
    edition: 101,
    metadata: 'publication-c'
  });
  await expect(requestMetadataUpdate(1, {})).rejects.toThrow(
    'Edition or distribution'
  );
});

it('leaves manual operations available without automation configuration', async () => {
  jest.spyOn(config, 'launchConfigured').mockReturnValue(false);
  await expect(
    coordinateManual(
      1,
      testConfig.signer,
      'BEGIN',
      undefined,
      undefined,
      undefined,
      {}
    )
  ).resolves.toBeNull();
  expect(config.getDropForgeConfig).not.toHaveBeenCalled();
  expect(dropForgeRepository.find).not.toHaveBeenCalled();
});

describe('Museum transaction evidence before a launch', () => {
  const hint = 'NETWORK_MUSEUM_AIRDROP';
  beforeEach(() => {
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
  });
  const hash = '0x' + 'ab'.repeat(32);
  const receipt = {
    blockNumber: 10,
    blockHash: 'canonical',
    confirmations: 12,
    fee_wei: '0'
  };

  const proofs = [
    { hash, action: hint },
    { hash, action: 'TEAM_AIRDROP', museum_transfer: true as const }
  ];
  it.each(
    proofs.flatMap((proof) =>
      museumReceiptCases.map((outcome) => ({ proof, ...outcome }))
    )
  )(
    'checks $proof.action evidence before Museum BEGIN for a $description',
    async ({ proof, receipt: outcome, error }) => {
      jest.spyOn(dropForgeRepository, 'find').mockResolvedValue(null);
      const lock = jest
        .spyOn(dropForgeRepository, 'wallet')
        .mockImplementation(async (_id, fn) =>
          fn({ launch_id: null, action_id: null }, {})
        );
      jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue([proof]);
      const getReceipt = jest
        .spyOn(EthereumLaunchChain.prototype, 'receipt')
        .mockResolvedValue(outcome);

      const begin = coordinateManual(
        1,
        testConfig.signer,
        'BEGIN',
        undefined,
        undefined,
        hint,
        {}
      );
      if (error) {
        await expect(begin).rejects.toThrow(error);
        expect(lock).not.toHaveBeenCalled();
      } else {
        await expect(begin).resolves.toBeNull();
        expect(getReceipt.mock.invocationCallOrder[0]).toBeLessThan(
          lock.mock.invocationCallOrder[0]
        );
      }
      expect(getReceipt).toHaveBeenCalledWith(hash);
    }
  );

  it.each(['missing', 'unavailable'] as const)(
    'blocks Museum BEGIN as already completed when another receipt is %s',
    async (issue) => {
      const completedHash = '0x' + 'cd'.repeat(32);
      jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue([
        { hash, action: hint },
        { hash: completedHash, action: 'TEAM_AIRDROP', museum_transfer: true }
      ]);
      const read = jest.spyOn(EthereumLaunchChain.prototype, 'receipt');
      if (issue === 'missing') read.mockResolvedValueOnce(null);
      else read.mockRejectedValueOnce(new Error('Receipt lookup failed'));
      read.mockResolvedValueOnce({ ...receipt, status: 1 });
      const lock = jest.spyOn(dropForgeRepository, 'wallet');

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
      ).rejects.toThrow('already completed');
      expect(read).toHaveBeenCalledWith(completedHash);
      expect(lock).not.toHaveBeenCalled();
    }
  );

  it('checks the Museum marker even when a pending Launch proof has another action', async () => {
    record.state = 'ARMED';
    record.data.manual_transactions = [
      {
        hash,
        state: 'PENDING',
        action: 'PHASE0_AIRDROP',
        museum_transfer: true
      }
    ];
    jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue([]);
    jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) =>
        fn({ launch_id: null, action_id: null }, {})
      );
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
    ).rejects.toThrow('already submitted or completed');
    expect(record.data.manual_lease).toBeUndefined();
  });

  it('retires a reverted draft proof before granting the replacement lease', async () => {
    record.state = 'DRAFT';
    record.data.manual_transactions = [
      { hash, state: 'PENDING', action: hint }
    ];
    jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) =>
        fn({ launch_id: null, action_id: null }, {})
      );
    jest
      .spyOn(evidence, 'evidenceForClaim')
      .mockResolvedValue([{ hash, action: hint }]);
    jest
      .spyOn(EthereumLaunchChain.prototype, 'receipt')
      .mockResolvedValue({ ...receipt, status: 0 });
    jest.spyOn(EthereumLaunchChain.prototype, 'nonce').mockResolvedValue(7);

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
    ).resolves.toEqual(expect.any(String));
    expect(record.data.manual_transactions[0]).toMatchObject({
      state: 'FAILED',
      block_number: receipt.blockNumber,
      block_hash: receipt.blockHash
    });
    expect(record.data.manual_lease?.action).toBe(hint);
  });

  it.each(['DRAFT', 'ARMED'] as const)(
    'retains a rejected Museum submission after another operator takes a lease on a %s claim',
    async (priorState) => {
      record.state = priorState;
      const competingLease = {
        id: 'competing-lease',
        wallet: testConfig.receiver,
        previous_state: priorState,
        nonce: 7
      };
      const archived: Awaited<ReturnType<typeof evidence.evidenceForClaim>> =
        [];
      jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue(archived);
      jest
        .spyOn(evidence, 'storeEvidence')
        .mockImplementation(async (_config, _claim, storedHash, action) => {
          if (!archived.some((proof) => proof.hash === storedHash))
            archived.push({ hash: storedHash, action });
        });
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
      jest.spyOn(EthereumLaunchChain.prototype, 'nonce').mockResolvedValue(7);
      jest
        .spyOn(EthereumLaunchChain.prototype, 'receipt')
        .mockResolvedValue(null);
      const pending = { launch_id: null, action_id: null };
      const lock = jest.spyOn(dropForgeRepository, 'wallet');
      const commit = jest.fn();
      lock
        .mockImplementationOnce(async (_id, fn) => fn(pending, {}))
        .mockImplementationOnce(async (_id, fn) => {
          record.state = 'PAUSED';
          record.data.manual_lease = competingLease;
          const result = await fn(pending, {});
          commit();
          return result;
        })
        .mockImplementation(async (_id, fn) => fn(pending, {}));

      await expect(
        coordinateManual(
          1,
          testConfig.signer,
          'SUBMIT',
          undefined,
          hash,
          hint,
          {}
        )
      ).rejects.toThrow('ownership changed');
      expect(commit).toHaveBeenCalledTimes(1);
      expect(archived).toEqual([{ hash, action: hint }]);
      expect(record.data.manual_transactions).toEqual([
        expect.objectContaining({ hash, action: hint, state: 'PENDING' })
      ]);
      expect(record.data.manual_lease).toEqual(competingLease);
      expect(record.data.events).toContainEqual(
        expect.objectContaining({
          audit_only: true,
          content: 'Claim #1: Manual transaction evidence recorded: ' + hash
        })
      );

      await coordinateManual(
        1,
        competingLease.wallet,
        'CANCEL',
        competingLease.id,
        undefined,
        undefined,
        {}
      );
      expect(record.state).toBe(priorState);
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
      expect(record.data.manual_lease).toBeUndefined();
    }
  );

  it('archives a validated Museum submission without a launch record', async () => {
    jest.spyOn(dropForgeRepository, 'find').mockResolvedValue(null);
    jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) =>
        fn({ launch_id: null, action_id: null }, {})
      );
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
    const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();

    await expect(
      coordinateManual(
        1,
        testConfig.signer,
        'SUBMIT',
        undefined,
        hash,
        hint,
        {}
      )
    ).resolves.toBeNull();
    expect(archive).toHaveBeenCalledWith(
      testConfig,
      1,
      hash,
      hint,
      {},
      undefined,
      true
    );
  });

  it.each([
    { claim: 595, suppliedCategory: 'TEAM_AIRDROP', category: hint },
    { claim: 595, suppliedCategory: undefined, category: hint },
    { claim: 594, suppliedCategory: 'TEAM_AIRDROP', category: 'TEAM_AIRDROP' }
  ])(
    'archives a standalone transfer on claim $claim as $category',
    async ({ claim, suppliedCategory, category }) => {
      jest.spyOn(dropForgeRepository, 'find').mockResolvedValue(null);
      jest
        .spyOn(dropForgeRepository, 'wallet')
        .mockImplementation(async (_id, fn) =>
          fn({ launch_id: null, action_id: null }, {})
        );
      jest
        .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
        .mockResolvedValue({
          calldata: claimAbi.encodeFunctionData('airdrop', [
            testConfig.creator,
            claim,
            [NETWORK_MUSEUM_ALLOCATION.address],
            [1]
          ]),
          receipt: null
        });
      const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();

      await expect(
        coordinateManual(
          claim,
          testConfig.signer,
          'SUBMIT',
          undefined,
          hash,
          suppliedCategory,
          {}
        )
      ).resolves.toBeNull();
      expect(archive.mock.calls[0]?.slice(0, 5)).toEqual([
        testConfig,
        claim,
        hash,
        category,
        {}
      ]);
      expect(archive.mock.calls[0]?.[6]).toBe(
        category === hint ? true : undefined
      );
    }
  );

  it('does not archive the Museum subscriber as a Museum transfer for an unhinted mixed submission', async () => {
    record.data.claim_id = 595;
    record.data.actions.push({
      ...record.data.actions[1],
      id: 'subscription',
      label: 'Phase 0 Subscription Airdrops',
      state: 'PENDING',
      recipients: [
        { address: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 },
        { address: testConfig.receiver, amount: 2 }
      ]
    });
    const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
    jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) =>
        fn({ launch_id: null, action_id: null }, {})
      );
    jest
      .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
      .mockResolvedValue({
        calldata: claimAbi.encodeFunctionData('airdrop', [
          testConfig.creator,
          595,
          [testConfig.receiver, NETWORK_MUSEUM_ALLOCATION.address],
          [2, 1]
        ]),
        receipt: null
      });
    await coordinateManual(
      595,
      testConfig.signer,
      'SUBMIT',
      undefined,
      hash,
      undefined,
      {}
    );
    expect(archive).toHaveBeenCalled();
    expect(archive.mock.calls.some((call) => call[6] || call[3] === hint)).toBe(
      false
    );
  });

  it('guards a Museum copy archived as part of an unclassified airdrop', async () => {
    record.data.claim_id = 595;
    const proofs: Awaited<ReturnType<typeof evidence.evidenceForClaim>> = [];
    jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue(proofs);
    jest
      .spyOn(evidence, 'storeEvidence')
      .mockImplementation(
        async (
          _config,
          _claim,
          storedHash,
          action,
          _ctx,
          _replaceAction,
          museumTransfer
        ) => {
          proofs.push({
            hash: storedHash,
            action,
            ...(museumTransfer ? { museum_transfer: true as const } : {})
          });
        }
      );
    jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) =>
        fn({ launch_id: null, action_id: null }, {})
      );
    jest
      .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
      .mockResolvedValue({
        calldata: claimAbi.encodeFunctionData('airdrop', [
          testConfig.creator,
          595,
          [testConfig.receiver, NETWORK_MUSEUM_ALLOCATION.address],
          [2, 1]
        ]),
        receipt: null
      });
    jest
      .spyOn(EthereumLaunchChain.prototype, 'receipt')
      .mockResolvedValue(null);

    await coordinateManual(
      595,
      testConfig.signer,
      'SUBMIT',
      undefined,
      hash,
      undefined,
      {}
    );
    expect(proofs).toEqual([
      { hash, action: undefined, museum_transfer: true }
    ]);
    expect(record.data.manual_transactions).toMatchObject([
      { hash, action: undefined }
    ]);
    await expect(
      coordinateManual(
        595,
        testConfig.signer,
        'BEGIN',
        undefined,
        undefined,
        hint,
        {}
      )
    ).rejects.toThrow('requires a confirmed revert');
  });

  it.each([
    { matchingAllocation: true, category: 'ARTIST_AIRDROP' },
    { matchingAllocation: false, category: hint }
  ])(
    'records an Artist-reserved transaction as $category',
    async ({ matchingAllocation, category }) => {
      record.data.claim_id = 595;
      if (matchingAllocation) {
        record.data.actions.push({
          ...record.data.actions[1],
          id: 'artist',
          label: 'Airdrop - Artist',
          state: 'PENDING',
          recipients: [
            { address: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 }
          ]
        });
      }
      record.data.manual_lease = {
        id: 'artist-lease',
        wallet: testConfig.signer,
        action: 'ARTIST_AIRDROP',
        previous_state: 'RUNNING',
        nonce: 0
      };
      jest
        .spyOn(dropForgeRepository, 'wallet')
        .mockImplementation(async (_id, fn) =>
          fn({ launch_id: null, action_id: null }, {})
        );
      jest
        .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
        .mockResolvedValue({
          calldata: claimAbi.encodeFunctionData('airdrop', [
            testConfig.creator,
            595,
            [NETWORK_MUSEUM_ALLOCATION.address],
            [1]
          ]),
          receipt: null
        });
      const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();

      await coordinateManual(
        595,
        testConfig.signer,
        'SUBMIT',
        'artist-lease',
        hash,
        'ARTIST_AIRDROP',
        {}
      );

      expect(record.data.manual_transactions).toMatchObject([
        { hash, action: category }
      ]);
      expect(archive.mock.calls[0]?.[6]).toBe(
        matchingAllocation ? undefined : true
      );
      expect(archive.mock.calls[1]?.[3]).toBe(category);
    }
  );

  it.each([false, true])(
    'updates the archive and Launch category together when the prior proof changed: %s',
    async (priorProofChanged) => {
      const priorProof = {
        hash,
        state: 'PENDING' as const,
        action: 'TEAM_AIRDROP',
        verification_error: 'Manual airdrop category is ambiguous'
      };
      record.data.manual_transactions = [priorProof];
      const pending = { launch_id: null, action_id: null };
      const lock = jest
        .spyOn(dropForgeRepository, 'wallet')
        .mockImplementationOnce(async (_id, fn) => fn(pending, {}))
        .mockImplementationOnce(async (_id, fn) => {
          if (priorProofChanged)
            delete record.data.manual_transactions![0].verification_error;
          return fn(pending, {});
        });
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
      const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();

      const submission = coordinateManual(
        1,
        testConfig.signer,
        'SUBMIT',
        undefined,
        hash,
        hint,
        {}
      );
      if (priorProofChanged) {
        await expect(submission).rejects.toThrow('already assigned');
        expect(record.data.manual_transactions[0].action).toBe('TEAM_AIRDROP');
        expect(archive).toHaveBeenCalledTimes(1);
      } else {
        await expect(submission).resolves.toBeNull();
        expect(record.data.manual_transactions[0].action).toBe(hint);
        expect(archive).toHaveBeenNthCalledWith(
          2,
          testConfig,
          1,
          hash,
          hint,
          {},
          'TEAM_AIRDROP'
        );
      }
      expect(archive).toHaveBeenNthCalledWith(
        1,
        testConfig,
        1,
        hash,
        'TEAM_AIRDROP',
        {},
        undefined,
        true
      );
      expect(lock).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    { failingOperation: 'wallet', priorAction: undefined },
    { failingOperation: 'change', priorAction: undefined },
    { failingOperation: 'change', priorAction: 'TEAM_AIRDROP' }
  ])(
    'keeps the Museum hash guarded after a Launch $failingOperation failure with prior action $priorAction',
    async ({ failingOperation, priorAction }) => {
      const archived: Awaited<ReturnType<typeof evidence.evidenceForClaim>> =
        [];
      if (priorAction) {
        record.data.manual_transactions = [
          {
            hash,
            action: priorAction,
            state: 'PENDING',
            verification_error: 'Manual airdrop category is ambiguous'
          }
        ];
      }
      const archiveConnection = { connection: {} };
      const archiveWrites: typeof archived = [];
      jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue(archived);
      jest
        .spyOn(evidence, 'storeEvidence')
        .mockImplementation(
          async (
            _config,
            _claim,
            storedHash,
            action,
            archiveCtx,
            _replaceAction,
            museumTransfer
          ) => {
            if (archiveCtx.connection === archiveConnection) {
              archiveWrites.push({
                hash: storedHash,
                action,
                ...(museumTransfer ? { museum_transfer: true as const } : {})
              });
            }
          }
        );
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
      jest
        .spyOn(EthereumLaunchChain.prototype, 'receipt')
        .mockResolvedValue(null);
      const launchCtx = { connection: { connection: {} } };
      const pending = { launch_id: null, action_id: null };
      const lock = jest
        .spyOn(dropForgeRepository, 'wallet')
        .mockImplementationOnce(async (_id, fn, parentCtx) => {
          expect(parentCtx.connection).toBeUndefined();
          const result = await fn(pending, { connection: archiveConnection });
          archived.push(...archiveWrites);
          return result;
        })
        .mockImplementation(async (_id, fn) => fn(pending, launchCtx));
      const failure = new Error('Launch write failed');
      if (failingOperation === 'wallet') lock.mockRejectedValueOnce(failure);
      else
        jest
          .spyOn(dropForgeRepository, 'change')
          .mockRejectedValueOnce(failure);

      await expect(
        coordinateManual(
          1,
          testConfig.signer,
          'SUBMIT',
          undefined,
          hash,
          hint,
          launchCtx
        )
      ).rejects.toThrow('Launch write failed');
      expect(archived).toEqual([
        {
          hash,
          action: priorAction ?? hint,
          museum_transfer: true
        }
      ]);
      expect(record.data.manual_transactions?.[0]?.action).toBe(priorAction);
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

  it('waits to archive a Museum submission while another operator holds the BEGIN lock', async () => {
    record.state = 'ARMED';
    const checkingNonce = deferred<void>();
    const nonceRead = deferred<number>();
    const archiveQueued = deferred<void>();
    let walletQueue = Promise.resolve();
    const lock = jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) => {
        const previous = walletQueue;
        const release = deferred<void>();
        walletQueue = release.promise;
        if (lock.mock.calls.length === 2) archiveQueued.resolve();
        await previous;
        try {
          return await fn({ launch_id: null, action_id: null }, {});
        } finally {
          release.resolve();
        }
      });
    jest.spyOn(evidence, 'evidenceForClaim').mockResolvedValue([]);
    const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
    jest
      .spyOn(EthereumLaunchChain.prototype, 'nonce')
      .mockImplementation(async () => {
        checkingNonce.resolve();
        return nonceRead.promise;
      });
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

    const begin = coordinateManual(
      1,
      testConfig.receiver,
      'BEGIN',
      undefined,
      undefined,
      hint,
      {}
    );
    await checkingNonce.promise;
    const submit = expect(
      coordinateManual(
        1,
        testConfig.signer,
        'SUBMIT',
        undefined,
        hash,
        hint,
        {}
      )
    ).rejects.toThrow('ownership changed');
    await archiveQueued.promise;
    try {
      expect(archive).not.toHaveBeenCalled();
    } finally {
      nonceRead.resolve(7);
    }
    await expect(begin).resolves.toEqual(expect.any(String));
    await submit;
    const signerKey = `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`;
    expect(lock.mock.calls[0]?.[0]).toBe(signerKey);
    expect(lock.mock.calls[1]?.[0]).toBe(signerKey);
    expect(archive).toHaveBeenCalled();
    expect(record.data.manual_lease?.wallet).toBe(testConfig.receiver);
  });

  it.each(proofs)(
    'rechecks $action evidence that arrives before the signer lock is acquired',
    async (proof) => {
      jest.spyOn(dropForgeRepository, 'find').mockResolvedValue(null);
      jest
        .spyOn(dropForgeRepository, 'wallet')
        .mockImplementation(async (_id, fn) =>
          fn({ launch_id: null, action_id: null }, {})
        );
      jest
        .spyOn(evidence, 'evidenceForClaim')
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([proof]);
      const getReceipt = jest.spyOn(EthereumLaunchChain.prototype, 'receipt');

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
      ).rejects.toThrow('evidence changed');
      expect(getReceipt).not.toHaveBeenCalled();
    }
  );
});

it('routes a manual artist payment hash to native-transfer validation and keeps its exact category', async () => {
  const hash = '0x' + 'ab'.repeat(32);
  const payment = jest
    .spyOn(EthereumLaunchChain.prototype, 'inspectPaymentSubmission')
    .mockResolvedValue();
  const contract = jest.spyOn(
    EthereumLaunchChain.prototype,
    'inspectTransaction'
  );
  const proof = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
  jest
    .spyOn(dropForgeRepository, 'wallet')
    .mockImplementation(async (_id, fn) =>
      fn({ launch_id: null, action_id: null }, {})
    );
  await coordinateManual(
    1,
    testConfig.signer,
    'SUBMIT',
    undefined,
    hash,
    'PAY_ARTIST',
    {}
  );
  expect(payment).toHaveBeenCalledWith(hash, testConfig.signer);
  expect(contract).not.toHaveBeenCalled();
  expect(proof).toHaveBeenNthCalledWith(1, testConfig, 1, hash, undefined, {});
  expect(proof).toHaveBeenNthCalledWith(
    2,
    testConfig,
    1,
    hash,
    'PAY_ARTIST',
    {},
    undefined
  );
  expect(record.data.manual_transactions).toEqual([
    expect.objectContaining({ hash, action: 'PAY_ARTIST', state: 'PENDING' })
  ]);
});

it('registers manual initialization under its own row and audits a repeated hash only once', async () => {
  const hash = '0x' + 'ab'.repeat(32);
  const wallet = '0x' + '12'.repeat(20);
  record.state = 'ARMED';
  record.data.actions[0].state = 'PENDING';
  jest.spyOn(EthereumLaunchChain.prototype, 'nonce').mockResolvedValue(0);
  jest
    .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
    .mockResolvedValue({
      calldata: encodeLaunchAction(record.data, record.data.actions[0]),
      receipt: null
    });
  jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
  jest
    .spyOn(dropForgeRepository, 'wallet')
    .mockImplementation(async (_id, fn) =>
      fn({ launch_id: null, action_id: null }, {})
    );
  const lease = await coordinateManual(
    1,
    wallet,
    'BEGIN',
    undefined,
    undefined,
    undefined,
    {}
  );
  await coordinateManual(
    1,
    wallet,
    'SUBMIT',
    lease ?? undefined,
    hash,
    undefined,
    {}
  );
  await coordinateManual(1, wallet, 'SUBMIT', undefined, hash, undefined, {});
  expect(record.state).toBe('ARMED');
  expect(mapLaunch(record).actions[0].manual_transaction).toMatchObject({
    hash,
    state: 'SUBMITTED'
  });
  expect(mapLaunch(record).actions[1].manual_transaction).toBeUndefined();
  expect(record.data.events.map(({ audit_only }) => audit_only)).toEqual([
    true,
    true
  ]);
});

it('allows an operator to assign an airdrop category to the same unresolved hash', async () => {
  const hash = '0x' + 'ab'.repeat(32);
  record.state = 'BLOCKED';
  record.data.manual_transactions = [
    {
      hash,
      state: 'PENDING',
      method: 'airdrop',
      action: 'TEAM_AIRDROP',
      verification_error: 'Manual airdrop category is ambiguous'
    }
  ];
  jest
    .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
    .mockResolvedValue({
      calldata: encodeLaunchAction(record.data, record.data.actions[1]),
      receipt: null
    });
  const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
  jest
    .spyOn(dropForgeRepository, 'wallet')
    .mockImplementation(async (_id, fn) =>
      fn({ launch_id: null, action_id: null }, {})
    );
  await coordinateManual(
    1,
    testConfig.signer,
    'SUBMIT',
    undefined,
    hash,
    'PHASE0_AIRDROP',
    {}
  );
  expect(record.data.manual_transactions).toEqual([
    { hash, state: 'PENDING', method: 'airdrop', action: 'PHASE0_AIRDROP' }
  ]);
  expect(archive).toHaveBeenCalledWith(
    testConfig,
    1,
    hash,
    'PHASE0_AIRDROP',
    {},
    'TEAM_AIRDROP'
  );
  expect(record.state).toBe('BLOCKED');
});

it.each([
  {
    scenario: 'was already stale',
    submittedLease: 'stale-lease',
    replaceDuringValidation: false
  },
  {
    scenario: 'changed during validation',
    submittedLease: undefined,
    replaceDuringValidation: true
  }
])(
  'archives evidence without a category when the manual lease $scenario',
  async ({ submittedLease, replaceDuringValidation }) => {
    const hash = '0x' + 'ab'.repeat(32);
    record.data.manual_lease = {
      id: 'current-lease',
      wallet: testConfig.signer,
      action: 'TEAM_AIRDROP',
      previous_state: 'ARMED',
      nonce: 0
    };
    jest
      .spyOn(EthereumLaunchChain.prototype, 'inspectTransaction')
      .mockResolvedValue({
        calldata: encodeLaunchAction(record.data, record.data.actions[1]),
        receipt: null
      });
    const archive = jest.spyOn(evidence, 'storeEvidence').mockResolvedValue();
    const lock = jest
      .spyOn(dropForgeRepository, 'wallet')
      .mockImplementation(async (_id, fn) => {
        if (replaceDuringValidation && record.data.manual_lease)
          record.data.manual_lease.id = 'replacement-lease';
        return fn({ launch_id: null, action_id: null }, {});
      });
    await expect(
      coordinateManual(
        1,
        testConfig.signer,
        'SUBMIT',
        submittedLease,
        hash,
        'PHASE0_AIRDROP',
        {}
      )
    ).rejects.toThrow('ownership changed');
    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledWith(testConfig, 1, hash, undefined, {});
    expect(archive.mock.invocationCallOrder[0]).toBeLessThan(
      lock.mock.invocationCallOrder[0]
    );
    expect(record.data.manual_transactions).toBeUndefined();
    delete record.data.manual_lease;
    await coordinateManual(
      1,
      testConfig.signer,
      'SUBMIT',
      undefined,
      hash,
      'PHASE0_AIRDROP',
      {}
    );
    expect(archive).toHaveBeenLastCalledWith(
      testConfig,
      1,
      hash,
      'PHASE0_AIRDROP',
      {},
      undefined
    );
    expect(record.data.manual_transactions).toMatchObject([
      { hash, state: 'PENDING', action: 'PHASE0_AIRDROP' }
    ]);
  }
);

it('maps confirmation counts and distinguishes due, signed, and completed retries', () => {
  jest.spyOn(Date, 'now').mockReturnValue(2000);
  const setup = record.data.actions[0];
  setup.state = 'PENDING';
  setup.deadline = 1000;
  setup.retry_at = 2;
  setup.attempt_error = 'Temporary issue';
  record.data.manual_transactions = [
    {
      hash: 'manual',
      state: 'PENDING',
      mined: true,
      confirmations: 5,
      method: 'initializeClaim'
    }
  ];
  expect(mapLaunch(record).actions[0]).toMatchObject({
    retry_at: 2,
    manual_transaction: {
      state: 'MINED',
      confirmations: 5,
      required_confirmations: 6
    }
  });
  setup.retry_at = 3;
  expect(mapLaunch(record).actions[0].retry_at).toBe(3);
  setup.state = 'SIGNED';
  expect(mapLaunch(record).actions[0].retry_at).toBe(3);
  setup.state = 'CONFIRMED';
  expect(mapLaunch(record).actions[0]).toMatchObject({
    retry_at: null,
    attempt_error: null
  });
});

it('distinguishes an open wallet hold from pending registration errors and observed review states', () => {
  record.data.manual_lease = {
    id: 'lease',
    wallet: testConfig.creator,
    previous_state: 'RUNNING',
    nonce: 0
  };
  record.data.manual_transactions = [
    { hash: 'unverified', state: 'PENDING' },
    {
      hash: 'category-error',
      state: 'PENDING',
      verification_error: 'Category is ambiguous'
    },
    {
      hash: 'observed-mismatch',
      method: 'initializeClaim',
      state: 'CONFIRMED',
      display_phase: 0
    }
  ];
  expect(mapLaunch(record)).toMatchObject({
    manual_pending: true,
    manual_wallet_hold: true,
    recoverable_manual_transaction_hashes: ['category-error']
  });
  delete record.data.manual_lease;
  expect(mapLaunch(record).manual_wallet_hold).toBe(false);
});

it('reports automatic confirmation progress only for the current signed transaction', () => {
  const action = record.data.actions[0];
  action.state = 'SIGNED';
  action.confirmations = 5;
  expect(mapLaunch(record).actions[0]).toMatchObject({
    confirmations: 5,
    required_confirmations: 6
  });
  action.state = 'PENDING';
  expect(mapLaunch(record).actions[0].confirmations).toBeUndefined();
  expect(mapLaunch(record).actions[0].required_confirmations).toBeUndefined();
});

it('does not offer a wallet retry for Research while supply still needs verification', () => {
  const research = record.data.actions.find(
    (action) => action.id === 'research-airdrop'
  )!;
  record.state = 'RUNNING';
  research.state = 'PENDING';
  research.due = 1000;
  research.deadline = 4000;
  record.data.wallet_blocks = {
    'post-mint': { reason: 'ADMIN_REQUIRED', attempts: 2, retry_at: null }
  };
  expect(canRetryWalletBlock(record, research, testConfig, 1100)).toBe(true);
  research.research_recheck = { block: 100, failures: 1, retry_at: 1160 };
  expect(canRetryWalletBlock(record, research, testConfig, 1100)).toBe(false);
});
