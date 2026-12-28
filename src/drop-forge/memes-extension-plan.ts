import { ZeroAddress, ZeroHash, keccak256, id } from 'ethers';
import { DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES } from '@/airdrop-phases';
import { arweaveContentUrl } from '@/arweave/gateways';
import {
  buildPhases,
  LaunchPlanInput,
  LaunchSource,
  validateLaunchInput
} from './drop-forge.plan';
import {
  RESEARCH_DELAY_SECONDS,
  RESEARCH_TARGET_TOTAL
} from './drop-forge.research';
import { standardLaunchPlan } from './drop-forge.schedule';
import {
  commitment,
  deliveryType,
  extension,
  merkle,
  releaseType,
  rowsType,
  splitFactory,
  splitWallet,
  verifier
} from './memes-extension-abi';
import {
  address,
  check,
  FinalAllocation,
  subscribers,
  uint32,
  Destination
} from './memes-extension-subscriptions';

export interface ReleaseConfig {
  token: number;
  extension: string;
  verifier: string;
  network: string;
  museum: string;
  museumCopies: number;
  research: string;
  creator: string;
  creatorShare: number;
  batchSize: number;
}

export interface Deployment {
  chainId: number;
  core: string;
  extension: string;
  verifier: string;
  network: string;
}

export interface Call {
  target: string;
  data: string;
  value: bigint;
}

export function extensionSchedule(
  token: number,
  source: LaunchSource,
  now: number
) {
  const input = standardLaunchPlan(token, source, now);
  // Preserve calendar starts and allowlist windows. The public window ends 24 hours from opening.
  input.phases[input.phases.length - 1].end = input.phases[0].start + 86400;
  return input;
}

function opening(source: LaunchSource, config: ReleaseConfig) {
  const totals = new Map<string, number>();
  const automatic = new Set<string>(DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES);
  for (const row of source.rows) {
    const account = address(row.wallet);
    check(
      uint32(row.count) ===
        uint32(row.count_airdrop) + uint32(row.count_allowlist),
      'Distribution totals differ'
    );
    if (automatic.has(row.phase)) {
      check(
        !row.count_allowlist && row.count_airdrop > 0,
        'Invalid opening row'
      );
      totals.set(
        account,
        uint32((totals.get(account) ?? 0) + row.count_airdrop)
      );
    }
  }
  const museum = address(config.museum);
  const count = uint32(config.museumCopies);
  check(
    !totals.has(museum) || totals.get(museum) === count,
    'Museum quantity conflicts with prepared distribution'
  );
  if (count) totals.set(museum, count);
  check(totals.size <= 64, 'Too many opening destinations');
  return Array.from(totals, ([recipient, quantity]) => ({
    recipient,
    quantity
  })).sort((a, b) => (a.recipient < b.recipient ? -1 : 1));
}

function allowlist(source: LaunchSource, name: string, isPublic: boolean) {
  const entries = source.rows
    .filter((r) => r.phase === name && r.count_allowlist)
    .map((r) => ({
      recipient: address(r.wallet),
      allowance: r.count_allowlist
    }))
    .sort((a, b) => (a.recipient < b.recipient ? -1 : 1));
  check(
    new Set(entries.map((e) => e.recipient)).size === entries.length,
    'Duplicate allowlist recipient'
  );
  const tree = merkle(
    entries.map((e) =>
      keccak256(
        commitment(
          'ALLOWLIST_LEAF',
          ['address', 'uint32'],
          [e.recipient, e.allowance]
        )
      )
    )
  );
  check((tree.root === ZeroHash) === isPublic, 'Invalid phase visibility');
  return {
    root: tree.root,
    proofs: new Map(
      entries.map((e, i) => [
        e.recipient,
        { allowance: e.allowance, proof: tree.proof(i) }
      ])
    )
  };
}

function approve(target: string, subject: string): Call {
  return {
    target,
    data: verifier.encodeFunctionData('approve', [subject]),
    value: BigInt(0)
  };
}
function call(
  target: string,
  name: string,
  args: unknown[],
  value = BigInt(0)
): Call {
  return { target, data: extension.encodeFunctionData(name, args), value };
}

function delivery(
  config: ReleaseConfig,
  hash: string,
  phase: number,
  price: bigint,
  opensAt: number,
  destinations: Destination[]
) {
  const chunks: Destination[][] = [];
  for (let i = 0; i < destinations.length; i += config.batchSize)
    chunks.push(destinations.slice(i, i + config.batchSize));
  const rows = chunks.map((chunk) =>
    chunk.map(({ recipient, quantity }) => ({ recipient, quantity }))
  );
  const tree = merkle(
    rows.map((batch, index) =>
      keccak256(commitment('BATCH', ['uint32', rowsType], [index, batch]))
    )
  );
  const copies = uint32(destinations.reduce((n, d) => n + d.quantity, 0));
  const manifest = {
    root: tree.root,
    revision: 1,
    previous: 0,
    copies,
    opensAt
  };
  const subject = commitment(
    'DELIVERY',
    ['bytes32', 'uint256', deliveryType],
    [hash, phase, manifest]
  );
  return {
    phase,
    subject,
    manifest,
    approval: approve(config.verifier, subject),
    reserve: call(config.extension, 'setDelivery', [
      config.token,
      phase,
      manifest,
      '0x'
    ]),
    batches: rows.map((rows, index) => {
      const debits = chunks[index].flatMap((d) => d.debits);
      const batch = { index, rows, proof: tree.proof(index) };
      const value = price * BigInt(rows.reduce((n, r) => n + r.quantity, 0));
      return {
        index,
        rows,
        debits,
        send: call(
          config.extension,
          'deliver',
          [config.token, phase, batch, '0x'],
          value
        )
      };
    })
  };
}

export function prepareRelease(
  config: ReleaseConfig,
  input: LaunchPlanInput,
  source: LaunchSource,
  final: FinalAllocation[],
  now: number
) {
  const { token } = config;
  validateLaunchInput(token, input, source, now, true);
  check(
    Number.isSafeInteger(now) &&
      now >= 0 &&
      input.phases.length <= 8 &&
      input.include_artist_airdrops &&
      input.include_team_airdrops,
    'Review opening categories and timing'
  );
  check(
    /^[A-Za-z0-9_-]{43}$/.test(source.metadata),
    'Expected Craft Arweave transaction ID'
  );
  check(uint32(config.creatorShare) <= 50000, 'Creator share exceeds half');
  check(
    uint32(config.batchSize) > 0 && config.batchSize <= 100,
    'Drop Forge supports 1 to 100 destinations per call'
  );
  const target = address(config.extension);
  const museum = address(config.museum),
    research = address(config.research);
  check(
    museum !== research &&
      museum !== target &&
      research !== target &&
      address(config.verifier) !== target,
    'Invalid destinations or verifier'
  );
  const airdrops = opening(source, config);
  const prepared = buildPhases(input, source);
  const lists = input.phases.map((p) => allowlist(source, p.name, p.is_public));
  const phases = prepared.map(({ start, end, price_wei }, i) => {
    const price = BigInt(price_wei);
    check(
      price < BigInt('0x1000000000000000000000000'),
      'Price exceeds uint96'
    );
    return { start, end, walletCap: 0, price, root: lists[i].root };
  });
  const recipients = subscribers(
    source,
    token,
    new Map(prepared.map((p, i) => [p.name, phases[i].price])),
    final
  );
  const release = {
    tokenId: token,
    uri: arweaveContentUrl(source.metadata),
    editionCap: source.edition,
    networkShare: 100000 - config.creatorShare,
    networkRecipient: address(config.network),
    museum,
    research,
    artistPayees: [
      { artistId: 0, account: address(config.creator), share: 100000 }
    ],
    phases,
    airdrops
  };
  const hash = commitment(
    'RELEASE',
    ['uint256', 'address', releaseType],
    [1, target, release]
  );
  const deliveries = prepared.flatMap((p, i) => {
    const rows = recipients.get(p.name);
    return rows
      ? [
          delivery(
            config,
            hash,
            i,
            phases[i].price,
            input.initialize_at,
            Array.from(rows.values())
          )
        ]
      : [];
  });
  const batches = deliveries.flatMap((d) => d.batches);
  check(
    batches.reduce((n, b) => n + b.rows.length, airdrops.length) <= 20000,
    'Recipient limit exceeded'
  );
  const initial = airdrops.reduce((n, d) => n + d.quantity, 0);
  const reserved = deliveries.reduce((n, d) => n + d.manifest.copies, 0);
  check(
    initial + reserved <= source.edition,
    'Opening and paid reservations exceed edition'
  );
  return {
    release,
    hash,
    // Private review identifier. A delivery root alone cannot identify which balances pay.
    reviewId: id(
      JSON.stringify([
        hash,
        address(config.verifier),
        deliveries.map((d) => d.subject),
        batches.map((b) =>
          b.debits.map((d) => [d.allocation, d.key, d.copies, d.wei.toString()])
        )
      ])
    ),
    target,
    verifier: address(config.verifier),
    prepared,
    lists,
    initial,
    reserved,
    deliveries,
    funding: batches.reduce((n, b) => n + b.send.value, BigInt(0)),
    approval: approve(config.verifier, hash),
    initialize: call(target, 'initializeRelease', [release, '0x']),
    distribute: call(target, 'distribute', [token])
  };
}
export type ReleasePlan = ReturnType<typeof prepareRelease>;

export function directMint(
  plan: ReleasePlan,
  phase: number,
  wallet: string,
  quantity: number
) {
  const recipient = address(wallet);
  const sale = plan.release.phases[uint32(phase)];
  const grant = plan.lists[phase]?.proofs.get(recipient);
  check(
    sale &&
      uint32(quantity) > 0 &&
      (sale.root === ZeroHash || (grant && grant.allowance >= quantity)),
    'Mint outside grant'
  );
  return call(
    plan.target,
    'mint',
    [
      plan.release.tokenId,
      phase,
      recipient,
      quantity,
      grant?.allowance ?? 0,
      grant?.proof ?? []
    ],
    sale.price * BigInt(quantity)
  );
}

export function closeRelease(
  plan: ReleasePlan,
  state: {
    hash: string;
    minted: number;
    reserved: number;
    settled: boolean;
    research: string;
    subject: string;
  },
  now: number,
  ledger: { complete: boolean; reviewId: string }
) {
  check(
    ledger.reviewId === plan.reviewId && ledger.complete,
    'Incomplete subscription reconciliation'
  );
  const { phases, editionCap, research, tokenId } = plan.release;
  const end = phases[phases.length - 1].end;
  check(
    Number.isSafeInteger(now) &&
      now >= end + RESEARCH_DELAY_SECONDS &&
      now < end + 7 * 86400,
    'Outside Research window'
  );
  check(
    state.hash === plan.hash &&
      address(state.research) === research &&
      !state.settled &&
      state.reserved === 0 &&
      uint32(state.minted) >= plan.initial + plan.reserved &&
      state.minted <= editionCap,
    'Check lifetime issuance and reservations'
  );
  const subject = commitment(
    'SETTLEMENT',
    ['bytes32', 'address', 'uint32'],
    [plan.hash, research, state.minted]
  );
  check(state.subject === subject, 'Stale settlement read');
  return {
    topUp: Math.max(
      0,
      Math.min(RESEARCH_TARGET_TOTAL, editionCap) - state.minted
    ),
    approval: approve(plan.verifier, subject),
    settle: call(plan.target, 'settle', [tokenId, '0x'])
  };
}

// Supply the reviewed factory and the artistWallet read from releaseOf after initialization.
export function artistWithdrawal(
  plan: ReleasePlan,
  factory: string,
  wallet: string
): Call[] {
  return [
    {
      target: address(factory),
      data: splitFactory.encodeFunctionData('createWallet', [
        plan.release.artistPayees,
        ZeroHash
      ]),
      value: BigInt(0)
    },
    {
      target: address(wallet),
      data: splitWallet.encodeFunctionData('release', [ZeroAddress, 0]),
      value: BigInt(0)
    }
  ];
}
