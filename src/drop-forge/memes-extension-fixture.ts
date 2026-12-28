import { AbiCoder, getAddress, keccak256 } from 'ethers';
import { MEMES_CONTRACT } from '@/constants';
import type { LaunchSource } from './drop-forge.plan';
import type { FinalAllocation } from './memes-extension-subscriptions';
import type { ReleaseConfig } from './memes-extension-plan';
import { MEME_EMMA_PHASES } from './drop-forge.emma-phases';

export const names = [...MEME_EMMA_PHASES, 'Public'];
export const wallet = (i: number) =>
  getAddress(
    '0x' +
      keccak256(
        AbiCoder.defaultAbiCoder().encode(
          ['string', 'uint256'],
          ['subscriber', i]
        )
      ).slice(-40)
  );

export function syntheticRelease() {
  const config: ReleaseConfig = {
    token: 592,
    extension: wallet(700),
    verifier: wallet(701),
    museum: wallet(702),
    museumCopies: 1,
    research: wallet(703),
    network: wallet(704),
    creator: wallet(705),
    creatorShare: 25000,
    batchSize: 100
  };
  const source: LaunchSource = {
    metadata: 'a'.repeat(43),
    edition: 333,
    rows: [],
    subscriptions: []
  };
  const final: FinalAllocation[] = [];
  function add(i: number, destination: number, amount: number) {
    const phase = names[i];
    const position = final.length + 1;
    const account = wallet(destination);
    final.push({
      id: position,
      contract: MEMES_CONTRACT,
      token_id: config.token,
      phase,
      phase_position: position,
      airdrop_address: account,
      subscribed_count: amount,
      redeemed_count: 0,
      consolidation_key: 'synthetic-' + position,
      balance: 1
    });
    source.subscriptions!.push({ phase, wallet: account, amount });
    const existing = source.rows.find(
      (r) => r.wallet === account && r.phase === phase
    );
    const seats = phase === 'Public' ? 1 : amount;
    if (existing) {
      existing.count_airdrop += seats;
      existing.count += seats;
    } else
      source.rows.push({
        phase,
        wallet: account,
        count: seats,
        count_airdrop: seats,
        count_allowlist: 0
      });
  }
  for (let i = 0; i < 101; i++) add(0, 1000 + i, 1);
  add(0, 1000, 1);
  add(1, 1200, 1);
  add(2, 1400, 1);
  add(3, 1600, 2);
  for (let i = 0; i < 3; i++)
    for (const destination of [500 + i, 5, 6])
      source.rows.push({
        phase: names[i],
        wallet: wallet(destination),
        count: 2,
        count_airdrop: 0,
        count_allowlist: 2
      });
  source.rows.push({
    phase: 'Airdrop - Artist',
    wallet: config.creator,
    count: 20,
    count_airdrop: 20,
    count_allowlist: 0
  });
  return { source, final, config };
}
