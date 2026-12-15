import { parseUnits } from 'ethers';
import {
  MANIFOLD_LAZY_CLAIM_CONTRACT,
  MEMES_CONTRACT,
  MEMES_DEPLOYER
} from '@/constants';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import type { LaunchAction } from '@/drop-forge/drop-forge.types';

// Contract bindings and gas limits change through code review, never secret overrides.
export const DROP_FORGE_CONFIRMATIONS = 12;
const INITIALIZATION_AND_AIRDROP_CONFIRMATIONS = 6;

export function launchActionConfirmations(
  kind: LaunchAction['kind'],
  confirmations = DROP_FORGE_CONFIRMATIONS
): number {
  return kind === 'INITIALIZE' || kind === 'AIRDROP'
    ? Math.min(confirmations, INITIALIZATION_AND_AIRDROP_CONFIRMATIONS)
    : confirmations;
}

export function manualClaimConfirmations(
  method: string | undefined,
  confirmations = DROP_FORGE_CONFIRMATIONS
): number {
  if (method === 'initializeClaim')
    return launchActionConfirmations('INITIALIZE', confirmations);
  if (method === 'airdrop')
    return launchActionConfirmations('AIRDROP', confirmations);
  return confirmations;
}

const policies = {
  prod: { chainId: 1, creator: MEMES_CONTRACT },
  staging: {
    chainId: 11155111,
    creator: '0xb84170c1073c7292ed108c3f0d1d2a1f304caa2c'
  }
} as const;
export function findDropForgePolicy() {
  const stage = process.env.DROP_FORGE_STAGE;
  if (stage !== 'prod' && stage !== 'staging') return null;
  return {
    ...policies[stage],
    proxy: MANIFOLD_LAZY_CLAIM_CONTRACT,
    receiver: MEMES_DEPLOYER,
    confirmations: DROP_FORGE_CONFIRMATIONS,
    maxFee: parseUnits('100', 'gwei'),
    maxGas: BigInt('5000000'),
    maxCost: BigInt('100000000000000000')
  };
}
export function getDropForgePolicy() {
  const policy = findDropForgePolicy();
  if (!policy)
    throw new LaunchSafetyError(
      'Drop Forge deployment stage is missing or unsupported'
    );
  return policy;
}
