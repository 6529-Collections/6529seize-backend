import {
  SeaportMatchedOrder,
  selectMatchedOrdersPricingToken
} from '@/seaport-matched-orders';
import fc from 'fast-check';

const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const isToken48 = (item: { contract: string; tokenId: string }) =>
  item.contract === CONTRACT && item.tokenId === '48';
const nft = (tokenId: number) => ({
  contract: CONTRACT,
  tokenId: `${tokenId}`
});

function order(
  name: string,
  offerTokens: number[],
  considerationTokens: number[],
  offerCurrency: bigint,
  considerationCurrency: bigint
): SeaportMatchedOrder & { name: string } {
  return {
    name,
    offerNfts: offerTokens.map(nft),
    considerationNfts: considerationTokens.map(nft),
    offerCurrencyTotal: offerCurrency,
    considerationCurrencyTotal: considerationCurrency
  };
}

const names = (orders: Array<{ name: string }>) => orders.map((o) => o.name);

describe('selectMatchedOrdersPricingToken', () => {
  it('leaves out the buyer order of a bulk buy', () => {
    const listing = order('listing', [48], [], BigInt(0), BigInt(399));
    const buyerOrder = order(
      'buyer',
      [],
      [48, 86, 62],
      BigInt(28771),
      BigInt(0)
    );

    expect(
      names(selectMatchedOrdersPricingToken([listing, buyerOrder], isToken48))
    ).toEqual(['listing']);
  });

  it('keeps both sides of a one-card match', () => {
    const listing = order('listing', [48], [], BigInt(0), BigInt(99));
    const buyerOrder = order('buyer', [], [48], BigInt(100), BigInt(0));

    expect(
      names(selectMatchedOrdersPricingToken([listing, buyerOrder], isToken48))
    ).toEqual(['listing', 'buyer']);
  });

  it('keeps every order when no single-card order carries currency', () => {
    const bundle = order('bundle', [48, 49], [], BigInt(0), BigInt(200));
    const buyerOrder = order('buyer', [], [48, 49], BigInt(200), BigInt(0));

    expect(
      names(selectMatchedOrdersPricingToken([bundle, buyerOrder], isToken48))
    ).toEqual(['bundle', 'buyer']);
  });

  it('never returns a multi-card order next to a priced single-card order', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            offer: fc.array(fc.constantFrom(48, 49, 50), { maxLength: 3 }),
            consideration: fc.array(fc.constantFrom(48, 49, 50), {
              maxLength: 3
            }),
            offerCurrency: fc.bigInt({ min: BigInt(0), max: BigInt(10) }),
            considerationCurrency: fc.bigInt({
              min: BigInt(0),
              max: BigInt(10)
            })
          }),
          { maxLength: 6 }
        ),
        (specs) => {
          const orders = specs.map((s, i) =>
            order(
              `o${i}`,
              s.offer,
              s.consideration,
              s.offerCurrency,
              s.considerationCurrency
            )
          );
          const selected = selectMatchedOrdersPricingToken(orders, isToken48);
          const singleTokenPriced = orders.some(
            (o) =>
              [...o.offerNfts, ...o.considerationNfts].length > 0 &&
              [...o.offerNfts, ...o.considerationNfts].every(isToken48) &&
              (o.offerCurrencyTotal > BigInt(0) ||
                o.considerationCurrencyTotal > BigInt(0))
          );
          if (singleTokenPriced) {
            expect(
              selected.every((o) =>
                [...o.offerNfts, ...o.considerationNfts].every(isToken48)
              )
            ).toBe(true);
          } else {
            expect(selected).toEqual(orders);
          }
        }
      )
    );
  });
});
