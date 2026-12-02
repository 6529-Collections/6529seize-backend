import fc from 'fast-check';
import { canonicalTokenId, ETH_ADDRESS_PATTERN } from './nft-identifiers';

const MAX_UINT256 =
  '115792089237316195423570985008687907853269984665640564039457584007913129639935';

describe('canonicalTokenId', () => {
  it.each([
    ['1', '1'],
    ['01', '1'],
    ['0001', '1'],
    ['0x1', '1'],
    ['0x01', '1'],
    ['0xff', '255'],
    ['0xFF', '255'],
    ['0', '0'],
    ['000', '0'],
    ['0x0', '0'],
    [MAX_UINT256, MAX_UINT256],
    [`0x${'f'.repeat(64)}`, MAX_UINT256]
  ])('reads %s as %s', (tokenId, canonical) => {
    expect(canonicalTokenId(tokenId)).toBe(canonical);
  });

  it.each([
    '',
    ' 1',
    '1 ',
    '-1',
    '1.0',
    '1e3',
    '0X1',
    '0x',
    'abc',
    '1:2',
    `0x${'f'.repeat(65)}`,
    '1'.repeat(79),
    // One above the uint256 maximum.
    '115792089237316195423570985008687907853269984665640564039457584007913129639936'
  ])('refuses %j', (tokenId) => {
    expect(canonicalTokenId(tokenId)).toBeNull();
  });

  it('gives decimal and hex spellings of a value one form', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: BigInt(0), max: BigInt(1) << BigInt(200) }),
        (value) => {
          const decimal = value.toString();
          const padded = `000${decimal}`;
          const hex = `0x${value.toString(16)}`;
          expect(canonicalTokenId(decimal)).toBe(decimal);
          expect(canonicalTokenId(padded)).toBe(decimal);
          expect(canonicalTokenId(hex)).toBe(decimal);
        }
      )
    );
  });
});

describe('ETH_ADDRESS_PATTERN', () => {
  it('accepts addresses in any casing and nothing else', () => {
    expect(ETH_ADDRESS_PATTERN.test(`0x${'aB'.repeat(20)}`)).toBe(true);
    expect(ETH_ADDRESS_PATTERN.test(`0x${'a'.repeat(39)}`)).toBe(false);
    expect(ETH_ADDRESS_PATTERN.test(`0x${'a'.repeat(41)}`)).toBe(false);
    expect(ETH_ADDRESS_PATTERN.test('memes.eth')).toBe(false);
    expect(ETH_ADDRESS_PATTERN.test(`0x${'a'.repeat(40)}:1`)).toBe(false);
  });
});
