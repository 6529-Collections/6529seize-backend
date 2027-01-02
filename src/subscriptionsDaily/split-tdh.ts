import {
  chainGatewayClient,
  type ChainGatewayClient
} from '@/chain-gateway/chain-gateway.client';
import { dailyManifest } from '@/identity-chain-mirror/daily-tdh';
import { chainTdh } from '@/identity-chain-mirror/chain-tdh';
import { consolidationKeyOf } from '@/identity-chain-mirror/identity-plan';

// Compare the actual successor profiles at one finalized height. A changed
// grouping or a lagging answer defers the move before any balance is touched.
export async function splitTdh(
  keys: readonly string[],
  gateway: Pick<
    ChainGatewayClient,
    'getTdh' | 'getIdentityByWallet'
  > = chainGatewayClient
) {
  const totals = new Map<string, number>();
  if (!keys.length) return totals;
  const { read, data } = await dailyManifest(gateway);
  const pin = { network: read.network, height: read.height };
  const load = async (key: string) => {
    const [wallet] = key.split('-');
    const identity = await gateway.getIdentityByWallet(wallet, pin);
    if (identity) {
      if (
        identity.level?.tdhDay !== data.day ||
        consolidationKeyOf(identity.wallets) !== key
      )
        throw new Error(
          'Subscription profile changed or has no current chain TDH'
        );
      totals.set(key, chainTdh(identity.level.tdh));
      return;
    }
    if (key !== wallet || !data.listsHeld)
      throw new Error('Unresolved subscription group');
    const result = await gateway.getTdh<{
      wallet: string;
      day: number;
      leaf: { wallet: string; walletTdh: string } | null;
    }>({ wallet }, pin);
    if (
      !result ||
      result.read.height !== read.height ||
      result.read.root !== read.root ||
      result.read.network !== read.network ||
      result.data.day !== data.day ||
      result.data.wallet !== wallet ||
      (result.data.leaf !== null && result.data.leaf?.wallet !== wallet)
    )
      throw new Error('Unresolved subscription wallet');
    totals.set(
      key,
      result.data.leaf === null ? 0 : chainTdh(result.data.leaf.walletTdh)
    );
  };
  for (let i = 0; i < keys.length; i += 8)
    await Promise.all(keys.slice(i, i + 8).map(load));
  return totals;
}
