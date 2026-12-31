import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { storeEvidence } from '@/drop-forge/drop-forge.evidence';
import { JsonRpcProvider, Transaction, ZeroAddress } from 'ethers';
import { DropForgeWorker } from '@/drop-forge/drop-forge.worker';
import {
  DropForgeRepository,
  launchId,
  setLaunchState
} from '@/drop-forge/drop-forge.repository';
import {
  claimAbi,
  encodeLaunchAction,
  EthereumLaunchChain,
  LaunchChain
} from '@/drop-forge/drop-forge.chain';
import {
  LaunchData,
  LaunchWalletBlockError,
  SupplyEvidenceError,
  isPendingLaunchReport,
  LaunchRpcUnavailableError
} from '@/drop-forge/drop-forge.types';
import { RESEARCH_AIRDROP_ADDRESS } from '@/drop-forge/drop-forge.research';
import { mapLaunch } from '@/drop-forge/drop-forge.service';
import {
  museumReceiptCases,
  testConfig,
  testMuseumSource,
  testLaunchData,
  testPlan,
  testSource,
  testWallet
} from '@/drop-forge/drop-forge.test-fixtures';
import { clearDropForgeTestTables } from '@/drop-forge/drop-forge.db-test-fixtures';
import { DROP_FORGE_LAUNCHES_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { buildLaunchPlan } from '@/drop-forge/drop-forge.plan';
import { updateForgeSettings } from '@/drop-forge/drop-forge.settings';
import { formatLaunchReport } from '@/drop-forge/drop-forge.reports';
import * as supply from '@/drop-forge/drop-forge.supply';

describe('Drop Forge durable worker', () => {
  beforeEach(clearDropForgeTestTables);
  const id = launchId(testConfig.chainId, testConfig.creator, 1);
  let repository: DropForgeRepository;
  let chain: jest.Mocked<LaunchChain>;
  let signer: { sign: jest.Mock<Promise<string>, [string]> };
  let worker: DropForgeWorker;
  beforeEach(async () => {
    repository = new DropForgeRepository();
    jest.spyOn(repository, 'source').mockResolvedValue(testSource);
    chain = {
      now: jest.fn().mockResolvedValue(1100),
      nonce: jest.fn().mockResolvedValue(0),
      prepare: jest.fn().mockResolvedValue(
        Transaction.from({
          type: 2,
          chainId: testConfig.chainId,
          nonce: 0,
          to: testConfig.proxy,
          data: '0x1234',
          gasLimit: 50000,
          maxFeePerGas: 100,
          maxPriorityFeePerGas: 1
        }).unsignedSerialized
      ),
      receipt: jest.fn().mockResolvedValue(null),
      broadcast: jest
        .fn()
        .mockRejectedValue(new Error('timeout after acceptance')),
      verify: jest.fn().mockResolvedValue(undefined)
    };
    signer = {
      sign: jest.fn((unsigned) =>
        testWallet.signTransaction(Transaction.from(unsigned))
      )
    };
    worker = new DropForgeWorker(testConfig, repository, chain, signer);
    await repository.putDraft(id, 0, testLaunchData(), {});
    await repository.change(
      id,
      async (record) => {
        record.state = 'ARMED';
      },
      {}
    );
  });
  afterEach(() => jest.restoreAllMocks());
  const read = () => repository.find(id, {});
  const acknowledgeReports = () =>
    repository.change(
      id,
      async (record) => {
        for (const event of record.data.events)
          event.drop_id = 'reported-' + event.id;
      },
      {}
    );
  const start = async () => {
    await worker.tick();
    await acknowledgeReports();
    await worker.tick();
  };
  it('releases an unsubmitted signed airdrop when a manual hash is registered before broadcast', async () => {
    const walletId = `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`;
    const raw = await signer.sign(
      await chain.prepare(testLaunchData(), testLaunchData().actions[1])
    );
    await repository.wallet(
      walletId,
      async (pending, ctx) => {
        await repository.change(
          id,
          async (record) => {
            const action = record.data.actions[1];
            action.state = 'SIGNED';
            action.hash = Transaction.from(raw).hash!;
            action.signed_tx = raw;
            action.broadcast_possible = false;
            record.data.manual_transactions = [
              {
                hash: 'manual-hash',
                action: 'PHASE0_AIRDROP',
                state: 'PENDING'
              }
            ];
            pending.action_id = action.id;
            pending.launch_id = id;
          },
          ctx
        );
      },
      {}
    );
    await worker.tick();
    const saved = (await read())!;
    expect(chain.broadcast).not.toHaveBeenCalled();
    expect(saved.data.actions[1].state).toBe('PENDING');
    expect(saved.data.actions[1].hash).toBeUndefined();
    expect(saved.data.manual_transactions?.[0].state).toBe('PENDING');
  });
  const museumClaim = 595;
  const museumId = launchId(
    testConfig.chainId,
    testConfig.creator,
    museumClaim
  );
  const readMuseum = () => repository.find(museumId, {});
  const museumHash = '0x' + '99'.repeat(32);
  async function seedMuseumPlan() {
    const data = buildLaunchPlan(
      testConfig,
      museumClaim,
      testPlan,
      testMuseumSource,
      0
    );
    data.actions[0].state = 'CONFIRMED';
    jest.mocked(repository.source).mockResolvedValue(testMuseumSource);
    await repository.putDraft(museumId, 0, data, {});
    await repository.change(
      museumId,
      (record) => {
        record.state = 'ARMED';
      },
      {}
    );
    return data;
  }

  async function seedSignedMuseum(
    broadcastPossible: boolean,
    priorAction?: string,
    staleRecipient?: string
  ) {
    const walletId = `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`;
    const data = await seedMuseumPlan();
    const action = data.actions[1];
    if (staleRecipient)
      action.recipients = [{ address: staleRecipient, amount: 1 }];
    const unsigned = Transaction.from(await chain.prepare(data, action));
    unsigned.data = encodeLaunchAction(data, action);
    const raw = await signer.sign(unsigned.unsignedSerialized);
    await repository.wallet(
      walletId,
      async (pending, ctx) => {
        await repository.change(
          museumId,
          (record) => {
            record.data = data;
            action.state = 'SIGNED';
            action.hash = Transaction.from(raw).hash!;
            action.signed_tx = raw;
            action.broadcast_possible = broadcastPossible;
            pending.action_id = action.id;
            pending.launch_id = museumId;
          },
          ctx
        );
        await storeEvidence(
          testConfig,
          museumClaim,
          museumHash,
          priorAction,
          ctx,
          undefined,
          true
        );
      },
      {}
    );

    return { walletId, raw };
  }

  it('stops a stale Museum plan before signing for a different wallet', async () => {
    await seedMuseumPlan();
    await repository.change(
      museumId,
      (record) => {
        record.data.actions[1].recipients = [
          { address: testConfig.receiver, amount: 1 }
        ];
      },
      {}
    );
    await worker.tick(museumId);
    expect(chain.prepare).not.toHaveBeenCalled();
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
    expect((await readMuseum())!.data.actions[1].attempt_error).toContain(
      'Network Museum Safe'
    );
  });

  it('holds a previously signed Museum delivery to a different address without broadcasting', async () => {
    const { walletId, raw } = await seedSignedMuseum(
      true,
      undefined,
      testConfig.receiver
    );
    await worker.tick(museumId);
    expect(chain.broadcast).not.toHaveBeenCalled();
    const action = (await readMuseum())!.data.actions[1];
    expect(action.attempt_error).toContain('Network Museum Safe');
    expect(action.signed_tx).toBe(raw);
    await repository.wallet(
      walletId,
      async (pending) => {
        expect(pending.launch_id).toBe(museumId);
        expect(pending.action_id).toBe(action.id);
      },
      {}
    );
  });

  describe.each(museumReceiptCases)(
    'Museum transfer flagged under Team with a $description',
    ({ receipt, error }) => {
      beforeEach(() => {
        chain.receipt.mockImplementation(async (hash) =>
          hash === museumHash ? receipt : null
        );
      });

      it('checks the earlier transfer before preparing an automatic send', async () => {
        await seedMuseumPlan();
        await storeEvidence(
          testConfig,
          museumClaim,
          museumHash,
          'TEAM_AIRDROP',
          {},
          undefined,
          true
        );

        await worker.tick(museumId);

        expect(chain.receipt).toHaveBeenCalledWith(museumHash);
        if (error) {
          expect(chain.prepare).not.toHaveBeenCalled();
          expect(signer.sign).not.toHaveBeenCalled();
          expect(chain.broadcast).not.toHaveBeenCalled();
          expect((await readMuseum())!.data.actions[1].attempt_error).toContain(
            error
          );
        } else {
          expect(chain.prepare).toHaveBeenCalledTimes(1);
          expect(chain.prepare.mock.calls[0][1].label).toBe(
            DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
          );
        }
      });

      it('rechecks the earlier transfer after signing and before broadcast', async () => {
        const { raw } = await seedSignedMuseum(false, 'TEAM_AIRDROP');
        await worker.tick(museumId);
        expect(chain.receipt).toHaveBeenCalledWith(museumHash);
        if (error) {
          expect(chain.broadcast).not.toHaveBeenCalled();
          expect((await readMuseum())!.data.actions[1].attempt_error).toContain(
            error
          );
        } else {
          expect(chain.broadcast).toHaveBeenCalledTimes(1);
          expect(chain.broadcast).toHaveBeenCalledWith(raw);
        }
      });
    }
  );

  it.each([false, true])(
    'holds a Museum signature only if broadcast was possible: %s',
    async (broadcastPossible) => {
      const { walletId, raw } = await seedSignedMuseum(broadcastPossible);
      await worker.tick(museumId);

      expect(chain.broadcast).not.toHaveBeenCalled();
      const saved = (await readMuseum())!;
      expect(saved.data.actions[1].state).toBe(
        broadcastPossible ? 'SIGNED' : 'PENDING'
      );
      expect(saved.data.actions[1].signed_tx).toBe(
        broadcastPossible ? raw : undefined
      );
      expect(saved.data.actions[1].attempt_error).toContain(
        'outcome is still uncertain'
      );
      await repository.wallet(
        walletId,
        async (pending) => {
          expect(pending.launch_id).toBe(broadcastPossible ? museumId : null);
        },
        {}
      );
    }
  );

  it.each([
    { capacity: 0, phase2: [], publicDrop: [], unfilled: [8, 3] },
    { capacity: 4, phase2: [3, 1], publicDrop: [], unfilled: [4, 3] },
    { capacity: 10, phase2: [3, 3, 2], publicDrop: [2], unfilled: [0, 1] }
  ])(
    'reserves distinct ranked Phase 2 and Public transactions with $capacity cards left',
    async ({ capacity, phase2, publicDrop, unfilled }) => {
      const wallets = ['99', '77', '55'].map((hex) => '0x' + hex.repeat(20));
      const [first, second, third] = wallets;
      const phase = 'Phase 2';
      const source = {
        ...testSource,
        rows: [testSource.rows[0], { ...testSource.rows[0], phase }],
        subscriptions: [
          { phase: 'Phase 0', wallet: third, amount: 1 },
          { phase, wallet: first, amount: 2 },
          { phase, wallet: second, amount: 3 },
          { phase, wallet: first, amount: 1 },
          { phase, wallet: third, amount: 2 },
          { phase: 'Public', wallet: first, amount: 3 }
        ]
      };
      const data = buildLaunchPlan(
        testConfig,
        1,
        {
          ...testPlan,
          phases: [
            testPlan.phases[0],
            { ...testPlan.phases[0], name: phase, start: 6000, end: 7000 },
            { ...testPlan.phases[1], start: 7000, end: 9000 }
          ]
        },
        source,
        0
      );
      for (const action of data.actions.filter((action) => action.phase === 0))
        action.state = 'CONFIRMED';
      jest.mocked(repository.source).mockResolvedValue(source);
      await repository.change(
        id,
        (record) => {
          record.data = data;
        },
        {}
      );

      let remaining = capacity;
      let nonce = 0;
      chain.remainingEditions = jest.fn(async () => remaining);
      chain.now.mockResolvedValue(5100);
      const writes: Array<{
        action: string;
        amounts: number[];
        wallets: string[];
      }> = [];
      const mined = new Set<string>();
      chain.prepare.mockImplementation(async (launch, action) => {
        const calldata = encodeLaunchAction(launch, action);
        const decoded = claimAbi.parseTransaction({ data: calldata })!;
        writes.push({
          action: action.label ?? action.id,
          amounts:
            decoded.name === 'airdrop'
              ? Array.from(decoded.args[3], Number)
              : [],
          wallets:
            decoded.name === 'airdrop'
              ? Array.from(decoded.args[2], String)
              : []
        });
        return Transaction.from({
          type: 2,
          chainId: testConfig.chainId,
          nonce,
          to: testConfig.proxy,
          data: calldata,
          gasLimit: 50000,
          maxFeePerGas: 100,
          maxPriorityFeePerGas: 1
        }).unsignedSerialized;
      });
      chain.broadcast.mockImplementation(async (raw) => {
        const tx = Transaction.from(raw);
        if (mined.has(tx.hash!)) throw new Error('Already broadcast');
        const decoded = claimAbi.parseTransaction({ data: tx.data })!;
        if (decoded.name === 'airdrop')
          remaining -= Array.from(decoded.args[3], Number).reduce(
            (sum, amount) => sum + amount,
            0
          );
        mined.add(tx.hash!);
        nonce++;
        chain.nonce.mockResolvedValue(nonce);
      });
      chain.receipt.mockImplementation(async (hash) =>
        mined.has(hash)
          ? {
              status: 1,
              blockNumber: 100,
              blockHash: 'canonical',
              confirmations: testConfig.confirmations
            }
          : null
      );
      for (let iteration = 0; iteration < 6; iteration++) {
        await start();
        await acknowledgeReports();
      }
      chain.now.mockResolvedValue(7001);
      await worker.tick(id);
      const record = (await read())!;
      const batches = record.data.actions.filter(
        (action) => action.phase === 1 && action.ranked_subscription
      );
      expect(batches.map((action) => action.unfilled_tokens ?? 0)).toEqual(
        unfilled
      );
      expect(batches.map((action) => action.state)).toEqual([
        phase2.length ? 'CONFIRMED' : 'SKIPPED',
        publicDrop.length ? 'CONFIRMED' : 'SKIPPED'
      ]);
      expect(writes).toEqual([
        ...(capacity ? [{ action: 'phase-1', amounts: [], wallets: [] }] : []),
        ...(phase2.length
          ? [
              {
                action: 'Phase 2 Subscription Airdrops',
                amounts: phase2,
                wallets: wallets.slice(0, phase2.length)
              }
            ]
          : []),
        ...(publicDrop.length
          ? [
              {
                action: 'Public Subscription Airdrops',
                amounts: publicDrop,
                wallets: [first]
              }
            ]
          : [])
      ]);
      const skips = record.data.events.filter((event) =>
        event.content.includes('Sold out.')
      );
      expect(skips).toHaveLength(capacity === 0 ? 4 : capacity === 4 ? 2 : 1);
      expect(
        record.data.actions.find((action) => action.id === 'phase-2')?.state
      ).toBe('SKIPPED');
      if (capacity === 4) {
        const confirmed = record.data.events.find((event) =>
          event.content.startsWith('Confirmed ' + batches[0].id)
        )!;
        expect(formatLaunchReport(record.data, confirmed)).toContain(
          '4 of 8 requested cards delivered'
        );
      }
    }
  );
  it('audits disabled due actions once without signing or completing them, then resumes within the window', async () => {
    await updateForgeSettings(testConfig, testConfig.signer, {
      revision: 0,
      automation_enabled: false,
      pay_artist_enabled: false
    });
    await worker.tick(id);
    const first = await read();
    expect(first!.data.actions[0].state).toBe('PENDING');
    expect(first!.data.events.filter(isPendingLaunchReport)).toEqual([]);
    expect(
      first!.data.events.filter((event) =>
        event.content.includes('launch automation disabled')
      )
    ).toHaveLength(2);
    expect(signer.sign).not.toHaveBeenCalled();
    await acknowledgeReports();
    await worker.tick(id);
    expect(
      (await read())!.data.events.filter((event) =>
        event.content.includes('launch automation disabled')
      )
    ).toHaveLength(2);
    await updateForgeSettings(testConfig, testConfig.signer, {
      revision: 1,
      automation_enabled: true,
      pay_artist_enabled: false
    });
    await start();
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('retains the signed Research transaction and settlement delay across a MySQL reload and missing receipt', async () => {
    const walletId = `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`;
    const data = testLaunchData();
    const research = data.actions.find(
      (action) => action.id === 'research-airdrop'
    )!;
    const raw = await signer.sign(await chain.prepare(data, research));
    const hash = Transaction.from(raw).hash!;
    await repository.wallet(
      walletId,
      async (pending, ctx) => {
        await repository.change(
          id,
          async (record) => {
            const action = record.data.actions.find(
              (item) => item.id === research.id
            )!;
            action.state = 'SIGNED';
            action.hash = hash;
            action.signed_tx = raw;
            action.broadcast_possible = true;
            pending.launch_id = id;
            pending.action_id = action.id;
          },
          ctx
        );
      },
      {}
    );
    chain.now.mockResolvedValue(20000);
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'canonical',
      confirmations: 12
    });
    chain.verifySettlement = jest
      .fn()
      .mockRejectedValueOnce(
        new SupplyEvidenceError(
          { status: 'WAITING', checked_at: 1 },
          'Indexing',
          'INDEXING',
          100
        )
      );
    await worker.tick(id);
    const saved = (await read())!;
    expect(saved.data.indexing_delay).toMatchObject({
      since: expect.any(Number),
      minimum_block: 100
    });
    expect(
      saved.data.actions.find((item) => item.id === research.id)
    ).toMatchObject({
      hash,
      state: 'SIGNED',
      settlement_retry_at: 20060,
      supply_evidence: { wait_for: 'INDEXING' }
    });
    expect(
      mapLaunch(saved).actions.find((item) => item.id === research.id)
        ?.waiting_for_finalized_supply
    ).toBe(true);
    const restarted = new DropForgeWorker(
      testConfig,
      new DropForgeRepository(),
      chain,
      signer
    );
    await restarted.tick(id);
    expect(chain.verifySettlement).toHaveBeenCalledTimes(1);
    chain.receipt.mockResolvedValue(null);
    await restarted.tick(id);
    const blocked = (await read())!;
    expect(blocked.state).toBe('BLOCKED');
    expect(blocked.error).toContain('receipt disappeared');
    expect(
      mapLaunch(blocked).actions.find((item) => item.id === research.id)
        ?.waiting_for_finalized_supply
    ).toBeUndefined();
    expect(
      blocked.data.actions.find((item) => item.id === research.id)
    ).toMatchObject({ hash, state: 'SIGNED', settlement_retry_at: 20060 });
    await repository.wallet(
      walletId,
      async (pending) => {
        expect(pending).toMatchObject({
          launch_id: id,
          action_id: research.id
        });
      },
      {}
    );
    expect(signer.sign).toHaveBeenCalledTimes(1);
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('replays #587 with automation off, one manual confirmation per transfer and no stale block', async () => {
    await updateForgeSettings(testConfig, testConfig.signer, {
      revision: 0,
      automation_enabled: false,
      pay_artist_enabled: false
    });
    const time = jest.spyOn(Date, 'now').mockReturnValue(200000000);
    chain.now.mockImplementation(async () => Date.now() / 1000);
    const researchHash = '0x' + 'ab'.repeat(32);
    const paymentHash = '0x' + 'cd'.repeat(32);
    const receipt = {
      status: 1,
      confirmations: 12,
      blockHash: 'research',
      blockNumber: 26649047
    };
    const paid = { ...receipt, blockHash: 'payment', blockNumber: 26649050 };
    chain.receipt.mockImplementation(async (hash) =>
      hash === paymentHash ? paid : receipt
    );
    chain.inspectTransaction = jest.fn().mockResolvedValue({
      calldata: claimAbi.encodeFunctionData('airdrop', [
        testConfig.creator,
        587,
        [RESEARCH_AIRDROP_ADDRESS],
        [121]
      ]),
      receipt
    });
    const verifier = new EthereumLaunchChain(testConfig, {} as JsonRpcProvider);
    jest.spyOn(supply, 'verifyIndexedSupply').mockResolvedValueOnce({
      status: 'VERIFIED',
      checked_at: Date.now(),
      block_number: 26648995
    });
    chain.inspectPayment = jest
      .fn()
      .mockRejectedValueOnce(
        new SupplyEvidenceError(
          { status: 'WAITING', checked_at: Date.now() },
          'Indexing',
          'INDEXING'
        )
      )
      .mockImplementation(async (data: LaunchData) => {
        await verifier.verifiedSupply(data);
        return paid;
      });
    chain.completed = jest
      .fn()
      .mockRejectedValueOnce(
        new SupplyEvidenceError(
          { status: 'WAITING', checked_at: Date.now() },
          'Finality',
          'FINALITY'
        )
      )
      .mockResolvedValue({ total: 310 });
    await repository.change(
      id,
      async (record) => {
        record.state = 'PAUSED';
        record.data.claim_id = 587;
        record.data.edition_size = 310;
        record.data.manual_lease = {
          id: 'hold',
          action: 'RESEARCH_AIRDROP',
          previous_state: 'ARMED',
          nonce: 1,
          wallet: testWallet.address
        };
        for (const action of record.data.actions) {
          if (action.kind === 'PAY_ARTIST')
            action.payment = {
              recipient: testWallet.address,
              amount_wei: '3590950000000000000',
              paid_count: 55,
              subscriptions_count: 0
            };
          else if (action.id !== 'research-airdrop') action.state = 'CONFIRMED';
        }
      },
      {}
    );
    await worker.tick(id);
    const held = (await read())!;
    expect(held.data.events.filter(isPendingLaunchReport)).toEqual([]);
    expect(held.data.events.filter((event) => event.audit_only)).toHaveLength(
      2
    );
    await repository.change(
      id,
      async (record) => {
        delete record.data.manual_lease;
        record.state = 'ARMED';
        record.data.manual_transactions = [
          { hash: researchHash, action: 'RESEARCH_AIRDROP', state: 'PENDING' },
          { hash: paymentHash, action: 'PAY_ARTIST', state: 'PENDING' }
        ];
      },
      {}
    );
    await worker.tick(id);
    await worker.tick(id);
    const pending = (await read())!;
    expect(chain.inspectPayment).toHaveBeenCalledTimes(1);
    expect(pending.state).toBe('ARMED');
    expect(pending.data.indexing_delay).toEqual({ since: 200000 });
    const payment = mapLaunch(pending).actions.at(-1)!;
    expect(payment.waiting_for_finalized_supply).toBe(true);
    expect(payment.supply_evidence).not.toHaveProperty('wait_for');
    time.mockReturnValue(200060000);
    await worker.tick(id);
    const waiting = (await read())!;
    expect(waiting.error).toBeNull();
    expect(waiting.data.indexing_delay).toBeUndefined();
    expect(
      mapLaunch(waiting).actions.at(-2)?.waiting_for_finalized_supply
    ).toBe(true);
    expect(waiting.data.actions.at(-1)?.state).toBe('CONFIRMED');
    time.mockReturnValue(200120000);
    await worker.tick(id);
    await worker.tick(id);
    const done = (await read())!;
    expect(done.state).toBe('COMPLETED');
    const reports = done.data.events
      .filter(isPendingLaunchReport)
      .map((event) => formatLaunchReport(done.data, event));
    expect(reports).toHaveLength(3);
    expect(reports[0]).toContain('Research airdrop confirmed manually');
    expect(reports[0]).toContain('121 cards · 1 wallet');
    expect(reports[0]).toContain('/tx/' + researchHash);
    expect(reports[1]).toContain(
      'Artist payment confirmed manually · 3.59095 ETH'
    );
    expect(reports[1]).toContain('/tx/' + paymentHash);
    expect(reports[2]).toContain(
      'Launch complete. Final supply verified after the manual Research airdrop.'
    );
    expect(done.data.events.some((event) => event.error)).toBe(false);
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
  });

  it('does not persist or broadcast a signature when settings are disabled during KMS signing', async () => {
    const sign = signer.sign.getMockImplementation()!;
    signer.sign.mockImplementationOnce(async (unsigned) => {
      const raw = await sign(unsigned);
      await updateForgeSettings(testConfig, testConfig.signer, {
        revision: 0,
        automation_enabled: false,
        pay_artist_enabled: false
      });
      return raw;
    });
    await start();
    expect((await read())!.data.actions[0].state).toBe('PENDING');
    expect((await read())!.data.actions[0].signed_tx).toBeUndefined();
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('keeps reconciling an already signed transaction after automation is disabled', async () => {
    await start();
    await updateForgeSettings(testConfig, testConfig.signer, {
      revision: 0,
      automation_enabled: false,
      pay_artist_enabled: false
    });
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'canonical',
      confirmations: 12
    });
    await worker.tick(id);
    expect((await read())!.data.actions[0].state).toBe('CONFIRMED');
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('retains one nonzero artist payment intent across a worker restart and confirms it without paying twice', async () => {
    let due = 0;
    await repository.change(
      id,
      (record) => {
        for (const action of record.data.actions) action.state = 'CONFIRMED';
        const payment = record.data.actions.find(
          (action) => action.kind === 'PAY_ARTIST'
        )!;
        payment.state = 'PENDING';
        payment.payment = {
          recipient: '0x' + '77'.repeat(20),
          amount_wei: '1000000000000000',
          paid_count: 1,
          subscriptions_count: 0
        };
        due = payment.due;
      },
      {}
    );
    chain.now.mockResolvedValue(due + 60);
    chain.prepare.mockResolvedValue(
      Transaction.from({
        type: 2,
        chainId: testConfig.chainId,
        nonce: 0,
        to: '0x' + '77'.repeat(20),
        value: BigInt(1000000000000000),
        data: '0x',
        gasLimit: 21000,
        maxFeePerGas: 100,
        maxPriorityFeePerGas: 1
      }).unsignedSerialized
    );
    await start();
    const signed = (await read())!.data.actions.find(
      (action) => action.kind === 'PAY_ARTIST'
    )!;
    expect(signed.state).toBe('SIGNED');
    expect(Transaction.from(signed.signed_tx!).value).toBe(
      BigInt(1000000000000000)
    );
    const restarted = new DropForgeWorker(
      testConfig,
      repository,
      chain,
      signer
    );
    await restarted.tick(id);
    expect(signer.sign).toHaveBeenCalledTimes(1);
    await updateForgeSettings(testConfig, testConfig.signer, {
      revision: 0,
      max_artist_payment_eth: '0.0005'
    });
    chain.broadcast.mockClear();
    chain.now.mockResolvedValue(due + 150);
    await restarted.tick(id);
    expect(chain.broadcast).not.toHaveBeenCalled();
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'canonical',
      confirmations: 12
    });
    await restarted.tick(id);
    expect(
      (await read())!.data.actions.find(
        (action) => action.kind === 'PAY_ARTIST'
      )!.state
    ).toBe('CONFIRMED');
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('credits an exact confirmed manual artist payment without reserving or signing another transfer', async () => {
    await repository.change(
      id,
      (record) => {
        for (const action of record.data.actions)
          action.state = action.kind === 'PAY_ARTIST' ? 'PENDING' : 'CONFIRMED';
        record.data.manual_transactions = [
          {
            hash: '0x' + 'ab'.repeat(32),
            state: 'PENDING',
            action: 'PAY_ARTIST'
          }
        ];
      },
      {}
    );
    chain.inspectPayment = jest.fn().mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'canonical',
      confirmations: 12
    });
    await worker.tick(id);
    const action = (await read())!.data.actions.find(
      (it) => it.kind === 'PAY_ARTIST'
    )!;
    expect(action.state).toBe('CONFIRMED');
    expect(action.observed).toBe(true);
    expect(action.hash).toBe('0x' + 'ab'.repeat(32));
    expect(signer.sign).not.toHaveBeenCalled();
  });
  it('reconciles a confirmed batch atomically after a crash before signing the next batch', async () => {
    const source = {
      ...testSource,
      edition: 200,
      rows: Array.from({ length: 101 }, (_, index) => ({
        ...testSource.rows[0],
        wallet: '0x' + (index + 1).toString(16).padStart(40, '0')
      }))
    };
    const data = buildLaunchPlan(testConfig, 1, testPlan, source, 0);
    data.actions[0].state = 'CONFIRMED';
    jest.mocked(repository.source).mockResolvedValue(source);
    await repository.change(
      id,
      (record) => {
        record.data = data;
      },
      {}
    );
    const phase = data.phases[0];
    let total = 0;
    let nonce = 0;
    const provider = {
      call: jest.fn(({ data: calldata }: { data: string }) =>
        Promise.resolve(
          calldata.startsWith(claimAbi.getFunction('getClaim')!.selector)
            ? claimAbi.encodeFunctionResult('getClaim', [
                [
                  total,
                  data.edition_size,
                  0,
                  phase.start,
                  phase.end,
                  2,
                  phase.root,
                  data.metadata,
                  data.claim_id,
                  phase.price_wei,
                  data.receiver,
                  ZeroAddress,
                  ZeroAddress
                ]
              ])
            : '0x' + '0'.repeat(63) + '1'
        )
      ),
      getBalance: jest.fn().mockResolvedValue(testConfig.maxCost)
    };
    const boundary = new EthereumLaunchChain(
      testConfig,
      provider as unknown as JsonRpcProvider
    );
    jest.spyOn(boundary, 'now').mockResolvedValue(1100);
    chain.verify.mockImplementation((current, action) =>
      boundary.verify(current, action)
    );
    const unsigned = Transaction.from(
      await chain.prepare(data, data.actions[1])
    );
    chain.prepare.mockClear().mockImplementation(
      async (current, action) =>
        Transaction.from({
          ...unsigned.toJSON(),
          nonce,
          data: encodeLaunchAction(current, action)
        }).unsignedSerialized
    );
    await start();
    expect(provider.getBalance).toHaveBeenCalledWith(data.signer);
    const first = (await read())!.data.actions[1];
    expect((await read())!.error).toBeNull();
    expect(first.attempt_error).toBeUndefined();
    expect(first).toMatchObject({ state: 'SIGNED' });
    total = 100;
    chain.receipt.mockImplementation(async (hash) =>
      hash === first.hash
        ? {
            status: 1,
            blockNumber: 100,
            blockHash: 'block',
            confirmations: testConfig.confirmations
          }
        : null
    );
    jest
      .spyOn(repository, 'save')
      .mockRejectedValueOnce(new Error('crash after receipt reconciliation'));
    await expect(worker.tick()).rejects.toThrow('crash after receipt');
    expect((await read())!.data.actions[1].state).toBe('SIGNED');
    expect((await read())!.data.actions[2].state).toBe('PENDING');
    expect(chain.prepare).toHaveBeenCalledTimes(1);
    expect(signer.sign).toHaveBeenCalledTimes(1);
    await worker.tick();
    expect((await read())!.data.actions[1].state).toBe('CONFIRMED');
    expect(chain.prepare).toHaveBeenCalledTimes(1);
    nonce = 1;
    chain.nonce.mockResolvedValue(nonce);
    await acknowledgeReports();
    await start();
    expect((await read())!.data.actions[2].state).toBe('SIGNED');
    expect(chain.prepare).toHaveBeenCalledTimes(2);
    expect(signer.sign).toHaveBeenCalledTimes(2);
    expect(Transaction.from(signer.sign.mock.calls[1][0]).nonce).toBe(1);
  });
  it('targets one queued claim and respects another claim owning the shared signer', async () => {
    const second = testLaunchData();
    second.claim_id = 2;
    const other = launchId(testConfig.chainId, testConfig.creator, 2);
    await repository.putDraft(other, 0, second, {});
    await repository.change(
      other,
      (record) => {
        record.state = 'ARMED';
      },
      {}
    );
    jest
      .spyOn(repository, 'active')
      .mockRejectedValue(
        new Error('Global scan is not allowed for targeted delivery')
      );
    await worker.tick(other);
    expect((await repository.find(other, {}))!.data.actions[0].state).toBe(
      'RESERVED'
    );
    await worker.tick(id);
    expect((await read())!.data.actions[0].state).toBe('PENDING');
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('keeps fully missed launches out of the candidate limit while retaining manual reconciliation', async () => {
    const missed = Array.from({ length: 25 }, (_, index) => {
      const data = testLaunchData();
      data.claim_id = 100 + index;
      data.actions.forEach((action) => {
        action.window_reported = true;
      });
      return {
        id: launchId(testConfig.chainId, testConfig.creator, data.claim_id),
        revision: 1,
        state: 'RUNNING',
        error: null,
        data: JSON.stringify(data),
        updated_at: 0,
        report_pending: false
      };
    });
    await sqlExecutor.bulkInsert(
      DROP_FORGE_LAUNCHES_TABLE,
      missed,
      Object.keys(missed[0])
    );
    expect(
      (await repository.active(1100, {})).map((record) => record.id)
    ).toEqual([id]);
    await repository.change(
      missed[0].id,
      async (record) => {
        record.data.manual_transactions = [
          { hash: 'manual-proof', state: 'PENDING' }
        ];
      },
      {}
    );
    expect(
      (await repository.active(1100, {})).map((record) => record.id)
    ).toContain(missed[0].id);
  });
  it('blocks legacy flattened plans without signing or broadcasting', async () => {
    await repository.change(
      id,
      async (record) => {
        delete record.data.plan_version;
      },
      {}
    );
    await worker.tick();
    expect((await read())!.state).toBe('BLOCKED');
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('reconciles a legacy signed receipt but never rebroadcasts that intent', async () => {
    await start();
    await repository.change(
      id,
      async (record) => {
        delete record.data.plan_version;
      },
      {}
    );
    chain.broadcast.mockClear();
    await worker.tick();
    expect((await read())!.state).toBe('BLOCKED');
    expect(chain.broadcast).not.toHaveBeenCalled();
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    expect((await read())!.data.actions[0].state).toBe('CONFIRMED');
    expect((await read())!.state).toBe('BLOCKED');
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('leaves the next phase pending until the preceding mint window closes', async () => {
    await repository.change(
      id,
      async (record) => {
        for (const action of record.data.actions.slice(0, 2)) {
          action.state = 'CONFIRMED';
          action.hash = 'confirmed';
          action.block_hash = 'block';
        }
      },
      {}
    );
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    chain.now.mockResolvedValue(5000);
    await worker.tick();
    expect(chain.prepare).not.toHaveBeenCalled();
    chain.now.mockResolvedValue(5001);
    await worker.tick();
    expect(chain.prepare.mock.calls[0][1].kind).toBe('UPDATE');
    expect(chain.prepare.mock.calls[0][1].phase).toBe(1);
  });
  it('records late initialization without repeating it or closing future groups', async () => {
    await start();
    chain.now.mockResolvedValue(4000);
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    const saved = (await read())!;
    expect(saved.data.actions[0].state).toBe('CONFIRMED');
    expect(saved.state).toBe('RUNNING');
    expect(
      saved.data.events.some((event) =>
        event.content.includes('after its deadline')
      )
    ).toBe(true);
    await acknowledgeReports();
    await worker.tick();
    expect(chain.prepare).toHaveBeenCalledTimes(1);
  });
  it('does not commit signed intent when KMS returns after the submission cutoff', async () => {
    signer.sign.mockImplementation(async (unsigned) => {
      chain.now.mockResolvedValue(3880);
      return testWallet.signTransaction(Transaction.from(unsigned));
    });
    await start();
    const saved = (await read())!;
    expect(saved.state).toBe('RUNNING');
    expect(saved.data.actions[0].state).toBe('PENDING');
    expect(saved.data.actions[0].signed_tx).toBeUndefined();
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('persists before broadcast and retries the identical hash after an ambiguous timeout', async () => {
    await start();
    const saved = (await read())!;
    expect(saved.data.actions[0].state).toBe('SIGNED');
    expect(saved.data.actions[0].signed_tx).toBe(
      chain.broadcast.mock.calls[0][0]
    );
    chain.now.mockResolvedValue(1160);
    await new DropForgeWorker(testConfig, repository, chain, signer).tick();
    expect(chain.broadcast.mock.calls[1][0]).toBe(
      chain.broadcast.mock.calls[0][0]
    );
    expect(signer.sign).toHaveBeenCalledTimes(1);
    expect(chain.prepare).toHaveBeenCalledTimes(1);
  });
  it('serializes overlapping invocations to one nonce and one persisted broadcast transaction', async () => {
    await Promise.all([worker.tick(), worker.tick()]);
    await acknowledgeReports();
    await Promise.all([worker.tick(), worker.tick()]);
    expect(chain.prepare).toHaveBeenCalledTimes(1);
    expect(
      new Set(chain.broadcast.mock.calls.map((call) => call[0])).size
    ).toBe(1);
    expect(
      (await read())!.data.actions.filter((action) => action.state === 'SIGNED')
    ).toHaveLength(1);
  });
  it('rolls back an unsigned reservation when persistence fails instead of moving to another action', async () => {
    const save = repository.save.bind(repository);
    jest.spyOn(repository, 'save').mockImplementation(async (record, ctx) => {
      if (record.data.actions.some((action) => action.state === 'RESERVED'))
        throw new Error('reservation persistence failed');
      return save(record, ctx);
    });
    await expect(worker.tick()).rejects.toThrow(
      'reservation persistence failed'
    );
    expect((await read())!.data.actions[0].state).toBe('PENDING');
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.prepare).toHaveBeenCalledTimes(1);
  });
  it('never broadcasts when committing the signed transaction fails', async () => {
    const original = repository.save.bind(repository);
    const save = jest
      .spyOn(repository, 'save')
      .mockImplementation(async (record, ctx) => {
        if (record.data.actions[0].state === 'SIGNED')
          throw new Error('DB commit failed');
        return original(record, ctx);
      });
    await expect(start()).rejects.toThrow('DB commit failed');
    expect(chain.broadcast).not.toHaveBeenCalled();
    expect((await read())!.data.actions[0].state).toBe('RESERVED');
    save.mockRestore();
    await worker.tick();
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
  });
  it('blocks changed source data before signing', async () => {
    jest
      .spyOn(repository, 'source')
      .mockResolvedValue({ ...testSource, metadata: 'changed' });
    await worker.tick();
    expect((await read())!.data.actions[0].attempt_error).toContain('changed');
    expect(signer.sign).not.toHaveBeenCalled();
  });
  it('reconciles confirmations while paused and submits no further action', async () => {
    await start();
    await repository.change(
      id,
      async (record) => {
        record.state = 'PAUSED';
      },
      {}
    );
    await worker.tick();
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
    const revision = (await read())!.revision;
    const receipt = {
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 5
    };
    chain.receipt.mockResolvedValue(receipt);
    await worker.tick();
    const confirming = (await read())!;
    expect(confirming.revision).toBe(revision);
    expect(confirming.data.actions[0]).toMatchObject({
      state: 'SIGNED',
      confirmations: 5
    });
    chain.receipt.mockResolvedValue({ ...receipt, confirmations: 6 });
    await worker.tick();
    expect((await read())!.state).toBe('PAUSED');
    expect((await read())!.data.actions[0].state).toBe('CONFIRMED');
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('does not replay a reverted transaction', async () => {
    await start();
    chain.receipt.mockResolvedValue({
      status: 0,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    await worker.tick();
    expect((await read())!.state).toBe('RUNNING');
    expect((await read())!.data.actions[0].state).toBe('FAILED');
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('holds the signer on unknown nonce consumption instead of choosing another nonce', async () => {
    await start();
    chain.nonce.mockResolvedValue(1);
    await worker.tick();
    expect((await read())!.error).toContain('nonce was consumed');
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
  });
  it('releases an expired unsigned reservation even when reporting is unavailable', async () => {
    await worker.tick();
    chain.now.mockResolvedValue(3880);
    await worker.tick();
    const saved = (await read())!;
    expect(saved.state).toBe('RUNNING');
    expect(saved.data.actions[0].state).toBe('PENDING');
    expect(saved.data.actions[0].unsigned_tx).toBeUndefined();
    expect(saved.data.actions[0].attempt_error).toContain(
      'Unsigned reservation expired'
    );
    expect(signer.sign).not.toHaveBeenCalled();
    expect(chain.broadcast).not.toHaveBeenCalled();
    await repository.wallet(
      `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`,
      async (pending) => {
        expect(pending.launch_id).toBeNull();
        expect(pending.action_id).toBeNull();
      },
      {}
    );
  });
  it('keeps a reserved intent unsigned while its report is unavailable', async () => {
    await worker.tick();
    await worker.tick();
    expect((await read())!.data.actions[0].state).toBe('RESERVED');
    expect(signer.sign).not.toHaveBeenCalled();
    await acknowledgeReports();
    await worker.tick();
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('rechecks new pause/resume reports when signing finishes', async () => {
    await worker.tick();
    await acknowledgeReports();
    signer.sign.mockImplementationOnce(async (unsigned) => {
      await repository.change(
        id,
        async (record) => {
          setLaunchState(record, 'PAUSED', 'Paused during signing');
          setLaunchState(record, 'RUNNING', 'Resumed during signing');
        },
        {}
      );
      return testWallet.signTransaction(Transaction.from(unsigned));
    });
    await worker.tick();
    const saved = (await read())!;
    expect(saved.data.actions[0].state).toBe('RESERVED');
    expect(saved.data.actions[0].signed_tx).toBeUndefined();
    expect(chain.broadcast).not.toHaveBeenCalled();
    await acknowledgeReports();
    await worker.tick();
    expect((await read())!.data.actions[0].state).toBe('SIGNED');
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
  });
  it('finds a due launch behind twenty older future launches', async () => {
    await repository.change(
      id,
      async (record) => {
        for (const action of record.data.actions) action.due += 10000;
      },
      {}
    );
    const launches = Array.from({ length: 20 }, (_, index) => {
      const claim = index + 2;
      const data = testLaunchData();
      data.claim_id = claim;
      if (claim < 21) for (const action of data.actions) action.due += 10000;
      return {
        id: launchId(testConfig.chainId, testConfig.creator, claim),
        revision: 1,
        state: 'ARMED',
        error: null,
        data: JSON.stringify(data),
        updated_at: claim,
        report_pending: 0
      };
    });
    await sqlExecutor.execute(
      `UPDATE ${DROP_FORGE_LAUNCHES_TABLE} SET updated_at = 1 WHERE id = :id`,
      { id }
    );
    await sqlExecutor.bulkInsert(
      DROP_FORGE_LAUNCHES_TABLE,
      launches,
      Object.keys(launches[0])
    );
    await worker.tick();
    const dueId = launchId(testConfig.chainId, testConfig.creator, 21);
    const due = (await repository.find(dueId, {}))!;
    expect(due.data.actions[0].state).toBe('RESERVED');
    expect((await read())!.data.actions[0].state).toBe('PENDING');
    expect(chain.prepare).toHaveBeenCalledTimes(1);
  });
  it('does not reopen a cancelled launch when signing fails', async () => {
    await worker.tick();
    await acknowledgeReports();
    signer.sign.mockImplementation(async () => {
      await repository.change(
        id,
        async (record) => {
          setLaunchState(record, 'CANCELLED', 'Cancelled during signing');
        },
        {}
      );
      throw new Error('KMS unavailable');
    });
    await worker.tick();
    await worker.tick();
    expect((await read())!.state).toBe('CANCELLED');
    expect((await read())!.data.actions[0].state).toBe('PENDING');
    expect(chain.broadcast).not.toHaveBeenCalled();
  });
  it('preserves cancellation while recording a reverted outstanding receipt', async () => {
    await start();
    await repository.change(
      id,
      async (record) => {
        setLaunchState(record, 'CANCELLED', 'Cancelled');
      },
      {}
    );
    chain.receipt.mockResolvedValue({
      status: 0,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    const saved = (await read())!;
    expect(saved.state).toBe('CANCELLED');
    expect(saved.data.actions[0].state).toBe('FAILED');
    expect(
      saved.data.events.some(
        (event) => event.error && event.content.includes('reverted')
      )
    ).toBe(true);
  });
  it('rechecks receipt when inclusion races the signer nonce read', async () => {
    await start();
    chain.receipt.mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    chain.nonce.mockResolvedValue(1);
    await worker.tick();
    expect((await read())!.state).toBe('RUNNING');
    expect((await read())!.data.actions[0].state).toBe('CONFIRMED');
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
  });
  it('retains signed intent through an unavailable receipt block and confirms it exactly once', async () => {
    await start();
    const original = (await read())!.data.actions[0];
    const provider = {
      getTransactionReceipt: jest.fn().mockResolvedValue({
        status: 1,
        blockNumber: 100,
        blockHash: 'block',
        confirmations: async () => 12
      }),
      getBlock: jest.fn()
    };
    const ethereum = new EthereumLaunchChain(
      testConfig,
      provider as unknown as JsonRpcProvider
    );
    chain.receipt.mockImplementation((hash) => ethereum.receipt(hash));
    chain.nonce.mockResolvedValue(1);
    provider.getBlock.mockResolvedValue(null);
    await expect(worker.tick()).rejects.toBeInstanceOf(
      LaunchRpcUnavailableError
    );
    const deferred = (await read())!;
    expect(deferred.state).toBe('RUNNING');
    expect(deferred.data.actions[0]).toEqual(original);
    await repository.wallet(
      `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`,
      async (pending) => {
        expect(pending).toMatchObject({
          launch_id: id,
          action_id: original.id
        });
      },
      {}
    );
    expect(signer.sign).toHaveBeenCalledTimes(1);
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
    provider.getBlock.mockResolvedValue({ hash: 'block' });
    await worker.tick();
    const confirmed = (await read())!;
    expect(confirmed.data.actions[0].state).toBe('CONFIRMED');
    expect(confirmed.data.actions[0].hash).toBe(original.hash);
    expect(signer.sign).toHaveBeenCalledTimes(1);
    expect(chain.broadcast).toHaveBeenCalledTimes(1);
    await repository.wallet(
      `${testConfig.chainId}:${testConfig.signer.toLowerCase()}`,
      async (pending) => {
        expect(pending).toMatchObject({ launch_id: null, action_id: null });
      },
      {}
    );
  });
  it('keeps confirmed work runnable when its canonical block is temporarily unavailable', async () => {
    await start();
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    await acknowledgeReports();
    chain.receipt.mockRejectedValueOnce(
      new LaunchRpcUnavailableError('Receipt block unavailable')
    );
    await expect(worker.tick()).rejects.toBeInstanceOf(
      LaunchRpcUnavailableError
    );
    expect((await read())!.state).toBe('RUNNING');
    expect((await read())!.data.actions[0].state).toBe('CONFIRMED');
    await worker.tick();
    expect((await read())!.data.actions[1].state).toBe('RESERVED');
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('checks one chain descendant instead of all historical batch receipts', async () => {
    await repository.change(
      id,
      async (record) => {
        const template = record.data.actions[0];
        record.data.actions = Array.from({ length: 200 }, (_, index) => ({
          ...template,
          id: 'batch-' + index,
          state: 'CONFIRMED' as const,
          hash: 'hash-' + index,
          block_hash: 'block'
        }));
      },
      {}
    );
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    expect(chain.receipt).toHaveBeenCalledTimes(1);
    expect(chain.receipt).toHaveBeenCalledWith('hash-199');
    expect((await read())!.state).toBe('COMPLETED');
  });
  it('blocks a reorg of the latest confirmed action before reserving another', async () => {
    await start();
    chain.receipt.mockResolvedValue({
      status: 1,
      blockNumber: 100,
      blockHash: 'block',
      confirmations: 12
    });
    await worker.tick();
    await acknowledgeReports();
    chain.receipt.mockResolvedValue(null);
    await worker.tick();
    expect((await read())!.state).toBe('BLOCKED');
    expect(signer.sign).toHaveBeenCalledTimes(1);
  });
  it('requires wave reporting before starting new transactions', async () => {
    await repository.change(
      id,
      async (record) => {
        record.data.events.push({
          id: 'armed',
          at: 1,
          error: false,
          content: 'Armed'
        });
      },
      {}
    );
    await worker.tick();
    expect(signer.sign).not.toHaveBeenCalled();
  });
});

describe('scheduled groups and manual takeover', () => {
  beforeEach(clearDropForgeTestTables);
  afterEach(() => jest.restoreAllMocks());
  async function setup() {
    const repository = new DropForgeRepository();
    jest.spyOn(repository, 'source').mockResolvedValue(testSource);
    const data = testLaunchData();
    const id = launchId(testConfig.chainId, testConfig.creator, 1);
    await repository.putDraft(id, 0, data, {});
    await repository.change(
      id,
      async (record) => {
        record.state = 'RUNNING';
      },
      {}
    );
    const unsigned = Transaction.from({
      chainId: testConfig.chainId,
      nonce: 0,
      to: testConfig.proxy,
      data: '0x1234',
      gasLimit: 50000,
      gasPrice: 1
    }).unsignedSerialized;
    const chain: jest.Mocked<LaunchChain> = {
      now: jest.fn().mockResolvedValue(1100),
      nonce: jest.fn().mockResolvedValue(0),
      prepare: jest.fn().mockRejectedValue(new Error('unfunded')),
      completed: jest.fn().mockResolvedValue(null),
      verify: jest.fn().mockResolvedValue(undefined),
      receipt: jest.fn().mockResolvedValue(null),
      broadcast: jest.fn().mockResolvedValue(undefined),
      inspectTransaction: jest.fn()
    };
    const signer = {
      sign: jest.fn((raw: string) =>
        testWallet.signTransaction(Transaction.from(raw))
      )
    };
    const worker = new DropForgeWorker(testConfig, repository, chain, signer);
    const acknowledge = () =>
      repository.change(
        id,
        async (record) => {
          record.data.events.forEach((event) => {
            event.drop_id = event.id;
          });
        },
        {}
      );
    return {
      id,
      repository,
      chain,
      signer,
      worker,
      acknowledge,
      unsigned,
      read: () => repository.find(id, {})
    };
  }
  it('reports the setup failure, then skips manual init and Phase 0 delivery and runs the next group without Resume', async () => {
    const f = await setup();
    await f.worker.tick();
    let saved = (await f.read())!;
    expect(saved.state).toBe('RUNNING');
    expect(saved.data.actions[0].attempt_error).toBeDefined();
    expect(saved.data.actions[1].attempt_error).toBeUndefined();
    expect(saved.data.events.filter((event) => event.error)).toHaveLength(1);
    await f.acknowledge();
    const receipt = {
      status: 1,
      confirmations: 12,
      blockHash: 'manual',
      blockNumber: 100
    };
    f.chain.receipt.mockResolvedValue(receipt);
    jest.mocked(f.chain.inspectTransaction!).mockResolvedValue({
      receipt,
      calldata: claimAbi.encodeFunctionData('airdrop', [
        testConfig.creator,
        1,
        [testSource.rows[0].wallet],
        [1]
      ])
    });
    await f.repository.change(
      f.id,
      async (record) => {
        record.data.manual_transactions = [
          { hash: 'manual-airdrop', state: 'PENDING', action: 'PHASE0_AIRDROP' }
        ];
      },
      {}
    );
    f.chain.now.mockResolvedValue(5001);
    jest
      .mocked(f.chain.completed!)
      .mockImplementation(async (_, action) =>
        action.kind === 'INITIALIZE'
          ? { total: 1, metadata: testSource.metadata }
          : null
      );
    f.chain.prepare.mockResolvedValue(f.unsigned);
    await f.worker.tick(); // Reconcile and queue the phase report before signing.
    saved = (await f.read())!;
    expect(saved.data.actions[0].state).toBe('CONFIRMED');
    expect(saved.data.actions[1].state).toBe('CONFIRMED');
    expect(saved.data.actions[2].state).toBe('RESERVED');
    expect(
      saved.data.events.filter((event) => event.phase_summary === 0)
    ).toHaveLength(1);
    expect(f.signer.sign).not.toHaveBeenCalled();
    expect(
      f.chain.prepare.mock.calls[f.chain.prepare.mock.calls.length - 1][1]
    ).toMatchObject({ kind: 'UPDATE', phase: 1 });
    expect(
      saved.data.events.filter((event) => event.content.includes('Skipped'))
    ).toHaveLength(2);
    await f.acknowledge();
    await f.worker.tick();
    expect(f.signer.sign).toHaveBeenCalledTimes(1);
    expect(
      f.chain.prepare.mock.calls.filter((call) => call[1].kind === 'AIRDROP')
    ).toHaveLength(0);
  });

  it('records verified manual initialization while a Phase 0 receipt is still confirming', async () => {
    const f = await setup();
    f.chain.prepare.mockRejectedValue(
      new LaunchWalletBlockError('ADMIN_REQUIRED')
    );
    await f.worker.tick();
    await f.acknowledge();
    const data = (await f.read())!.data;
    const confirmed = {
      status: 1,
      confirmations: 12,
      blockHash: 'init',
      blockNumber: 100
    };
    const mined = {
      ...confirmed,
      confirmations: 1,
      blockHash: 'airdrop',
      blockNumber: 101
    };
    f.chain.receipt.mockImplementation(async (hash) =>
      hash === 'init' ? confirmed : mined
    );
    jest
      .mocked(f.chain.inspectTransaction!)
      .mockImplementation(async (_contract, _claim, hash) => ({
        calldata: encodeLaunchAction(
          data,
          data.actions[hash === 'init' ? 0 : 1]
        ),
        receipt: hash === 'init' ? confirmed : mined
      }));
    jest
      .mocked(f.chain.completed!)
      .mockImplementation(async (_, action) =>
        action.kind === 'INITIALIZE'
          ? { total: 1, metadata: testSource.metadata }
          : null
      );
    await f.repository.change(
      f.id,
      async (record) => {
        record.data.manual_transactions = [
          { hash: 'init', state: 'PENDING' },
          { hash: 'airdrop', state: 'PENDING', action: 'PHASE0_AIRDROP' }
        ];
      },
      {}
    );
    await f.worker.tick();
    let saved = (await f.read())!;
    expect(saved.data.actions[0]).toMatchObject({
      state: 'CONFIRMED',
      hash: 'init'
    });
    expect(saved.data.actions[1].state).toBe('PENDING');
    expect(saved.data.manual_transactions?.[1]).toMatchObject({
      mined: true,
      state: 'PENDING'
    });
    expect(
      saved.data.events.filter((event) => event.phase_summary === 0)
    ).toHaveLength(0);
    mined.confirmations = 12;
    await f.worker.tick();
    await f.worker.tick();
    saved = (await f.read())!;
    expect(saved.data.actions[1]).toMatchObject({
      state: 'CONFIRMED',
      hash: 'airdrop'
    });
    expect(
      saved.data.events.filter((event) => event.phase_summary === 0)
    ).toHaveLength(1);
    expect(f.signer.sign).not.toHaveBeenCalled();
    expect(f.chain.broadcast).not.toHaveBeenCalled();
  });
  it.each(['RUNNING', 'PAUSED'] as const)(
    'retries a temporary manual configuration read failure while %s',
    async (state) => {
      const f = await setup();
      const data = (await f.read())!.data;
      const receipt = {
        status: 1,
        confirmations: 12,
        blockHash: 'initialize',
        blockNumber: 100
      };
      jest.mocked(f.chain.inspectTransaction!).mockResolvedValue({
        calldata: encodeLaunchAction(data, data.actions[0]),
        receipt
      });
      f.chain.receipt.mockResolvedValue(receipt);
      jest
        .mocked(f.chain.completed!)
        .mockRejectedValueOnce(
          new LaunchRpcUnavailableError('Confirmed configuration unavailable')
        )
        .mockResolvedValueOnce({ total: 0, metadata: data.metadata });
      await f.repository.change(
        f.id,
        async (record) => {
          record.state = state;
          record.data.manual_transactions = [
            { hash: 'initialize', state: 'PENDING' }
          ];
        },
        {}
      );
      await expect(f.worker.tick(f.id)).rejects.toBeInstanceOf(
        LaunchRpcUnavailableError
      );
      const beforeRetry = (await f.read())!;
      expect(beforeRetry.state).toBe(state);
      expect(beforeRetry.data.manual_transactions?.[0].state).toBe('PENDING');

      await f.worker.tick(f.id);
      const afterRetry = (await f.read())!;
      expect(afterRetry.state).toBe(state);
      expect(afterRetry.data.actions[0]).toMatchObject({
        state: 'CONFIRMED',
        hash: 'initialize'
      });
      expect(f.signer.sign).not.toHaveBeenCalled();
    }
  );
  it('sets the phase update baseline after its remaining manual credits are recorded', async () => {
    const f = await setup();
    const data = (await f.read())!.data;
    const update = data.actions[2];
    const airdrop = {
      ...data.actions[1],
      id: 'phase-1-airdrop',
      phase: 1,
      label: 'Phase 1 Subscription Airdrops'
    };
    const receipt = {
      status: 1,
      confirmations: 12,
      blockHash: 'update',
      blockNumber: 100
    };
    const pending = {
      ...receipt,
      confirmations: 1,
      blockHash: 'airdrop',
      blockNumber: 101
    };
    jest
      .mocked(f.chain.inspectTransaction!)
      .mockImplementation(async (_contract, _claim, hash) => ({
        calldata: encodeLaunchAction(
          data,
          hash === 'update' ? update : airdrop
        ),
        receipt: hash === 'update' ? receipt : pending
      }));
    f.chain.receipt.mockImplementation(async (hash) =>
      hash === 'update' ? receipt : pending
    );
    jest
      .mocked(f.chain.completed!)
      .mockImplementation(async (_, action) =>
        action.kind === 'UPDATE' ? { total: 101 } : null
      );
    await f.repository.change(
      f.id,
      async (record) => {
        record.data.actions.splice(3, 0, airdrop);
        record.data.manual_transactions = [
          { hash: 'update', state: 'PENDING' },
          { hash: 'airdrop', state: 'PENDING', action: 'PHASE1_AIRDROP' }
        ];
      },
      {}
    );
    await f.worker.tick(f.id);
    expect((await f.read())!.data.actions[2].airdrop_baseline).toBeUndefined();
    pending.confirmations = 12;
    await f.worker.tick(f.id);
    expect((await f.read())!.data.actions[2]).toMatchObject({
      state: 'CONFIRMED',
      airdrop_baseline: 100
    });
    expect(f.signer.sign).not.toHaveBeenCalled();
  });

  it('does not let an expired uncompleted group prevent the next scheduled readiness attempt', async () => {
    const f = await setup();
    f.chain.now.mockResolvedValue(5001);
    await f.worker.tick();
    const saved = (await f.read())!;
    expect(saved.state).toBe('RUNNING');
    expect(saved.data.actions[0].window_reported).toBe(true);
    expect(saved.data.actions[1].state).toBe('PENDING');
    expect(f.chain.prepare).toHaveBeenCalledTimes(1);
    expect(f.chain.prepare.mock.calls[0][1]).toMatchObject({
      phase: 1,
      kind: 'UPDATE'
    });
    expect(saved.data.actions[2].attempt_count).toBe(1);
  });
  it.each(['ADMIN_REQUIRED', 'INSUFFICIENT_ETH'] as const)(
    'keeps %s to two attempts for a phase and leaves dependent airdrops waiting',
    async (reason) => {
      const f = await setup();
      f.chain.prepare.mockRejectedValue(new LaunchWalletBlockError(reason));
      await f.worker.tick();
      let saved = (await f.read())!;
      const final = saved.data.wallet_blocks?.['phase-0']?.retry_at;
      expect(final).toEqual(expect.any(Number));
      await f.acknowledge();
      f.chain.now.mockResolvedValue(final! - 1);
      await f.worker.tick();
      expect(f.chain.prepare).toHaveBeenCalledTimes(1);
      f.chain.now.mockResolvedValue(final!);
      await f.worker.tick();
      await f.acknowledge();
      f.chain.now.mockResolvedValue(final! + 60);
      await f.worker.tick();
      saved = (await f.read())!;
      expect(f.chain.prepare).toHaveBeenCalledTimes(2);
      expect(f.signer.sign).not.toHaveBeenCalled();
      expect(
        saved.data.events
          .filter((event) => event.error && !event.audit_only)
          .map(({ next_wallet_retry }) => next_wallet_retry)
      ).toEqual([final, null]);
      expect(saved.data.wallet_blocks?.['phase-0']?.retry_at).toBeNull();
    }
  );
  it('retries transient errors after the retry interval and preserves the wave report boundary', async () => {
    const f = await setup();
    await f.worker.tick();
    await f.acknowledge();
    await f.worker.tick();
    expect(f.chain.prepare).toHaveBeenCalledTimes(1);
    f.chain.now.mockResolvedValue(1160);
    f.chain.prepare.mockResolvedValue(f.unsigned);
    await f.worker.tick();
    expect((await f.read())!.data.actions[0].state).toBe('RESERVED');
    expect(f.signer.sign).not.toHaveBeenCalled();
    await f.acknowledge();
    await f.worker.tick();
    expect(f.signer.sign).toHaveBeenCalledTimes(1);
  });
});
