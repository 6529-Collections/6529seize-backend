import { getAddress, isAddress, ZeroAddress } from 'ethers';
import { getEthereumRpcClient } from '@/ethereum-rpc/ethereum-rpc-client';
import { getMintTimelineDetails } from '@/memes-calendar';

export const EPOCH_1_AIRDROP_POLICY = 'EPOCH_1';
export const NETWORK_MUSEUM_AIRDROP_POLICY = 'NETWORK_MUSEUM';

export const NETWORK_MUSEUM_ENS = 'thememes.networkmuseum.6529.eth';

export async function resolveNetworkMuseumAllocation() {
  try {
    // Use the mainnet client's bounded lookup while the claim insert is open.
    const wallet = await getEthereumRpcClient().resolveName(NETWORK_MUSEUM_ENS);
    if (wallet && getAddress(wallet) !== ZeroAddress)
      return { address: getAddress(wallet), count: 1 };
  } catch {
    throw new Error(
      `Could not resolve ${NETWORK_MUSEUM_ENS}. Retry claim preparation.`
    );
  }
  throw new Error(
    `No wallet registered for ${NETWORK_MUSEUM_ENS}. Retry claim preparation.`
  );
}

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

export function singleNetworkMuseumAirdrop(
  rows: ReadonlyArray<{ wallet: string; amount: number }>
) {
  const [entry] = rows;
  if (
    rows.length !== 1 ||
    !isAddress(entry.wallet) ||
    entry.wallet === ZeroAddress ||
    Number(entry.amount) !== 1
  ) {
    return undefined;
  }
  return { wallet: entry.wallet, amount: 1 };
}
