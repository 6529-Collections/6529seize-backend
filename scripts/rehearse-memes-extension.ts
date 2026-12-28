import { strict as assert } from 'node:assert';
import { foundryBinary } from './memes-foundry';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { AbiCoder, id, formatEther } from 'ethers';
import { syntheticRelease, wallet } from '@/drop-forge/memes-extension-fixture';
import {
  artistWithdrawal,
  Call,
  prepareRelease,
  extensionSchedule,
  directMint,
  closeRelease
} from '@/drop-forge/memes-extension-plan';
import {
  DeliveryReceipt,
  deliveryQueue,
  reconcileSubscriptions
} from '@/drop-forge/memes-extension-reconciliation';

const abi = AbiCoder.defaultAbiCoder();
const directory = resolve(process.env.MEMES_EXTENSION_DIR || '.');
assert(
  process.env.MEMES_EXTENSION_DIR && process.env.MAINNET_RPC_URL,
  'Set MEMES_EXTENSION_DIR and MAINNET_RPC_URL'
);
const folder = join(directory, 'cache', 'drop-forge');
mkdirSync(folder, { recursive: true });

function replay(data?: string): string[] {
  const file = data ? randomUUID() + '.bin' : '';
  if (data)
    writeFileSync(join(folder, file), Buffer.from(data.slice(2), 'hex'), {
      flag: 'wx',
      mode: 0o600
    });
  try {
    const result = spawnSync(
      foundryBinary('forge'),
      [
        'test',
        '--offline',
        '--isolate',
        '--match-contract',
        '^DropForgeTest$',
        '--match-test',
        '^test_dropForge',
        '--compute-units-per-second',
        '55',
        '-vv',
        '--json'
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          FOUNDRY_PROFILE: 'dropforge',
          DROP_FORGE_FIXTURE: file
        },
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout: 300000,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    const output = result.stdout?.trim();
    if (!output?.startsWith('{'))
      throw new Error(
        'No Forge result. Check the local compiler, checkout and RPC.'
      );
    const test =
      JSON.parse(output)['rehearsal/DropForge.t.sol:DropForgeTest']
        ?.test_results['test_dropForge()'];
    assert(
      test && result.status === 0 && test.status === 'Success',
      'Drop Forge fork run failed. Check pin and calldata. ' +
        String(test?.reason ?? '')
          .replace(/https?:\/\/\S+/g, '[rpc]')
          .slice(0, 150)
    );
    return test.decoded_logs.filter((s: string) => s.startsWith('0x'));
  } finally {
    if (file) unlinkSync(join(folder, file));
  }
}

const [probe] = replay();
const [
  extension,
  verifier,
  museum,
  research,
  network,
  creator,
  payer,
  timestamp
] = abi.decode([...new Array(7).fill('address'), 'uint256'], probe);
const { config, source, final } = syntheticRelease();
source.rows.find((r) => r.phase === 'Airdrop - Artist')!.wallet = creator;
Object.assign(config, {
  extension,
  verifier,
  museum,
  research,
  network,
  creator
});
// Simulate a January release using the next unissued ID at the pin and a future calendar slot.
const input = extensionSchedule(600, source, Number(timestamp));
const now = input.phases[0].start - 7200;
assert(now >= Number(timestamp));
input.initialize_at = now;
const plan = prepareRelease(config, input, source, final, now);
const calls: Array<Call & { at: number }> = [];
function append(at: number, ...actions: Call[]) {
  for (const action of actions) calls.push({ ...action, at });
}
append(now, plan.approval, plan.initialize);
for (const d of plan.deliveries) append(now, d.approval, d.reserve);
const encoded = (close: boolean) =>
  abi.encode(
    ['bool', '(uint64 at,address target,uint256 value,bytes data)[]'],
    [close, calls]
  );
const balances = new Map(
  final.map((row) => [row.consolidation_key, BigInt('1000000000000000000')])
);
const [origin, snapshot, ...readbacks] = replay(encoded(false));
assert.equal(origin, probe);
const [releaseHash, outstanding, paused, settled, at] = abi.decode(
  ['bytes32', 'uint32', 'bool', 'bool', 'uint256'],
  snapshot
);
const phases = new Map(
  readbacks.map((entry, i) => {
    const [subject, approved, remaining, delivered] = abi.decode(
      ['bytes32', 'bool', 'uint32', 'bool[]'],
      entry
    );
    return [i, { subject, approved, remaining: Number(remaining), delivered }];
  })
);
const queue = deliveryQueue(
  plan,
  reconcileSubscriptions(plan, [], balances, payer),
  {
    now: Number(at),
    paused,
    settled,
    hash: releaseHash,
    reserved: Number(outstanding),
    phases
  },
  plan.funding
);
// Exercise out-of-order execution within the first reservation.
assert.equal(queue.length, 5);
append(now, queue[1], queue[0], ...queue.slice(2));
input.phases.forEach((phase, i) =>
  append(phase.start, directMint(plan, i, wallet(i === 3 ? 0 : 500 + i), 1))
);
const [first, ...sales] = replay(encoded(false));
assert.equal(first, probe);
const [hash, minted, reserved, subject, factory, artistWallet] = abi.decode(
  ['bytes32', 'uint32', 'uint32', 'bytes32', 'address', 'address'],
  sales.pop()!
);
function journal(encoded: string[]) {
  const receipts: DeliveryReceipt[] = encoded.map((entry, i) => {
    const [gas, logs] = abi.decode(
      ['uint256', '(bytes32[] topics,bytes data,address emitter)[]'],
      entry
    );
    console.log('Delivery gas including harness overhead', Number(gas));
    return {
      chainId: 1,
      status: 1,
      finalized: true,
      hash: id('synthetic-tx-' + i),
      blockHash: id('synthetic-block'),
      logs: logs.map(
        (l: { topics: string[]; data: string; emitter: string }) => ({
          address: l.emitter,
          topics: l.topics,
          data: l.data
        })
      )
    };
  });
  const ledger = reconcileSubscriptions(
    plan,
    [...receipts, receipts[0]],
    balances,
    payer
  );
  assert(ledger.complete);
  assert.equal(ledger.redeemed.size, final.length);
  assert.equal(ledger.fulfilled, 106);
  assert.equal(ledger.paid, BigInt(106) * BigInt('65290000000000000'));
  return ledger;
}
const ledger = journal(sales);
const end = input.phases[3].end;
const close = closeRelease(
  plan,
  {
    hash,
    minted: Number(minted),
    reserved: Number(reserved),
    subject,
    research,
    settled: false
  },
  end + 3600,
  ledger
);
assert.equal(close.topUp, 179);
append(
  end + 3600,
  close.approval,
  close.settle,
  plan.distribute,
  ...artistWithdrawal(plan, factory, artistWallet)
);
const [last, ...confirmed] = replay(encoded(true));
assert.equal(last, probe);
// Caller memory expansion changes the gas word between passes. Compare every log byte.
assert.equal(confirmed.length, sales.length);
confirmed.forEach((entry, i) => assert(entry.slice(66) === sales[i].slice(66)));
assert.deepEqual(journal(confirmed), ledger);
console.log('Fork lifecycle passed', {
  opening: plan.initial,
  subscriberCopies: ledger.fulfilled,
  subscriberETH: formatEther(ledger.paid),
  direct: 4,
  close: close.topUp,
  total: Number(minted) + close.topUp,
  start: new Date(input.phases[0].start * 1000).toISOString()
});
