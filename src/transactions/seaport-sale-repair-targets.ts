import { MEMES_CONTRACT } from '@/constants';

export interface SaleRepairTarget {
  readonly contract: string;
  readonly hash: string;
  readonly block: number;
  readonly buyer: string;
  readonly incorrectPriceEth: number;
  readonly listings: readonly (readonly [
    tokenId: number,
    seller: string,
    priceEth: number
  ])[];
}

// Each listing price is its native consideration from OrderFulfilled,
// verified against the ERC-1155 transfer and rounded to the indexer's
// eight decimal places. The two transaction hashes identify the source receipts.
export const SEAPORT_SALE_REPAIR_TARGETS: readonly SaleRepairTarget[] = [
  {
    contract: MEMES_CONTRACT.toLowerCase(),
    hash: '0xc035fa4d762759025c8ec53b4700a570ca403d9ce0efcf264024a078c46fdcb4',
    block: 26530738,
    buyer: '0xc7b72bb1acdce3eb45f9b38f43cd31e4927c725b',
    incorrectPriceEth: 2.877079,
    listings: [
      [48, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0399],
      [49, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0419],
      [51, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0399],
      [52, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.045],
      [53, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0489],
      [54, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0391],
      [55, '0xaf801d0210fe028a04496c4b3820ddf8d0b5bdc6', 0.039],
      [56, '0xc3119d881cb1141cce6d36c8b2940e53d02cfd2f', 0.0353],
      [57, '0xb547f7b9773839cff1eadd14f99928213346b101', 0.05],
      [58, '0x81974c1a09e53c5129c6e4f74e547fda0adf4d2d', 0.05],
      [60, '0x829a5a377654ac73d5947ed40680bce08a6010b7', 0.037],
      [61, '0x0a7669015fef82f5136c9a2e44e1ecbd2a5aec19', 0.0425],
      [62, '0xd981a38d80de1c1528349b841833d3a9a745cb37', 0.055],
      [64, '0xbb78a151673fac1a0a2162abc7bee3a39b3767b5', 0.03899],
      [65, '0x8d114e960d14c8e995b2dd32b7c5ba74f40a9162', 0.0338],
      [66, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.2439],
      [67, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0598],
      [68, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.03899],
      [69, '0x43af50aac16c87bc7631d8ceaf66a9874decabeb', 0.467],
      [70, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0449],
      [71, '0x0a7669015fef82f5136c9a2e44e1ecbd2a5aec19', 0.05],
      [73, '0xa8879c580a54f190ed53b43d30de269097ad7543', 0.169],
      [74, '0x0a7669015fef82f5136c9a2e44e1ecbd2a5aec19', 0.07],
      [75, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0448],
      [76, '0x670a79e574e4f522f4640fb21028bea78f8f7590', 0.045],
      [77, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.049],
      [78, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0466],
      [79, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.045],
      [80, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0706],
      [82, '0x8623a32af48544b055fb6ae64f33eb43edf091ff', 0.4113],
      [83, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.039999],
      [84, '0x81974c1a09e53c5129c6e4f74e547fda0adf4d2d', 0.12],
      [85, '0xec060105b57f8b0e9c01a5ef08906ea99f43220a', 0.0499],
      [86, '0x0cbe1fba05102c34365a742af159efc5a93d1a68', 0.175]
    ]
  },
  {
    contract: MEMES_CONTRACT.toLowerCase(),
    hash: '0x2a40ad8aa65cefd189dcf143ee4de4c0b38775d5ef8481347b70b89e8b029710',
    block: 25977606,
    buyer: '0x6daa633c23615a29471deafae351727867e7dad1',
    incorrectPriceEth: 0.0720689,
    listings: [
      [55, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0179489],
      [56, '0x1bce0701f553594189bbeed07a230bf88a74e7a8', 0.01755],
      [60, '0x478818924d4eb945df38ac4d64f291b0edfebe9a', 0.0169],
      [73, '0x7d0d4312ade311c9d2cfb220cd25a12eb186b764', 0.01967]
    ]
  }
];
