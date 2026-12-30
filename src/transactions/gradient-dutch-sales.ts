import { GRADIENT_CONTRACT } from '@/constants';
import type { Transaction } from '@/entities/ITransaction';
import type { SaleRepairTarget } from '@/transactions/seaport-sale-repair-targets';

const SELLER = '0xfd22004806a6846ea67ad883356be810f0428793';

// Ethereum Wyvern OrdersMatched price, reconciled with the buyer refund.
// https://github.com/6529-Collections/gradient/blob/805d75b3a455660b2401a87538deafbdcba1c8dd/deployments/first-transfers.csv
// Keep the exact settlement in wei. Persist the same eight decimals as the indexer.
function sale(
  tokenId: number,
  block: number,
  hash: string,
  buyer: string,
  incorrectPriceEth: number,
  priceWei: bigint
): SaleRepairTarget {
  const priceEth = Number((priceWei + BigInt(5e9)) / BigInt(1e10)) / 1e8;
  return {
    contract: GRADIENT_CONTRACT,
    hash,
    block,
    buyer,
    incorrectPriceEth,
    listings: [[tokenId, SELLER, priceEth]]
  };
}

export const GRADIENT_DUTCH_SALES: readonly SaleRepairTarget[] = [
  sale(
    84,
    13677582,
    '0x33bb99aacc36b9fc4efc4363203fe7475f48c2c39b2540ad69720fb8c39bf67d',
    '0x5fdb5fdb61bc2975f3be446c5ae9c5df490f55d2',
    2.62759847,
    BigInt('2622811074620997491')
  ),
  sale(
    16,
    13677812,
    '0xa4e52dd4d78d3d789fc49395e242755897bf76f9642e6c48b28ffa3c4ee90a4b',
    '0x1dbfbaebc6070f14ae8294ab01252b36d962bf4e',
    2.71606642,
    BigInt('2709994946224123974')
  ),
  sale(
    28,
    13684676,
    '0x442b9dc278b8abf04aedc7bd55660f368698c0d0e441600be83e82f4c479b15c',
    '0x319af5203839970ccb04d2eda95c427941c498ae',
    2.48701765,
    BigInt('2464568231191004998')
  ),
  sale(
    59,
    13686644,
    '0xf50890892b79064014e688ceaaa8df41c315646398e9b95f873dd326f83632e3',
    '0x5b952e34c04e44faf89ca38bca83d5a92d85a7e7',
    2.4292854,
    BigInt('2373377011817670231')
  ),
  sale(
    74,
    13687405,
    '0xfafb91d7a8fced9f876753b8c8daa778fa6aef7bcc8e1d1ce087c8530c69cc61',
    '0xe9243b443f7ae019f03210c09937bd9a92752d13',
    2.56695894,
    BigInt('2564941035076832280')
  ),
  sale(
    21,
    13687774,
    '0x539a7c2f7d9c1d31053fedf7a5575f14586bd80ceb91d8474137130eed5e4d78',
    '0xd40b63bf04a44e43fbfe5784bcf22acaab34a180',
    2.67725136,
    BigInt('2671279547230082812')
  ),
  sale(
    44,
    13698399,
    '0x6208a033cd9ef52cf93222391d96899ea41003757b7fae99f619a8b9794bdb78',
    '0xab2056903a7b62bac46f45a3d7a70ac799ca88cb',
    2.73430691,
    BigInt('2732940927194603054')
  ),
  sale(
    23,
    13702302,
    '0xc9409d8f0f7af5147928537939317cea9a2d83a799833f9ffe89d1a51e9fd72b',
    '0xae72c6a6fad9fa9d82d089e1ebf73b3043855425',
    2.59045283,
    BigInt('2587221183368840325')
  ),
  sale(
    54,
    13705058,
    '0xb01334bb771cd08dc81a2c85036117917b26250c6cecdd8b616627277e488840',
    '0xe3b41ae8785e4107cc69f988042ff4a66a367fac',
    2.25292309,
    BigInt('2243745246570334597')
  ),
  sale(
    56,
    13707758,
    '0x5af94100d9725e4e65ee144340a367b0348bf4f50e5f8ba4accab927bb4e6c02',
    '0x1dbfbaebc6070f14ae8294ab01252b36d962bf4e',
    2.57959163,
    BigInt('2575963396062560250')
  ),
  sale(
    45,
    13710147,
    '0x0a48dd273e1b1207fc3901a2516d5e86d470ac60c9c7800980a3cdf80d017527',
    '0xd33b0666505d374259ef0ec962a058b299d0ae3c',
    1.61797564,
    BigInt('1612393630988665283')
  ),
  sale(
    35,
    13710945,
    '0x58eb6a17b75e4ce39b5d329621a877d819430fe47c0bf05eca6a1f2c23aad2c5',
    '0xbbdd72fcce73c2626719be00259ddffef0d5673d',
    2.49211043,
    BigInt('1224169907307609399')
  ),
  sale(
    71,
    13712015,
    '0x8253b9db99ea6d784a4ff15f92820df8ad50de1fc016631fef31f9d457f9007e',
    '0xc839de0fed241607d50aa4107ae582443b906e4c',
    1.49928769,
    BigInt('1472802664512778619')
  )
];

// Re-indexing these exact transfers must not reintroduce the refunded part of tx.value.
export function applyGradientSettlements(rows: Transaction[]): void {
  for (const row of rows) {
    const target = GRADIENT_DUTCH_SALES.find(
      (entry) => entry.hash === row.transaction.toLowerCase()
    );
    if (!target) continue;
    const [id, seller, price] = target.listings[0];
    if (
      row.contract.toLowerCase() !== target.contract ||
      row.token_id !== id ||
      row.block !== target.block ||
      row.token_count !== 1 ||
      row.from_address.toLowerCase() !== seller ||
      row.to_address.toLowerCase() !== target.buyer
    ) {
      throw new Error(`Unexpected Gradient transfer for ${target.hash}`);
    }
    row.value = price;
    row.value_usd = price * row.eth_price_usd;
  }
}
