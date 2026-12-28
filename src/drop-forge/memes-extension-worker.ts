import {
  Contract,
  Provider,
  ZeroAddress,
  id,
  toBeHex,
  formatUnits
} from 'ethers';
import { MEMES_CONTRACT } from '@/constants';
import { Call, artistWithdrawal, closeRelease } from './memes-extension-plan';
import {
  deliveryQueue,
  reconcileSubscriptions
} from './memes-extension-reconciliation';
import { address, check } from './memes-extension-subscriptions';
import {
  Batch,
  Run,
  claimStep,
  recordHash,
  readRun,
  confirmStep,
  finishRun
} from './memes-extension-store';
import {
  RESEARCH_TARGET_TOTAL,
  RESEARCH_DELAY_SECONDS
} from './drop-forge.research';
import { extension, deliveryType } from './memes-extension-abi';

const views = [
  'function core() view returns(address)',
  'function verifier() view returns(address)',
  'function splitFactory() view returns(address)',
  'function networkRecipient() view returns(address)',
  'function paused() view returns(bool)',
  'function tokenIdOf(bytes32) view returns(uint256)',
  'function releaseOf(uint256) view returns((bytes32 releaseHash,uint32 editionCap,uint32 minted,uint32 networkShare,uint8 phaseCount,uint128 undistributed,address artistWallet,uint32 uriRevision,uint32 airdropBatches,address networkRecipient,address museum,address research,uint64 closesAt,uint32 reserved,bool settled))',
  'function deliveryOf(uint256,uint256) view returns(' +
    deliveryType +
    ',uint32,bytes32)',
  'function delivered(bytes32,uint32) view returns(bool)',
  'function hashSettlement(uint256) view returns(bytes32)'
];

function digest(call: Call) {
  return id(
    JSON.stringify([
      address(call.target),
      call.data,
      formatUnits(call.value, 0)
    ])
  );
}

function deliveries(run: Run) {
  return run.plan.deliveries.flatMap((d) =>
    d.batches.map((batch) => ({
      step: 'deliver-' + d.subject + '-' + batch.index,
      batch
    }))
  );
}

// The durable ledger only counts receipts whose logs and accounting committed together.
function ledger(run: Run) {
  const done = new Set(
    run.operations.filter((o) => o.block_hash).map((o) => o.step)
  );
  const all = deliveries(run);
  const pending = all.filter((d) => !done.has(d.step)).map((d) => d.batch.send);
  const paid = all.filter((d) => done.has(d.step));
  return {
    reviewId: run.plan.reviewId,
    sponsored: [],
    pending,
    paid: paid.reduce((n, d) => n + d.batch.send.value, BigInt(0)),
    fulfilled: paid.reduce(
      (n, d) => n + d.batch.rows.reduce((q, r) => q + r.quantity, 0),
      0
    ),
    complete: !pending.length
  };
}

// Distribution is permissionless, so include earlier third-party payments as well as our own.
async function verifySettlement(
  rpc: Provider,
  run: Run,
  through: number,
  minted: number
) {
  const { plan, token } = run;
  const first = run.operations.find((o) => o.step === 'initialize')!;
  const names = ['Minted', 'Settled', 'Distributed'];
  let gross = plan.funding;
  let issued = plan.initial + plan.reserved;
  let paid = BigInt(0);
  let settlements = 0;
  for (
    let fromBlock = Number(first.block_number);
    fromBlock <= through;
    fromBlock += 2000
  ) {
    const logs = await rpc.getLogs({
      address: plan.target,
      fromBlock,
      toBlock: Math.min(fromBlock + 1999, through),
      topics: [
        names.map((n) => extension.getEvent(n)!.topicHash),
        toBeHex(token, 32)
      ]
    });
    for (const log of logs) {
      const event = extension.parseLog(log)!;
      const a = event.args;
      if (event.name === 'Minted') {
        issued += Number(a.quantity);
        gross += a.paid;
      } else if (event.name === 'Settled') {
        settlements++;
        const topUp = Math.max(
          0,
          Math.min(RESEARCH_TARGET_TOTAL, plan.release.editionCap) - issued
        );
        check(
          Number(a.issued) === minted &&
            Number(a.topUp) === topUp &&
            issued + topUp === minted,
          'Unexpected settlement or untracked issuance'
        );
      } else {
        const creator =
          (a.amount * BigInt(100000 - plan.release.networkShare)) /
          BigInt(100000);
        check(
          a.artistAmount === creator && a.networkAmount === a.amount - creator,
          'Distribution split differs'
        );
        check(
          !a.artistEscrowed && !a.networkEscrowed,
          'Review escrow before completing release'
        );
        paid += a.amount;
      }
    }
  }
  check(
    settlements === 1 && paid === gross,
    'Incomplete settlement or payout history'
  );
}

type ReleaseRead = {
  releaseHash: string;
  museum: string;
  research: string;
  networkRecipient: string;
  settled: boolean;
  closesAt: bigint;
  reserved: bigint;
  minted: bigint;
  undistributed: bigint;
  artistWallet: string;
};

type ReleaseContext = {
  run: Run;
  ext: Contract;
  at: { blockTag: number };
  now: number;
  approved: (subject: string) => Promise<boolean>;
};

export type MemesStep =
  | { state: 'APPROVAL'; subject: string; call: Call }
  | { state: 'WAIT'; until: number }
  | { state: 'RECEIPT' | 'RECOVERY' | 'SUBMITTED' | 'CONFIRMED'; step: string }
  | { state: 'COMPLETE' };

// Keep the extension transport independent of the Manifold signer, fees and payment worker.
// The submitter must use the bound payer. Only the local rehearsal supplies a transport.
export class MemesExtensionWorker {
  constructor(
    private readonly rpc: Provider,
    private readonly submit: (call: Call, step: string) => Promise<string>
  ) {}

  private async send(
    run: Run,
    step: string,
    call: Call,
    batch?: Batch
  ): Promise<MemesStep> {
    // Finality is authoritative for accounting, but it can lag the sale or a pause.
    // Fail before claiming a send if the current head already rules it out.
    const latest = await this.rpc.getBlock('latest');
    check(latest?.hash, 'No current block');
    if (step === 'initialize' || step.startsWith('reserve-')) {
      check(
        latest.timestamp < run.plan.release.phases[0].start,
        'Sale already started'
      );
    }
    try {
      await this.rpc.call({
        from: run.snapshot.payer,
        to: call.target,
        data: call.data,
        value: call.value,
        blockTag: latest.number
      });
    } catch {
      // Provider errors can contain the full calldata and private RPC details.
      check(false, 'Release call failed preflight');
    }
    const hash = digest(call);
    await claimStep(run, step, hash, batch);
    const tx = await this.submit(call, step);
    await recordHash({ ...run, revision: run.revision + 1 }, step, hash, tx);
    return { state: 'SUBMITTED', step };
  }

  // Only bind an ambiguous send to the exact transaction already observed, never retry blindly.
  async recover(token: number, txHash: string) {
    const run = await readRun(token);
    const op = run.operations.find((o) => !o.tx_hash);
    check(op, 'No ambiguous submission');
    const tx = await this.rpc.getTransaction(txHash);
    check(
      tx &&
        tx.chainId === BigInt(1) &&
        tx.to &&
        address(tx.from) === run.snapshot.payer &&
        digest({ target: tx.to, data: tx.data, value: tx.value }) === op.digest,
      'Recovery transaction differs'
    );
    await recordHash(run, op.step, op.digest, txHash);
  }

  private async confirm(
    run: Run,
    op: Run['operations'][number],
    height: number
  ): Promise<MemesStep> {
    const step = op.step;
    if (!op.tx_hash) return { state: 'RECOVERY', step };
    const receipt = await this.rpc.getTransactionReceipt(op.tx_hash);
    if (!receipt || receipt.blockNumber > height)
      return { state: 'RECEIPT', step };
    const tx = await this.rpc.getTransaction(op.tx_hash);
    const block = await this.rpc.getBlock(receipt.blockNumber);
    check(
      block?.hash &&
        block.hash === receipt.blockHash &&
        tx &&
        tx.blockHash === block.hash &&
        tx.to &&
        tx.from === run.snapshot.payer &&
        tx.chainId === BigInt(1) &&
        receipt.status === 1 &&
        digest({ target: tx.to, data: tx.data, value: tx.value }) === op.digest,
      'Transaction failed, changed or reorganized'
    );
    const delivery = deliveries(run).find((d) => d.step === step);
    if (delivery) {
      const batch = delivery.batch;
      check(digest(batch.send) === op.digest, 'Unexpected batch');
      const budget = new Map<string, bigint>();
      for (const d of batch.debits)
        budget.set(d.key, (budget.get(d.key) ?? BigInt(0)) + d.wei);
      const evidence = reconcileSubscriptions(
        run.plan,
        [
          {
            chainId: 1,
            status: receipt.status,
            hash: receipt.hash,
            blockHash: receipt.blockHash,
            logs: receipt.logs,
            finalized: true
          }
        ],
        budget,
        run.snapshot.payer
      );
      check(
        !evidence.sponsored.length &&
          evidence.paid === batch.send.value &&
          batch.debits.every((d) => evidence.redeemed.has(d.allocation)),
        'Payment evidence mismatch'
      );
    }
    await confirmStep(
      run,
      op,
      { number: block.number, hash: block.hash, time: block.timestamp },
      delivery?.batch
    );
    return { state: 'CONFIRMED', step };
  }

  async tick(token: number, revision?: number): Promise<MemesStep> {
    const run = await readRun(token);
    check(
      revision === undefined || revision <= run.revision,
      'Release revision has not committed'
    );
    const { plan, snapshot, operations } = run;
    const { release } = plan;
    check(
      (await this.rpc.getNetwork()).chainId === BigInt(1),
      'Ethereum required'
    );
    const head = await this.rpc.getBlock('finalized');
    check(head?.hash, 'No finalized block');
    const blockTag = head.number;
    const at = { blockTag };
    for (const op of operations) {
      if (op.block_hash)
        check(
          Number(op.block_number) <= blockTag &&
            (await this.rpc.getBlock(Number(op.block_number)))?.hash ===
              op.block_hash,
          'Finalized history changed'
        );
    }
    const pending = operations.find((o) => !o.block_hash);
    if (pending) return this.confirm(run, pending, blockTag);
    if (run.completed) return { state: 'COMPLETE' };
    const ext = new Contract(plan.target, views, this.rpc);
    const verifier = new Contract(
      plan.verifier,
      ['function isApproved(bytes32,bytes) view returns(bool,address)'],
      this.rpc
    );
    check(
      (await ext.core(at)) === MEMES_CONTRACT &&
        (await ext.verifier(at)) === plan.verifier &&
        (await ext.splitFactory(at)) === snapshot.factory,
      'Deployment changed'
    );
    const approved = async (subject: string) =>
      Boolean((await verifier.isApproved(subject, '0x', at))[0]);
    const now = head.timestamp;
    const context = { run, ext, at, now, approved };
    const initialized = Number(await ext.tokenIdOf(plan.hash, at));
    if (!initialized) return this.open(context);
    check(
      initialized === token && operations.some((o) => o.step === 'initialize'),
      'Untracked initialization'
    );
    const state: ReleaseRead = await ext.releaseOf(token, at);
    check(
      state.releaseHash === plan.hash &&
        state.research === release.research &&
        state.museum === release.museum &&
        state.networkRecipient === release.networkRecipient,
      'Wrong initialized release'
    );
    return state.settled
      ? this.payout(context, state)
      : this.deliverOrSettle(context, state);
  }

  private async open({
    run,
    ext,
    at,
    now,
    approved
  }: ReleaseContext): Promise<MemesStep> {
    const { plan, snapshot } = run;
    const start = plan.release.phases[0].start;
    check(
      (await ext.networkRecipient(at)) === plan.release.networkRecipient &&
        !(await ext.paused(at)) &&
        now < start,
      'Opening blocked'
    );
    if (!(await approved(plan.hash)))
      return { state: 'APPROVAL', subject: plan.hash, call: plan.approval };
    if (now < snapshot.input.initialize_at)
      return { state: 'WAIT', until: snapshot.input.initialize_at };
    check(
      (await this.rpc.getBalance(snapshot.payer, at.blockTag)) >= plan.funding,
      'Treasury underfunded'
    );
    return this.send(run, 'initialize', plan.initialize);
  }

  private async deliverOrSettle(
    { run, ext, at, now, approved }: ReleaseContext,
    state: ReleaseRead
  ): Promise<MemesStep> {
    const { plan, snapshot, token } = run;
    const { release } = plan;
    const start = release.phases[0].start;
    const book = ledger(run);
    check(
      !(await ext.paused(at)) && now < Number(state.closesAt),
      'Paused or expired'
    );
    const phases = new Map();
    for (const d of plan.deliveries) {
      const [manifest, remaining, subject] = await ext.deliveryOf(
        token,
        d.phase,
        at
      );
      if (!Number(manifest.revision)) {
        check(now < start, 'Reservation missing at sale');
        if (!(await approved(d.subject)))
          return { state: 'APPROVAL', subject: d.subject, call: d.approval };
        return this.send(run, 'reserve-' + d.phase, d.reserve);
      }
      check(subject === d.subject, 'Reservation replaced');
      phases.set(d.phase, {
        subject,
        remaining: Number(remaining),
        approved: await approved(subject),
        delivered: await Promise.all(
          d.batches.map((b) => ext.delivered(subject, b.index, at))
        )
      });
    }
    const queue = deliveryQueue(
      plan,
      book,
      {
        hash: state.releaseHash,
        now,
        paused: false,
        settled: false,
        reserved: Number(state.reserved),
        phases
      },
      await this.rpc.getBalance(snapshot.payer, at.blockTag)
    );
    if (queue.length) {
      const next = deliveries(run).find((d) => d.batch.send === queue[0])!;
      return this.send(run, next.step, next.batch.send, next.batch);
    }
    const until =
      release.phases[release.phases.length - 1].end + RESEARCH_DELAY_SECONDS;
    if (now < until) return { state: 'WAIT', until };
    const subject = await ext.hashSettlement(token, at);
    const close = closeRelease(
      plan,
      {
        hash: state.releaseHash,
        research: state.research,
        minted: Number(state.minted),
        reserved: Number(state.reserved),
        settled: false,
        subject
      },
      now,
      book
    );
    if (!(await approved(subject)))
      return { state: 'APPROVAL', subject, call: close.approval };
    return this.send(run, 'settle', close.settle);
  }

  private async payout(
    { run, at }: ReleaseContext,
    state: ReleaseRead
  ): Promise<MemesStep> {
    const { plan, snapshot } = run;
    const { release } = plan;
    const { blockTag } = at;
    const book = ledger(run);
    check(
      book.complete && Number(state.reserved) === 0,
      'Outstanding delivery evidence'
    );
    if (state.undistributed > BigInt(0)) {
      check(
        !run.operations.some((o) => o.step === 'distribute'),
        'Unexpected proceeds after settled distribution'
      );
      return this.send(run, 'distribute', plan.distribute);
    }
    await verifySettlement(this.rpc, run, blockTag, Number(state.minted));
    const [create, withdraw] = artistWithdrawal(
      plan,
      snapshot.factory,
      state.artistWallet
    );
    // A later deposit to the same wallet belongs to a different payout.
    const withdrawn = run.operations.some(
      (o) => o.step === 'withdraw' && o.block_hash
    );
    if (!withdrawn && release.networkShare < 100000) {
      if ((await this.rpc.getCode(state.artistWallet, blockTag)) === '0x') {
        check(
          !run.operations.some((o) => o.step === 'wallet'),
          'Confirmed wallet missing'
        );
        return this.send(run, 'wallet', create);
      }
      const split = new Contract(
        state.artistWallet,
        ['function releasable(address,uint256) view returns(uint256)'],
        this.rpc
      );
      if ((await split.releasable(ZeroAddress, 0, at)) > BigInt(0))
        return this.send(run, 'withdraw', withdraw);
    }
    await finishRun(run);
    return { state: 'COMPLETE' };
  }
}
