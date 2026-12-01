type SeaportNftItem = {
  readonly contract: string;
  readonly tokenId: string;
};

export type SeaportMatchedOrder = {
  readonly offerNfts: readonly SeaportNftItem[];
  readonly considerationNfts: readonly SeaportNftItem[];
  readonly offerCurrencyTotal: bigint;
  readonly considerationCurrencyTotal: bigint;
};

function pricesOnlyThisToken(
  order: SeaportMatchedOrder,
  isThisToken: (item: SeaportNftItem) => boolean
): boolean {
  const nftItems = [...order.offerNfts, ...order.considerationNfts];
  return nftItems.length > 0 && nftItems.every(isThisToken);
}

function carriesCurrency(order: SeaportMatchedOrder): boolean {
  return (
    order.offerCurrencyTotal > BigInt(0) ||
    order.considerationCurrencyTotal > BigInt(0)
  );
}

/**
 * Chooses which orders of one Seaport `OrdersMatched` group price a token.
 *
 * `orders` are the group's orders that reference the token. A bulk buy made
 * through `matchAdvancedOrders` emits one `OrderFulfilled` per listing and one
 * for the buyer's own order, whose offer currency pays for every token in the
 * purchase. Adding that order's currency to one token's listing would price
 * each token at the whole purchase.
 *
 * Only orders whose NFT items are all this token describe its price, so they
 * are used whenever one of them carries currency. Otherwise, as for a bundle
 * listing, every order is returned and the caller prorates by units.
 */
export function selectMatchedOrdersPricingToken<T extends SeaportMatchedOrder>(
  orders: readonly T[],
  isThisToken: (item: SeaportNftItem) => boolean
): T[] {
  const singleTokenOrders = orders.filter((order) =>
    pricesOnlyThisToken(order, isThisToken)
  );
  if (singleTokenOrders.some(carriesCurrency)) {
    return singleTokenOrders;
  }
  return orders.slice();
}
