import {
  Interface,
  ZeroAddress,
  concat,
  id,
  keccak256,
  parseEther
} from 'ethers';
import fc from 'fast-check';
import { MEMES_CONTRACT } from '@/constants';
import { syntheticRelease, wallet } from './memes-extension-fixture';
import { extension, merkle } from './memes-extension-abi';
import {
  prepareRelease,
  directMint,
  closeRelease,
  extensionSchedule
} from './memes-extension-plan';
import { reconcileSubscriptions } from './memes-extension-reconciliation';

const now = 1700000000;
function scenario() {
  const { source, final, config } = syntheticRelease();
  const input = extensionSchedule(config.token, source, now);
  const build = () => prepareRelease(config, input, source, final, now);
  return { source, final, config, input, build };
}
it('maps the calendar, Craft ID, opening awards and private ranks into distinct sale and delivery proofs', () => {
  const { build, source } = scenario();
  const plan = build();
  expect(plan.release.phases[3].end - plan.release.phases[0].start).toBe(86400);
  expect(plan.release.uri).toBe('https://arweave.net/' + source.metadata);
  expect(plan.release.phases[0].root).not.toBe(plan.prepared[0].root);
  expect(plan.deliveries.map((d) => d.manifest.copies)).toEqual([102, 1, 1, 2]);
  expect(plan.deliveries[0].batches.map((b) => b.rows.length)).toEqual([
    100, 1
  ]);
  expect(plan.funding).toEqual(parseEther('6.92074'));
  expect(plan.initial).toBe(21);
  expect(plan.reserved).toBe(106);
  expect(directMint(plan, 0, wallet(500), 2).value).toBe(parseEther('0.13058'));
  expect(() => directMint(plan, 0, wallet(500), 3)).toThrow('grant');
  expect(() => directMint(plan, 1, wallet(500), 1)).toThrow('grant');
  expect(() => directMint(plan, 0, wallet(1000), 1)).toThrow('grant');
  expect(directMint(plan, 3, wallet(1000), 1).value).toBe(
    parseEther('0.06529')
  );
});

it('separates the reviewed destinations, zero quantities and split from immutable delivery subjects', () => {
  const { build, config, source } = scenario();
  const plan = build();
  config.research = wallet(777);
  expect(build().deliveries[0].subject).not.toBe(plan.deliveries[0].subject);
  config.museumCopies = 0;
  config.creatorShare = 0;
  const next = build();
  expect(next.release.airdrops).toHaveLength(1);
  expect(next.release.networkShare).toBe(100000);
  config.museum = wallet(777);
  expect(build).toThrow('destinations');
  config.museum = wallet(778);
  source.rows.push({
    phase: 'Airdrop',
    wallet: config.museum,
    count: 2,
    count_airdrop: 2,
    count_allowlist: 0
  });
  expect(build).toThrow('Museum quantity');
  config.museumCopies = 2;
  expect(build().initial).toBe(22);
  config.creatorShare = 50001;
  expect(build).toThrow('half');
});

it('refuses stale ranks, partial redemptions, unfunded copies, edition shortfalls and unreviewed prices', () => {
  const { build, final, source, input, config } = scenario();
  final[0].phase_position = 999;
  expect(build).toThrow('Ranked');
  final[0].phase_position = 1;
  final[2].redeemed_count = 1;
  expect(build).toThrow('used');
  final[2].redeemed_count = 0;
  final[3].balance = 0.06528;
  expect(build).toThrow('balance');
  final[3].balance = 0.06529;
  source.edition = 126;
  expect(build).toThrow('edition');
  source.edition = 127;
  expect(build().reserved).toBe(106);
  input.phases[0].price_wei = '1';
  expect(build).toThrow('price');
  config.batchSize = 0;
  expect(build).toThrow('100');
});

it('verifies every proof across odd and even tree widths', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 67 }), (size) => {
      const leaves = Array.from({ length: size }, (_, i) => id(String(i)));
      const tree = merkle(leaves);
      leaves.forEach((leaf, i) =>
        expect(
          tree
            .proof(i)
            .reduce(
              (hash, sibling) => keccak256(concat([hash, sibling].sort())),
              leaf
            )
        ).toBe(tree.root)
      );
    }),
    { numRuns: 24 }
  );
});

it('replays a finalized receipt exactly once and keeps a paid delivery separate from a sponsored one', () => {
  const { build } = scenario();
  const plan = build();
  const payer = wallet(88);
  const d = plan.deliveries[0];
  const b = d.batches[0];
  const core = new Interface([
    'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)'
  ]);
  const receipt = {
    hash: id('tx'),
    blockHash: id('block'),
    chainId: 1,
    status: 1,
    finalized: true,
    logs: [
      {
        address: plan.target,
        ...extension.encodeEventLog('Delivered', [
          592,
          0,
          d.subject,
          0,
          payer,
          b.send.value,
          b.rows
        ])
      },
      ...b.rows.map((row) => ({
        address: MEMES_CONTRACT,
        ...core.encodeEventLog('TransferSingle', [
          plan.target,
          ZeroAddress,
          row.recipient,
          592,
          row.quantity
        ])
      }))
    ]
  };
  const initial = new Map(b.debits.map((x) => [x.key, x.wei]));
  const run = () =>
    reconcileSubscriptions(plan, [receipt, receipt], initial, payer);
  const ledger = run();
  expect(ledger.complete).toBe(false);
  expect(ledger.redeemed.size).toBe(101);
  expect(ledger.pending).toHaveLength(4);
  expect(ledger.paid).toBe(parseEther('6.59429'));
  expect(
    Array.from(ledger.balances.values()).every((n) => n === BigInt(0))
  ).toBe(true);
  const sponsored = reconcileSubscriptions(
    plan,
    [receipt],
    initial,
    wallet(89)
  );
  expect(sponsored.sponsored).toHaveLength(1);
  expect(sponsored.paid).toBe(BigInt(0));
  expect(sponsored.pending).toHaveLength(4);
  expect(() =>
    reconcileSubscriptions(
      plan,
      [receipt, { ...receipt, blockHash: id('other') }],
      initial,
      payer
    )
  ).toThrow('Conflicting');
  const end = plan.release.phases[3].end;
  expect(() =>
    closeRelease(
      plan,
      {
        hash: plan.hash,
        research: plan.release.research,
        settled: false,
        minted: 131,
        reserved: 0,
        subject: id('stale')
      },
      end + 3600,
      ledger
    )
  ).toThrow('Incomplete');
  initial.delete(b.debits[0].key);
  expect(run).toThrow('balance');
  receipt.finalized = false;
  expect(run).toThrow('finalized');
  receipt.finalized = true;
  receipt.logs[1].address = wallet(87);
  expect(run).toThrow('mint');
  receipt.logs[0].address = wallet(87);
  expect(run).toThrow('one delivery');
});
