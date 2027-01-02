import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { CustomApiCompliantException } from '@/exceptions';

function unavailable() {
  return new CustomApiCompliantException(
    503,
    'TDH is temporarily unavailable. Please try again shortly.',
    'TDH_UNAVAILABLE'
  );
}

/** The gateway returns unsigned whole TDH as decimal strings. */
export function chainTdhOrNull(value: unknown): number | null {
  if (
    typeof value !== 'string' ||
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    return null;
  }
  return Number(value);
}

export function chainTdh(value: unknown): number {
  const tdh = chainTdhOrNull(value);
  if (tdh === null) throw unavailable();
  return tdh;
}

interface WalletTdh {
  wallet: string;
  day: number;
  leaf: { wallet: string; walletTdh: string } | null;
}

/** These are wallet amounts. The identity total always comes from its level. */
export async function chainWalletTdhs(
  wallets: readonly string[],
  expectedDay?: number
) {
  const result: Record<string, number> = {};
  const unique = Array.from(new Set(wallets.map((w) => w.toLowerCase())));
  if (!unique.length) return result;
  let pin: { network: string; height: number } | undefined;
  let day = expectedDay;
  async function read(wallet: string) {
    const answer = await identityReadsGatewayClient.getTdh<WalletTdh>(
      { wallet },
      pin
    );
    if (
      !answer ||
      answer.read.height > answer.read.finalizedHeight ||
      answer.data.wallet?.toLowerCase() !== wallet ||
      !Number.isSafeInteger(answer.data.day) ||
      answer.data.day <= 0 ||
      (day !== undefined && day !== answer.data.day)
    )
      throw unavailable();
    const { leaf } = answer.data;
    if (leaf !== null && leaf?.wallet?.toLowerCase() !== wallet)
      throw unavailable();
    pin ??= { height: answer.read.height, network: answer.read.network };
    day ??= answer.data.day;
    result[wallet] = leaf === null ? 0 : chainTdh(leaf.walletTdh);
  }
  try {
    await read(unique[0]);
    for (let i = 1; i < unique.length; i += 6) {
      await Promise.all(unique.slice(i, i + 6).map(read));
    }
    return result;
  } catch {
    throw unavailable();
  }
}

/** Match the connected profile's finalized level. The breakdown is optional. */
export async function submissionTdh(address: string) {
  const wallet = address.toLowerCase();
  const identity = await identityReadsGatewayClient.getIdentityByWallet(wallet);
  if (!identity) return (await chainWalletTdhs([wallet]))[wallet];
  if (
    identity.mergedInto ||
    (identity.status && identity.status.toLowerCase() !== 'active') ||
    !identity.wallets.some((w) => w.toLowerCase() === wallet) ||
    !identity.level ||
    !Number.isSafeInteger(identity.level.tdhDay) ||
    identity.level.tdhDay < 1
  )
    throw unavailable();
  return chainTdh(identity.level.tdh);
}
