import { buildTransaction } from '@/tests/test.transactions.helpers';
import {
  applyGradientSettlements,
  GRADIENT_DUTCH_SALES
} from '@/transactions/gradient-dutch-sales';

function rows() {
  return GRADIENT_DUTCH_SALES.map((target) => {
    const [id, seller] = target.listings[0];
    return {
      ...buildTransaction(
        seller,
        target.buyer,
        target.contract,
        id,
        1,
        target.incorrectPriceEth
      ),
      transaction: target.hash,
      block: target.block,
      eth_price_usd: 3100
    };
  });
}

it('uses all 13 Wyvern matches at the stored precision, without changing a resale', () => {
  const transfers = rows();
  const resale = {
    ...transfers[0],
    transaction: '0x' + '1'.repeat(64),
    value: 12
  };
  const before = { ...resale };
  applyGradientSettlements([...transfers, resale]);
  expect(resale).toEqual(before);
  expect(transfers.map((row) => [row.token_id, row.value])).toEqual([
    [84, 2.62281107],
    [16, 2.70999495],
    [28, 2.46456823],
    [59, 2.37337701],
    [74, 2.56494104],
    [21, 2.67127955],
    [44, 2.73294093],
    [23, 2.58722118],
    [54, 2.24374525],
    [56, 2.5759634],
    [45, 1.61239363],
    [35, 1.22416991],
    [71, 1.47280266]
  ]);
  for (const row of transfers) expect(row.value_usd).toBe(row.value * 3100);
});

it('rejects a mismatched transfer under a reviewed hash', () => {
  const [row] = rows();
  expect(() => applyGradientSettlements([{ ...row, token_id: 0 }])).toThrow(
    'Unexpected Gradient transfer'
  );
});
