import { MEMES_CONTRACT, GRADIENT_CONTRACT } from '@/constants';
import {
  NEXTGEN_CORE_CONTRACT,
  getNextgenNetwork
} from '@/nextgen/nextgen_constants';
import { consolidationKeyOf } from './identity-plan';
import type { ChainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import type { ChainReadStamp } from '@/chain-gateway/chain-gateway.types';
import type {
  ChainTdhGroup,
  ChainTdhDay,
  ChainTdhWallet,
  ChainTdhCard
} from '@/entities/IChainTdh';
import { chainTdh } from './chain-tdh';

export type DailyGateway = Pick<
  ChainGatewayClient,
  'getTdh' | 'getMembershipDay' | 'listMembershipDayWallets'
>;
export interface DailyTdh {
  header: ChainTdhDay;
  wallets: ChainTdhWallet[];
  groups: ChainTdhGroup[];
  cards: ChainTdhCard[];
}
interface Manifest {
  cutoff: { number: number };
  day: number;
  listsHeld: boolean;
  walletCount: number;
  identityCount: number;
  tokenCount: number;
  totalTdh: string;
  walletRoot: string;
  tokenRoot: string;
}
interface Group {
  cid: string;
  wallets: string[];
  identityTdh: string;
}
interface Wallet {
  wallet: string;
  cid: string;
  identityTdh: string;
  walletCount: number;
  walletTdh: string;
}
interface Token {
  cid: string;
  contract: string;
  tokenId: string;
  tokenTdh: string;
}
type List = { identities: Group; wallets: Wallet; tokens: Token };
interface Page<T> extends Partial<Manifest> {
  rows: T[];
}

function check(value: unknown, why: string): asserts value {
  if (!value) throw new Error(`Incomplete chain TDH: ${why}`);
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function hash(s: string) {
  return /^0x[0-9a-f]{64}$/.test(s);
}
function address(s: string) {
  return /^0x[0-9a-f]{40}$/.test(s);
}
function stamp(read: ChainReadStamp, first: ChainReadStamp) {
  check(
    read.at === 'finalized' &&
      count(read.height) &&
      count(read.finalizedHeight) &&
      read.height <= read.finalizedHeight &&
      read.height === first.height &&
      read.root === first.root &&
      read.network === first.network,
    'mixed or unfinalized read'
  );
}

export async function dailyManifest(gateway: Pick<DailyGateway, 'getTdh'>) {
  const answer = await gateway.getTdh<Manifest>();
  check(answer, 'missing day');
  const { read, data } = answer;
  stamp(read, read);
  check(
    hash(read.network) && hash(read.root) && count(data.day) && data.day > 0,
    'invalid day'
  );
  return { read, data };
}

async function walk<T>(
  total: number,
  first: ChainReadStamp,
  readPage: (after: string | null) => Promise<{
    items: readonly T[];
    read: ChainReadStamp;
    next: string | null;
  } | null>,
  visit: (row: T) => void
) {
  const seen = new Set<string>();
  let after: string | null = null;
  let rows = 0;
  do {
    const page = await readPage(after);
    check(page, 'missing page');
    stamp(page.read, first);
    for (const item of page.items) {
      check(++rows <= total, 'excess rows');
      visit(item);
    }
    after = page.next;
    if (after !== null) {
      check(
        typeof after === 'string' &&
          after.length > 0 &&
          !seen.has(after) &&
          seen.size < total + 100,
        'invalid cursor'
      );
      seen.add(after);
    }
  } while (after !== null);
  check(rows === total, 'missing rows');
}

export async function readDailyTdh(
  gateway: DailyGateway,
  manifest: Awaited<ReturnType<typeof dailyManifest>>,
  canContinue: () => boolean = () => true
): Promise<DailyTdh> {
  const { data: m, read } = manifest;
  const day = m.day;
  const pin = { network: read.network, height: read.height };
  check(
    count(m.cutoff.number) &&
      m.listsHeld &&
      hash(m.walletRoot) &&
      hash(m.tokenRoot) &&
      [m.walletCount, m.identityCount, m.tokenCount].every(count),
    'missing lists'
  );
  const total = chainTdh(m.totalTdh);
  const ensureTime = () => check(canContinue(), 'page budget exhausted');
  ensureTime();
  const membership = await gateway.getMembershipDay(day, pin);
  check(membership?.record, 'missing membership');

  const { wallets, height, head } = membership.record;
  check(
    membership.record.day === day &&
      count(wallets) &&
      count(height) &&
      height <= read.height &&
      typeof head === 'string' &&
      hash(head),
    'invalid membership'
  );
  const owners = new Map<string, string>();
  await walk(
    wallets,
    read,
    (after) => {
      ensureTime();
      return gateway.listMembershipDayWallets(
        day,
        { ...pin, limit: 1000, after },
        { head, height, wallets }
      );
    },
    (row) => {
      check(
        address(row.wallet) && hash(row.principalId) && !owners.has(row.wallet),
        'duplicate or invalid membership'
      );
      owners.set(row.wallet, row.principalId);
    }
  );
  function list<K extends keyof List>(
    name: K,
    n: number,
    visit: (row: List[K]) => void
  ) {
    return walk(
      n,
      read,
      async (after) => {
        ensureTime();
        const result = await gateway.getTdh<Page<List[K]>>(
          { day, list: name },
          { ...pin, limit: 1000, after }
        );
        check(result && result.data.day === day, 'mixed days');
        const d = result.data;
        check(
          name === 'tokens'
            ? d.tokenCount === n && d.tokenRoot === m.tokenRoot
            : d.identityCount === m.identityCount &&
                d.walletCount === m.walletCount &&
                d.walletRoot === m.walletRoot,
          'mixed lists'
        );
        return { items: d.rows, next: result.next, read: result.read };
      },
      visit
    );
  }
  const groups = new Map<
    string,
    { principal: string | null; amount: number; size: number; cards: number }
  >();
  const groupRows = new Map<string, ChainTdhGroup>();
  const walletGroup = new Map<string, string>();
  let credited = 0;
  await list('identities', m.identityCount, (g) => {
    check(
      hash(g.cid) && !groups.has(g.cid) && g.wallets.length > 0,
      'duplicate or empty group'
    );
    const principal = owners.get(g.wallets[0]) ?? null;
    for (const wallet of g.wallets) {
      check(
        address(wallet) &&
          !walletGroup.has(wallet) &&
          (owners.get(wallet) ?? null) === principal,
        'conflicting wallet membership'
      );
      walletGroup.set(wallet, g.cid);
    }
    const amount = chainTdh(g.identityTdh);
    groupRows.set(g.cid, {
      cid: g.cid,
      principal_id: principal,
      day,
      consolidation_key: consolidationKeyOf(g.wallets),
      wallets: JSON.stringify(g.wallets),
      boosted_tdh: amount,
      boosted_memes_tdh: 0,
      boosted_gradients_tdh: 0,
      boosted_nextgen_tdh: 0
    });
    credited += amount;
    groups.set(g.cid, { principal, amount, size: g.wallets.length, cards: 0 });
  });
  check(
    walletGroup.size === m.walletCount && credited === total,
    'group totals'
  );
  const walletRows: ChainTdhWallet[] = [];
  await list('wallets', m.walletCount, (w) => {
    const g = groups.get(w.cid);
    check(
      g &&
        walletGroup.get(w.wallet) === w.cid &&
        g.size === w.walletCount &&
        g.amount === chainTdh(w.identityTdh),
      'wallet mismatch'
    );
    walletGroup.delete(w.wallet);
    walletRows.push({
      day,
      wallet: w.wallet,
      cid: w.cid,
      principal_id: g.principal,
      wallet_tdh: chainTdh(w.walletTdh),
      group_tdh: g.amount
    });
  });
  const nextgen = NEXTGEN_CORE_CONTRACT[getNextgenNetwork()].toLowerCase();
  const cards: ChainTdhCard[] = [];
  const keys = new Set<string>();
  await list('tokens', m.tokenCount, (t) => {
    const g = groups.get(t.cid);
    const id = chainTdh(t.tokenId);
    const key = `${t.cid}:${t.contract}:${id}`;
    check(
      g && address(t.contract) && !keys.has(key),
      'duplicate or unassigned card'
    );
    keys.add(key);
    const tdh = chainTdh(t.tokenTdh);
    g.cards += tdh;
    const group = groupRows.get(t.cid)!;
    if (t.contract === MEMES_CONTRACT.toLowerCase())
      group.boosted_memes_tdh += tdh;
    if (t.contract === GRADIENT_CONTRACT.toLowerCase())
      group.boosted_gradients_tdh += tdh;
    if (t.contract === nextgen) group.boosted_nextgen_tdh += tdh;
    cards.push({
      day,
      cid: t.cid,
      principal_id: g.principal,
      contract: t.contract,
      token_id: id,
      tdh
    });
  });
  for (const g of Array.from(groups.values()))
    check(g.amount === g.cards, 'card total mismatch');
  return {
    groups: Array.from(groupRows.values()),
    header: {
      id: 1,
      cutoff_block: m.cutoff.number,
      day,
      network: read.network,
      height: read.height,
      state_root: read.root,
      wallet_root: m.walletRoot,
      token_root: m.tokenRoot,
      membership_head: head,
      membership_height: height,
      total_tdh: total,
      wallet_count: m.walletCount,
      token_count: m.tokenCount
    },
    wallets: walletRows,
    cards
  };
}
