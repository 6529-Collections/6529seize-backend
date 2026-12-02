import { equalIgnoreCase } from '@/strings';

type SeaportNftItem = {
  readonly contract: string;
  readonly tokenId: string;
  readonly amount: bigint;
};

export type SeaportMatchedOrder = {
  readonly offerer: string;
  readonly offerNfts: readonly SeaportNftItem[];
  readonly considerationNfts: readonly SeaportNftItem[];
  readonly currencySplits: readonly { readonly amount: bigint }[];
  readonly currency: { itemType: number; token: string } | null;
  readonly offerCurrencyTotal: bigint;
  readonly considerationCurrencyTotal: bigint;
};

export type MergedMatchedOrders<O extends SeaportMatchedOrder> = {
  offerNfts: Array<O['offerNfts'][number]>;
  considerationNfts: Array<O['considerationNfts'][number]>;
  currencySplits: Array<O['currencySplits'][number]>;
  currency: { itemType: number; token: string } | null;
  offerCurrencyTotal: bigint;
  considerationCurrencyTotal: bigint;
  /** True when an order referencing this card was left out of the price. */
  leftOutOrders: boolean;
};

type Share<O> = {
  readonly order: O;
  readonly numerator: bigint;
  readonly denominator: bigint;
};

const ZERO = BigInt(0);
const ONE = BigInt(1);

function nftSide(
  order: SeaportMatchedOrder,
  isThisToken: (item: SeaportNftItem) => boolean
): readonly SeaportNftItem[] {
  return order.offerNfts.some(isThisToken)
    ? order.offerNfts
    : order.considerationNfts;
}

function sumUnits(items: readonly SeaportNftItem[]): bigint {
  return items.reduce((acc, item) => acc + item.amount, ZERO);
}

function carriesCurrency(order: SeaportMatchedOrder): boolean {
  return (
    order.offerCurrencyTotal > ZERO || order.considerationCurrencyTotal > ZERO
  );
}

function pricingShares<O extends SeaportMatchedOrder>(
  chosen: O,
  orders: readonly O[],
  isThisToken: (item: SeaportNftItem) => boolean,
  parties: readonly string[]
): Share<O>[] {
  const tokenUnits = (order: O) =>
    sumUnits(nftSide(order, isThisToken).filter(isThisToken));

  // The row's own orders: the chosen one and those its seller or buyer made.
  // Other sellers' listings of the same card price their own rows.
  const tied = [
    chosen,
    ...orders.filter(
      (order) =>
        order !== chosen &&
        parties.some((party) => equalIgnoreCase(order.offerer, party))
    )
  ];

  // One row holds all units the seller moved to the buyer, which may come
  // from several of the seller's listings of this card.
  const sellerUnits = sumUnits(
    tied
      .filter((order) => equalIgnoreCase(order.offerer, parties[0]))
      .flatMap((order) => order.offerNfts.filter(isThisToken))
  );
  const rowUnits = sellerUnits > ZERO ? sellerUnits : tokenUnits(chosen);

  // Single-card orders for no more than this row's units describe its price
  // in full: the seller's listings and the buyer's order for just those, or a
  // bid and the seller's order that accepts it. A buyer's order for more
  // units also pays other sellers.
  const exact = tied.filter((order) => {
    const items = [...order.offerNfts, ...order.considerationNfts];
    return (
      items.length > 0 &&
      items.every(isThisToken) &&
      tokenUnits(order) <= rowUnits
    );
  });
  if (exact.some(carriesCurrency)) {
    return exact.map((order) => ({ order, numerator: ONE, denominator: ONE }));
  }

  // Otherwise each order also pays for other cards or units, so only this
  // row's share of its units counts. The chosen order (a bundle listing, say)
  // is preferred over the buyer's order for the whole purchase.
  const shareOf = (order: O): Share<O> => ({
    order,
    numerator: order === chosen ? tokenUnits(chosen) : rowUnits,
    denominator: sumUnits(nftSide(order, isThisToken))
  });
  if (carriesCurrency(chosen)) {
    return [shareOf(chosen)];
  }
  return tied.filter(carriesCurrency).map(shareOf);
}

/**
 * Merges the orders of one Seaport `OrdersMatched` group that price one
 * transfer row (`parties` are its from and to addresses).
 *
 * A bulk buy made through `matchAdvancedOrders` emits one `OrderFulfilled`
 * per listing and one for the buyer's own order, whose offer currency pays
 * for every card in the purchase. Merging every order that references a card
 * would price each row at the whole purchase, or at all listings of the same
 * card. Only the chosen order and orders made by the row's seller or buyer
 * count. The row's units are the seller's units of this card across their
 * orders; single-card orders for no more than those units are used in full
 * when one of them carries currency, and otherwise only the row's share of
 * units counts. `leftOutOrders` tells callers that the group also paid for
 * other rows of this card, so buyer-wide outflows must not stand in for it.
 *
 * Returned NFT items are this card's only, so callers must not prorate again.
 * Callers pass only orders that reference this card, and `chosen` is always
 * among them, so another card's order never contributes and the row's units
 * are never zero.
 */
export function mergeMatchedOrdersForToken<O extends SeaportMatchedOrder>({
  chosen,
  orders,
  isThisToken,
  parties
}: {
  chosen: O;
  orders: readonly O[];
  isThisToken: (item: SeaportNftItem) => boolean;
  parties: readonly string[];
}): MergedMatchedOrders<O> {
  const merged: MergedMatchedOrders<O> = {
    offerNfts: [],
    considerationNfts: [],
    currencySplits: [],
    currency: chosen.currency,
    offerCurrencyTotal: ZERO,
    considerationCurrencyTotal: ZERO,
    leftOutOrders: false
  };
  const shares = pricingShares(chosen, orders, isThisToken, parties);
  merged.leftOutOrders = orders.some(
    (order) => !shares.some((share) => share.order === order)
  );
  for (const { order, numerator, denominator } of shares) {
    if (denominator === ZERO) continue;
    const scale = (amount: bigint) => (amount * numerator) / denominator;
    merged.offerNfts.push(...order.offerNfts.filter(isThisToken));
    merged.considerationNfts.push(
      ...order.considerationNfts.filter(isThisToken)
    );
    merged.currency ??= order.currency;
    merged.currencySplits.push(
      ...order.currencySplits.map((split) => ({
        ...split,
        amount: scale(split.amount)
      }))
    );
    merged.offerCurrencyTotal += scale(order.offerCurrencyTotal);
    merged.considerationCurrencyTotal += scale(
      order.considerationCurrencyTotal
    );
  }
  return merged;
}
