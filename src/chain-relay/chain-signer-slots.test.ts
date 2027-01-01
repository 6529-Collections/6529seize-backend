import fc from 'fast-check';
import {
  chainRoleOf,
  MAX_JOIN_COSIGNERS,
  ROLE_COSIGNER,
  ROLE_JOINER,
  ROLE_SIGNER,
  signerPlace,
  signerSlot
} from './chain-signer-slots';

describe('signer slots', () => {
  it('stores entry 0 and the joining wallet under their own roles', () => {
    expect(signerSlot(ROLE_SIGNER)).toBe(0);
    expect(signerSlot(ROLE_JOINER)).toBe(4);
    expect(signerPlace(0)).toEqual({ role: 0, index: 0 });
    expect(signerPlace(4)).toEqual({ role: 4, index: 0 });
  });

  it('maps every chain role and co-signer index to one slot and back', () => {
    const places = fc.oneof(
      fc.constantFrom(
        { role: ROLE_SIGNER, index: 0 },
        { role: ROLE_JOINER, index: 0 }
      ),
      fc
        .integer({ min: 0, max: MAX_JOIN_COSIGNERS - 1 })
        .map((index) => ({ role: ROLE_COSIGNER, index }))
    );
    fc.assert(
      fc.property(places, (place) => {
        const slot = signerSlot(place.role, place.index);
        expect(signerPlace(slot)).toEqual(place);
        expect(chainRoleOf(slot)).toBe(place.role);
      })
    );
  });

  it("orders the slots as the chain orders a join's signatures", () => {
    const slots = [
      signerSlot(ROLE_SIGNER),
      signerSlot(ROLE_JOINER),
      ...Array.from({ length: MAX_JOIN_COSIGNERS }, (_, j) =>
        signerSlot(ROLE_COSIGNER, j)
      )
    ];
    expect(new Set(slots).size).toBe(slots.length);
    expect([...slots].sort((a, b) => a - b)).toEqual(slots);
    expect(slots.map(chainRoleOf)).toEqual([
      0,
      4,
      ...Array<number>(MAX_JOIN_COSIGNERS).fill(2)
    ]);
  });

  it('gives no slot to another role or a co-signer past the limit', () => {
    for (const role of [1, 3, 5, 6, 100]) {
      expect(() => signerSlot(role)).toThrow();
    }
    for (const index of [-1, 0.5, MAX_JOIN_COSIGNERS]) {
      expect(() => signerSlot(ROLE_COSIGNER, index)).toThrow();
    }
    expect(() => signerSlot(ROLE_SIGNER, 1)).toThrow();
    fc.assert(
      fc.property(fc.integer({ min: -1_000, max: 1_000 }), (slot) => {
        const known =
          slot === 0 ||
          slot === 4 ||
          (slot >= 100 && slot < 100 + MAX_JOIN_COSIGNERS);
        if (known) {
          expect(
            signerSlot(signerPlace(slot).role, signerPlace(slot).index)
          ).toBe(slot);
        } else {
          expect(() => signerPlace(slot)).toThrow();
        }
      })
    );
  });
});
