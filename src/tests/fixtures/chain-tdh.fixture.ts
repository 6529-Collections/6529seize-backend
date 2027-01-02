import { CHAIN_TDH_DAY } from '@/constants';
export const chainDaySeed = {
  table: CHAIN_TDH_DAY,
  rows: [
    {
      id: 1,
      day: 20819,
      cutoff_block: 100,
      network: 'network',
      height: 9,
      state_root: 'root',
      wallet_root: 'wallet',
      token_root: 'token',
      membership_height: 5,
      membership_head: 'head',
      total_tdh: 500,
      wallet_count: 2,
      token_count: 2
    }
  ]
};
