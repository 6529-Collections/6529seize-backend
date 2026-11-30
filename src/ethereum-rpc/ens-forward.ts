import { getEthereumRpcClient } from '@/ethereum-rpc/ethereum-rpc-client';
import { ethTools } from '@/eth-tools';
import { Time } from '@/time';
import * as mcache from 'memory-cache';

export async function getWalletFromEns(
  identity: string
): Promise<string | null> {
  const normalisedIdentity = identity.toLowerCase();
  if (!normalisedIdentity.endsWith('.eth')) {
    return null;
  }
  const key = `ens2wallet-${normalisedIdentity}`;

  // An unresolved name is cached as '', so only a missing entry is a miss.
  const cacheHit: unknown = mcache.get(key);
  if (typeof cacheHit === 'string') {
    return toWallet(cacheHit);
  }
  const rpcResponse = await getEthereumRpcClient()
    .resolveName(identity)
    .then((response) => response?.toLowerCase() ?? ``);
  mcache.put(key, rpcResponse, Time.minutes(1).toMillis());
  return toWallet(rpcResponse);
}

function toWallet(resolved: string): string | null {
  return ethTools.isEthAddress(resolved) ? resolved : null;
}
