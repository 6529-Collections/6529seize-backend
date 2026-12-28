import { getAddress, ZeroAddress } from 'ethers';
import { MEMES_CONTRACT, MEMES_MINT_PRICE } from '@/constants';
import type { NFTFinalSubscription } from '@/api/generated/models/NFTFinalSubscription';
import { exactEthToWei } from '@/subscription-coverage/subscription-coverage-money';
import type { LaunchSource } from './drop-forge.plan';
import { LaunchSafetyError } from './drop-forge.types';

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new LaunchSafetyError(reason);
}
export function address(raw: string) {
  const result = getAddress(raw);
  check(result !== ZeroAddress, 'Zero address');
  return result;
}
export function uint32(n: number) {
  check(Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff, 'Invalid uint32');
  return n;
}

export type FinalAllocation = Pick<
  NFTFinalSubscription,
  | 'id'
  | 'contract'
  | 'token_id'
  | 'consolidation_key'
  | 'airdrop_address'
  | 'phase'
  | 'phase_position'
  | 'subscribed_count'
  | 'redeemed_count'
  | 'balance'
> & { identity_key?: string };
export interface Debit {
  allocation: number;
  key: string;
  copies: number;
  wei: bigint;
}
export interface Destination {
  recipient: string;
  quantity: number;
  debits: Debit[];
}

// Compare three independent views: Process/Finalize, the launch queue, and private final rows.
export function subscribers(
  source: LaunchSource,
  token: number,
  prices: Map<string, bigint>,
  final: FinalAllocation[]
) {
  const ranked = source.subscriptions;
  check(
    ranked && ranked.length === final.length,
    'Missing final subscriptions'
  );
  const ids = new Set<number>();
  const keys = new Set<string>();
  const phases = new Map<string, Map<string, Destination>>();
  const allocations = new Map<string, number>();
  for (const row of source.rows) {
    if (!prices.has(row.phase) || !row.count_airdrop) continue;
    const key = row.phase + ':' + address(row.wallet);
    check(!allocations.has(key), 'Duplicate distribution');
    allocations.set(key, row.count_airdrop);
  }
  const ordered = final
    .slice()
    .sort(
      (a, b) =>
        Number(a.phase_position) - Number(b.phase_position) ||
        Number(a.id) - Number(b.id)
    );
  const queue = new Map<string, FinalAllocation[]>();
  for (const row of ordered) {
    const { phase, id, consolidation_key: key, subscribed_count: copies } = row;
    check(
      address(row.contract) === MEMES_CONTRACT &&
        Number(row.token_id) === token &&
        phase &&
        prices.has(phase),
      'Wrong card or unassigned subscription'
    );
    check(
      id &&
        Number.isSafeInteger(id) &&
        id > 0 &&
        !ids.has(id) &&
        key.trim() &&
        !keys.has(key) &&
        uint32(row.phase_position ?? 0) > 0 &&
        uint32(copies) > 0 &&
        row.redeemed_count === 0,
      'Invalid or used allocation'
    );
    ids.add(id);
    keys.add(key);
    const list = queue.get(phase) ?? [];
    list.push(row);
    queue.set(phase, list);
  }
  const offsets = new Map<string, number>();
  for (const { wallet, phase, amount } of ranked) {
    const offset = offsets.get(phase) ?? 0;
    const row = queue.get(phase)?.[offset];
    const recipient = address(wallet);
    check(
      row &&
        address(row.airdrop_address) === recipient &&
        row.subscribed_count === amount,
      'Ranked subscriptions changed'
    );
    offsets.set(phase, offset + 1);
    const price = prices.get(phase)!;
    check(
      price === exactEthToWei(String(MEMES_MINT_PRICE)),
      'Subscription price differs from prepaid policy'
    );
    const wei = price * BigInt(amount);
    check(
      exactEthToWei(String(row.balance)) >= wei,
      'Insufficient final balance'
    );
    const key = phase + ':' + recipient;
    // Public preparation counts subscriptions. Its ranked rows carry actual copies.
    const remaining =
      (allocations.get(key) ?? 0) - (phase === 'Public' ? 1 : amount);
    check(remaining >= 0, 'Distribution and subscriptions differ');
    if (remaining) allocations.set(key, remaining);
    else allocations.delete(key);
    const destinations = phases.get(phase) ?? new Map<string, Destination>();
    const dest = destinations.get(recipient) ?? {
      recipient,
      quantity: 0,
      debits: [] as Debit[]
    };
    dest.quantity = uint32(dest.quantity + amount);
    dest.debits.push({
      allocation: row.id!,
      key: row.identity_key ?? row.consolidation_key,
      copies: amount,
      wei
    });
    destinations.set(recipient, dest);
    phases.set(phase, destinations);
  }
  check(!allocations.size, 'Missing ranked recipients');
  return phases;
}
