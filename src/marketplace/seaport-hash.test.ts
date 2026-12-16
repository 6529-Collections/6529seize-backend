import fc from 'fast-check';
import { TypedDataEncoder } from 'ethers';
import { SeaportOrderComponents } from '@/marketplace/provider.types';
import { SEAPORT_ORDER_TYPES } from '@/marketplace/seaport.schema';
import {
  SEAPORT_DOMAIN,
  seaportOrderDigest,
  seaportOrderHash
} from '@/marketplace/seaport.hash';

const hexDigit = fc.constantFrom(...'0123456789abcdef'.split(''));
const hex = (length: number) =>
  fc
    .array(hexDigit, { minLength: length, maxLength: length })
    .map((digits) => `0x${digits.join('')}`);
const uint = fc
  .bigInt({ min: BigInt(0), max: BigInt(`0x${'f'.repeat(64)}`) })
  .map(String);
const offerItem = fc.record({
  itemType: fc.integer({ min: 0, max: 5 }),
  token: hex(40),
  identifierOrCriteria: uint,
  startAmount: uint,
  endAmount: uint
});
const considerationItem = fc.record({
  itemType: fc.integer({ min: 0, max: 5 }),
  token: hex(40),
  identifierOrCriteria: uint,
  startAmount: uint,
  endAmount: uint,
  recipient: hex(40)
});
const components: fc.Arbitrary<SeaportOrderComponents> = fc.record({
  offerer: hex(40),
  zone: hex(40),
  offer: fc.array(offerItem, { minLength: 1, maxLength: 3 }),
  consideration: fc.array(considerationItem, { minLength: 1, maxLength: 4 }),
  orderType: fc.integer({ min: 0, max: 3 }),
  startTime: uint,
  endTime: uint,
  zoneHash: hex(64),
  salt: uint,
  conduitKey: hex(64),
  counter: uint
});

describe('seaport order hashing', () => {
  it('matches the ethers order hash and signed digest', () => {
    fc.assert(
      fc.property(components, (order) => {
        const hash = seaportOrderHash(order);
        expect(hash).toBe(
          TypedDataEncoder.hashStruct('OrderComponents', SEAPORT_ORDER_TYPES, {
            ...order
          })
        );
        expect(seaportOrderDigest(hash)).toBe(
          TypedDataEncoder.hash(SEAPORT_DOMAIN, SEAPORT_ORDER_TYPES, order)
        );
      }),
      { numRuns: 50 }
    );
  });

  it('hashes the current values of an order, not a remembered earlier value', () => {
    fc.assert(
      fc.property(components, uint, (order, salt) => {
        const first = seaportOrderHash(order);
        expect(seaportOrderHash(order)).toBe(first);
        const changed = { ...order, salt };
        expect(seaportOrderHash(changed)).toBe(
          TypedDataEncoder.hashStruct(
            'OrderComponents',
            SEAPORT_ORDER_TYPES,
            changed
          )
        );
      }),
      { numRuns: 50 }
    );
  });

  it('keeps answering correctly after more orders than it remembers', () => {
    const orders = fc.sample(components, 300);
    const hashes = orders.map((order) => seaportOrderHash(order));
    orders.forEach((order, index) =>
      expect(seaportOrderHash(order)).toBe(hashes[index])
    );
    expect(seaportOrderHash(orders[0])).toBe(
      TypedDataEncoder.hashStruct('OrderComponents', SEAPORT_ORDER_TYPES, {
        ...orders[0]
      })
    );
  });
});
