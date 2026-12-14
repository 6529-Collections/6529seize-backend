import { getMintTimelineDetails } from '@/memes-calendar';

export const EPOCH_1_AIRDROP_POLICY = 'EPOCH_1';
export const NETWORK_MUSEUM_AIRDROP_POLICY = 'NETWORK_MUSEUM';

export const NETWORK_MUSEUM_ALLOCATION = {
  address: '0xbECfa2bA5a782D11E1a0e821E8F2e30b6684178c',
  count: 1
} as const;

export function airdropPolicyForMint(mintNumber: number) {
  return getMintTimelineDetails(mintNumber).epochNumber >= 2
    ? NETWORK_MUSEUM_AIRDROP_POLICY
    : EPOCH_1_AIRDROP_POLICY;
}
