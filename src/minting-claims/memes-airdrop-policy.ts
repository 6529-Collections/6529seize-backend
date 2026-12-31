import { getAddress, isAddress } from 'ethers';
import { getMintTimelineDetails } from '@/memes-calendar';
import { CustomApiCompliantException } from '@/exceptions';

export const EPOCH_1_AIRDROP_POLICY = 'EPOCH_1';
export const NETWORK_MUSEUM_AIRDROP_POLICY = 'NETWORK_MUSEUM';

export const NETWORK_MUSEUM_SAFE = getAddress(
  '0x844fe526aEB99Af8A1C14064b9a3c326d4902607'
);

export class NetworkMuseumPreparationError extends CustomApiCompliantException {}

export function airdropPolicyForMint(mintNumber: number) {
  return getMintTimelineDetails(mintNumber).epochNumber >= 2
    ? NETWORK_MUSEUM_AIRDROP_POLICY
    : EPOCH_1_AIRDROP_POLICY;
}

// The mint calendar selects the policy. A conflicting allocation is a data
// error and must never switch an Epoch 1 claim to the Network Museum policy.
export function usesNetworkMuseumPolicy(claim: number): boolean {
  return (
    Number.isSafeInteger(claim) &&
    claim > 0 &&
    airdropPolicyForMint(claim) === NETWORK_MUSEUM_AIRDROP_POLICY
  );
}

function isMuseumSafe(address: string): boolean {
  return isAddress(address) && getAddress(address) === NETWORK_MUSEUM_SAFE;
}

export function isNetworkMuseumDelivery(
  recipients: ReadonlyArray<{ address: string; amount: number }>
): boolean {
  const [recipient] = recipients;
  return (
    recipients.length === 1 &&
    recipient.amount === 1 &&
    isMuseumSafe(recipient.address)
  );
}

export function singleNetworkMuseumAirdrop(
  rows: ReadonlyArray<{ wallet: string; amount: number }>
) {
  const [entry] = rows;
  if (
    rows.length !== 1 ||
    Number(entry.amount) !== 1 ||
    !isMuseumSafe(entry.wallet)
  ) {
    return undefined;
  }
  return { wallet: entry.wallet, amount: 1 };
}
