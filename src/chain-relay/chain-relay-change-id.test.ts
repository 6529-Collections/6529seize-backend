import { joinChangeId, objectId } from './chain-relay.service';

describe('objectId', () => {
  it("is the chain's id of a transaction's object, as the chain's test vectors give it", () => {
    // The principal an IDENTITY_CREATE (0x0101) makes, its object at index 0.
    expect(
      objectId(
        '0x04ce3363470ce73404b2fb6e9eaef65c775218112a317871dd1ea2a7a291f325',
        0,
        0x0101
      )
    ).toBe(
      '0x523260c6199e5d8ac92ff602c80887209a130a8ece0d3a4f551e6e140e6cf752'
    );
  });

  it("gives a join's pending change the id of IDENTITY_JOIN's object at index 0", () => {
    const txId = '0x' + 'ab'.repeat(32);
    expect(joinChangeId(txId)).toBe(objectId(txId, 0, 0x010f));
    expect(joinChangeId(txId)).not.toBe(objectId(txId, 1, 0x010f));
  });
});
