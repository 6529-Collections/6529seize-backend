import {
  mergeMatchedOrdersForToken,
  SeaportMatchedOrder
} from '@/seaport-matched-orders';

const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const BUYER = '0x00000000000000000000000000000000000000b0';
const BUYER_2 = '0x00000000000000000000000000000000000000b2';
const SELLER_1 = '0x00000000000000000000000000000000000000a1';
const SELLER_2 = '0x00000000000000000000000000000000000000a2';
const SELLER_3 = '0x00000000000000000000000000000000000000a3';
const ROYALTIES = '0x00000000000000000000000000000000000000c0';
const MARKET_FEE = '0x00000000000000000000000000000000000000d0';

// Amounts in thousandths of an ETH keep the examples readable.
const milli = (n: number) => BigInt(n);

type Split = { amount: bigint; recipient: string };
type Order = SeaportMatchedOrder & {
  name: string;
  currencySplits: Split[];
};

const card = (tokenId: number, amount = 1) => ({
  contract: CONTRACT,
  tokenId: `${tokenId}`,
  amount: BigInt(amount)
});

function listing(
  name: string,
  seller: string,
  cards: number[],
  price: number,
  royalty = 0,
  units = 1
): Order {
  const splits: Split[] = [
    { amount: milli(price - royalty), recipient: seller }
  ];
  if (royalty) splits.push({ amount: milli(royalty), recipient: ROYALTIES });
  return {
    name,
    offerer: seller,
    offerNfts: cards.map((id) => card(id, units)),
    considerationNfts: [],
    currencySplits: splits,
    currency: { itemType: 0, token: '0x' },
    offerCurrencyTotal: BigInt(0),
    considerationCurrencyTotal: milli(price)
  };
}

function buyerOrder(
  name: string,
  buyer: string,
  cards: number[],
  paid: number,
  fees: Split[] = []
): Order {
  return {
    name,
    offerer: buyer,
    offerNfts: [],
    considerationNfts: cards.map((id) => card(id)),
    currencySplits: fees,
    currency: { itemType: 1, token: '0xweth' },
    offerCurrencyTotal: milli(paid),
    considerationCurrencyTotal: fees.reduce((a, f) => a + f.amount, BigInt(0))
  };
}

function price(
  chosen: Order,
  orders: Order[],
  tokenId: number,
  from: string,
  to: string
) {
  const merged = mergeMatchedOrdersForToken({
    chosen,
    orders,
    isThisToken: (i) => i.contract === CONTRACT && i.tokenId === `${tokenId}`,
    parties: [from, to]
  });
  const value =
    merged.offerCurrencyTotal > merged.considerationCurrencyTotal
      ? merged.offerCurrencyTotal
      : merged.considerationCurrencyTotal;
  const royalties = merged.currencySplits
    .filter((s) => s.recipient === ROYALTIES)
    .reduce((a, s) => a + s.amount, BigInt(0));
  return { value: Number(value), royalties: Number(royalties) };
}

describe('mergeMatchedOrdersForToken', () => {
  it('prices a card of a mixed bulk buy at its own listing', () => {
    const a = listing('a', SELLER_1, [48], 100, 10);
    const b = listing('b', SELLER_2, [86], 200);
    const buy = buyerOrder('buy', BUYER, [48, 86], 300);

    expect(price(a, [a, buy], 48, SELLER_1, BUYER)).toEqual({
      value: 100,
      royalties: 10
    });
    expect(price(b, [b, buy], 86, SELLER_2, BUYER)).toEqual({
      value: 200,
      royalties: 0
    });
  });

  it('prices the same card bought from several sellers in a mixed sweep per seller', () => {
    const a = listing('a', SELLER_1, [48], 100, 10);
    const b = listing('b', SELLER_2, [48], 200, 20);
    const c = listing('c', SELLER_3, [86], 50);
    const buy = buyerOrder('buy', BUYER, [48, 48, 86], 350);
    const ordersFor48 = [a, b, buy];

    expect(price(a, ordersFor48, 48, SELLER_1, BUYER)).toEqual({
      value: 100,
      royalties: 10
    });
    expect(price(b, ordersFor48, 48, SELLER_2, BUYER)).toEqual({
      value: 200,
      royalties: 20
    });
    expect(price(c, [c, buy], 86, SELLER_3, BUYER).value).toBe(50);
  });

  it('prices copies of one card bought from several sellers per seller', () => {
    const a = listing('a', SELLER_1, [48], 100, 10);
    const b = listing('b', SELLER_2, [48], 200, 20);
    const c = listing('c', SELLER_3, [48], 300, 30);
    const buy = buyerOrder('buy', BUYER, [48, 48, 48], 600);
    const orders = [a, b, c, buy];

    expect(price(a, orders, 48, SELLER_1, BUYER)).toEqual({
      value: 100,
      royalties: 10
    });
    expect(price(b, orders, 48, SELLER_2, BUYER)).toEqual({
      value: 200,
      royalties: 20
    });
    expect(price(c, orders, 48, SELLER_3, BUYER)).toEqual({
      value: 300,
      royalties: 30
    });
  });

  it('prices one row from all listings of the card by its seller', () => {
    const one = listing('one', SELLER_1, [48], 100, 10, 1);
    const two = listing('two', SELLER_1, [48], 400, 40, 2);
    const buy = buyerOrder('buy', BUYER, [48, 48, 48], 500);

    expect(price(one, [one, two, buy], 48, SELLER_1, BUYER)).toEqual({
      value: 500,
      royalties: 50
    });
  });

  it('prices listings of a card per seller when one seller has several', () => {
    const one = listing('one', SELLER_1, [48], 100, 10, 1);
    const two = listing('two', SELLER_1, [48], 400, 40, 2);
    const other = listing('other', SELLER_2, [48], 200, 20, 1);
    const buy = buyerOrder('buy', BUYER, [48, 48, 48, 48], 700);
    const orders = [one, two, other, buy];

    expect(price(one, orders, 48, SELLER_1, BUYER)).toEqual({
      value: 500,
      royalties: 50
    });
    expect(price(other, orders, 48, SELLER_2, BUYER)).toEqual({
      value: 200,
      royalties: 20
    });
  });

  it('reports orders it left out of the price', () => {
    const a = listing('a', SELLER_1, [48], 100);
    const b = listing('b', SELLER_2, [48], 200);
    const buy = buyerOrder('buy', BUYER, [48, 48], 300);
    const single = buyerOrder('single', BUYER, [48], 100);
    const merge = (orders: Order[]) =>
      mergeMatchedOrdersForToken({
        chosen: a,
        orders,
        isThisToken: (i) => i.tokenId === '48',
        parties: [SELLER_1, BUYER]
      }).leftOutOrders;

    expect(merge([a, b, buy])).toBe(true);
    expect(merge([a, single])).toBe(false);
  });

  it('prices a one-card match at what the buyer paid', () => {
    const a = listing('a', SELLER_1, [48], 99);
    const buy = buyerOrder('buy', BUYER, [48], 100);

    expect(price(a, [a, buy], 48, SELLER_1, BUYER).value).toBe(100);
  });

  it('prices an accepted bid at the gross bid, with its royalties', () => {
    const bid = buyerOrder('bid', BUYER, [48], 1000, [
      { amount: milli(25), recipient: MARKET_FEE },
      { amount: milli(50), recipient: ROYALTIES }
    ]);
    const accept = listing('accept', SELLER_1, [48], 925);

    expect(price(accept, [accept, bid], 48, SELLER_1, BUYER)).toEqual({
      value: 1000,
      royalties: 50
    });
  });

  it('prices several bids accepted at once per bid', () => {
    const accept = listing('accept', SELLER_1, [48, 49], 1350);
    const bid1 = buyerOrder('bid1', BUYER, [48], 1000, [
      { amount: milli(50), recipient: ROYALTIES }
    ]);
    const bid2 = buyerOrder('bid2', BUYER_2, [49], 500, [
      { amount: milli(25), recipient: ROYALTIES }
    ]);

    expect(price(accept, [accept, bid1], 48, SELLER_1, BUYER)).toEqual({
      value: 1000,
      royalties: 50
    });
    expect(price(accept, [accept, bid2], 49, SELLER_1, BUYER_2)).toEqual({
      value: 500,
      royalties: 25
    });
  });

  it('splits a bundle listing inside a sweep across the bundle only', () => {
    const bundle = listing('bundle', SELLER_1, [48, 49], 300, 30);
    const other = listing('other', SELLER_2, [86], 200);
    const buy = buyerOrder('buy', BUYER, [48, 49, 86], 500);

    expect(price(bundle, [bundle, buy], 48, SELLER_1, BUYER)).toEqual({
      value: 150,
      royalties: 15
    });
    expect(price(other, [other, buy], 86, SELLER_2, BUYER).value).toBe(200);
  });

  it('keeps only this card in the merged items', () => {
    const bundle = listing('bundle', SELLER_1, [48, 49], 300);
    const buy = buyerOrder('buy', BUYER, [48, 49], 300);

    const merged = mergeMatchedOrdersForToken({
      chosen: bundle,
      orders: [bundle, buy],
      isThisToken: (i) => i.tokenId === '48',
      parties: [SELLER_1, BUYER]
    });

    expect(
      [...merged.offerNfts, ...merged.considerationNfts].map((i) => i.tokenId)
    ).toEqual(['48']);
  });
});
