import {
  ChainIdentityView,
  consolidationKeyOf,
  CurrentIdentityState,
  IdentityRowState,
  membershipChangeOf,
  planIdentity,
  principalProfileId,
  ProfileRowState
} from './identity-plan';
import { EMPTY_PROFILE_DOC_FIELDS } from './profile-doc';

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const A = W(1);
const B = W(2);
const C = W(3);
const U = '00000000-0000-4000-8000-0000000a11ce';
const V = '00000000-0000-4000-8000-000000000005';
const P = '0x' + 'ab'.repeat(32);

function row(
  key: string,
  profileId: string | null,
  other: Partial<IdentityRowState> = {}
): IdentityRowState {
  return {
    consolidation_key: key,
    profile_id: profileId,
    primary_address: key.split('-')[0],
    handle: null,
    normalised_handle: null,
    tdh: 0,
    rep: 0,
    cic: 0,
    level_raw: 0,
    pfp: null,
    banner1: null,
    banner2: null,
    classification: null,
    sub_classification: null,
    xtdh: 0,
    produced_xtdh: 0,
    granted_xtdh: 0,
    xtdh_rate: 0,
    basetdh_rate: 0,
    ...other
  };
}

function profile(
  externalId: string,
  handle: string,
  other: Partial<ProfileRowState> = {}
): ProfileRowState {
  return {
    external_id: externalId,
    handle,
    normalised_handle: handle.toLowerCase(),
    primary_wallet: A,
    pfp_url: null,
    banner_1: null,
    banner_2: null,
    website: null,
    classification: null,
    sub_classification: null,
    ...other
  };
}

function chain(other: Partial<ChainIdentityView> = {}): ChainIdentityView {
  return {
    principalId: P,
    profileId: U,
    handle: 'Alice',
    wallets: [A, B],
    primary: A,
    doc: {
      ...EMPTY_PROFILE_DOC_FIELDS,
      pfp: 'ipfs://pfp',
      website: 'https://example.org',
      classification: 'PSEUDONYM'
    },
    rep: 30,
    cic: 4,
    levelRaw: 1234,
    ...other
  };
}

const AB = consolidationKeyOf([A, B]);

function state(
  other: Partial<CurrentIdentityState> = {}
): CurrentIdentityState {
  return {
    rows: [row(AB, U, { tdh: 1000, xtdh: 5, handle: 'Alice' })],
    walletsByKey: { [AB]: [A, B] },
    profile: profile(U, 'Alice'),
    handleHolder: null,
    placeholderTaken: false,
    ...other
  };
}

describe('planIdentity', () => {
  it('updates an imported identity in place at switch-on', () => {
    const plan = planIdentity(chain(), state());
    expect(plan.deleteKeys).toEqual([]);
    expect(plan.soloRows).toEqual([]);
    expect(plan.identity).toEqual(
      expect.objectContaining({
        consolidation_key: AB,
        profile_id: U,
        primary_address: A,
        handle: 'Alice',
        normalised_handle: 'alice',
        rep: 30,
        cic: 4,
        level_raw: 1234,
        tdh: 1000,
        xtdh: 5,
        pfp: 'ipfs://pfp',
        classification: 'PSEUDONYM'
      })
    );
    expect(plan.profile).toEqual(
      expect.objectContaining({
        insert: false,
        external_id: U,
        handle: 'Alice',
        website: 'https://example.org',
        // The update names the row it read.
        current_normalised_handle: 'alice'
      })
    );
    expect(plan.pairs).toEqual([{ wallet1: A, wallet2: B }]);
    expect(plan.addressKeys).toEqual([
      { address: A, consolidation_key: AB },
      { address: B, consolidation_key: AB }
    ]);
    expect(plan.statements).toEqual([]);
    expect(plan.releaseHandle).toBeNull();
    expect(plan.regroupedWallets).toEqual([]);
  });

  it('merges a joining wallet and its old row into the identity', () => {
    const plan = planIdentity(
      chain({ wallets: [C, A, B] }),
      state({
        rows: [
          row(AB, U, { tdh: 1000 }),
          row(C, V, { handle: `id-${C}`, tdh: 7 })
        ],
        walletsByKey: { [AB]: [A, B], [C]: [C] }
      })
    );
    const ABC = consolidationKeyOf([A, B, C]);
    expect(plan.deleteKeys).toEqual([AB, C].sort());
    expect(plan.identity.consolidation_key).toBe(ABC);
    expect(plan.identity.tdh).toBe(1000);
    expect(plan.soloRows).toEqual([]);
    expect(plan.pairs).toHaveLength(3);
    expect(plan.touchedWallets).toEqual([A, B, C]);
    expect(plan.regroupedWallets).toEqual([A, B, C]);
    expect(
      membershipChangeOf(
        plan,
        state({
          rows: [row(AB, U), row(C, V)],
          walletsByKey: { [AB]: [A, B], [C]: [C] }
        }),
        42
      )
    ).toEqual({
      height: 42,
      wallets: [A, B, C],
      keysBefore: { [A]: AB, [B]: AB, [C]: C },
      keysAfter: { [A]: ABC, [B]: ABC, [C]: ABC }
    });
  });

  it('makes no membership change when every key stays', () => {
    const current = state();
    expect(membershipChangeOf(planIdentity(chain(), current), current, 7)).toBe(
      null
    );
  });

  it('gives a removed wallet its own row without a profile', () => {
    const ABC = consolidationKeyOf([A, B, C]);
    const plan = planIdentity(
      chain(),
      state({
        rows: [row(ABC, U)],
        walletsByKey: { [ABC]: [A, B, C] }
      })
    );
    expect(plan.deleteKeys).toEqual([ABC]);
    expect(plan.soloRows).toEqual([
      expect.objectContaining({
        consolidation_key: C,
        profile_id: null,
        primary_address: C
      })
    ]);
    expect(plan.addressKeys).toContainEqual({
      address: C,
      consolidation_key: C
    });
    expect(plan.pairWallets).toEqual([A, B, C]);
    expect(plan.pairs).toEqual([{ wallet1: A, wallet2: B }]);
    expect(plan.touchedWallets).toEqual([A, B, C]);
    expect(plan.regroupedWallets).toEqual([A, B, C]);
    expect(
      membershipChangeOf(
        plan,
        state({ rows: [row(ABC, U)], walletsByKey: { [ABC]: [A, B, C] } }),
        42
      )
    ).toEqual({
      height: 42,
      wallets: [A, B, C],
      keysBefore: { [A]: ABC, [B]: ABC, [C]: ABC },
      keysAfter: { [A]: AB, [B]: AB, [C]: C }
    });
  });

  it('takes a handle from the profile that held it', () => {
    const plan = planIdentity(
      chain({ handle: 'bob' }),
      state({
        handleHolder: {
          external_id: V,
          normalised_handle: 'bob',
          releaseHandle: `id-${C}`
        }
      })
    );
    // Only the row that holds the handle is renamed.
    expect(plan.releaseHandle).toEqual({
      external_id: V,
      handle: `id-${C}`,
      current_normalised_handle: 'bob'
    });
    expect(plan.profile.handle).toBe('bob');
  });

  it('makes a profile with a placeholder handle for a new identity', () => {
    const plan = planIdentity(
      chain({ handle: null, wallets: [C], primary: C, doc: null }),
      {
        rows: [],
        walletsByKey: {},
        profile: null,
        handleHolder: null,
        placeholderTaken: false
      }
    );
    expect(plan.profile).toEqual(
      expect.objectContaining({
        insert: true,
        current_normalised_handle: null,
        handle: `id-${C}`,
        normalised_handle: `id-${C}`,
        primary_wallet: C,
        pfp_url: null,
        website: null
      })
    );
    expect(plan.identity.consolidation_key).toBe(C);
    expect(plan.identity.level_raw).toBe(1234);
    expect(plan.pairs).toEqual([]);
    expect(plan.statements).toEqual([]);
  });

  it('keeps a placeholder handle the profile already has', () => {
    const plan = planIdentity(
      chain({ handle: null }),
      state({ profile: profile(U, `id-${B}`) })
    );
    expect(plan.profile.handle).toBe(`id-${B}`);
  });

  it('keeps the profile columns when its document could not be read', () => {
    const plan = planIdentity(
      chain({ doc: undefined, levelRaw: null }),
      state({
        rows: [
          row(AB, U, { pfp: 'old-pfp', tdh: 100, xtdh: 2, level_raw: 777 })
        ],
        profile: profile(U, 'Alice', { website: 'old-site' })
      })
    );
    expect(plan.identity.pfp).toBe('old-pfp');
    expect(plan.profile.website).toBe('old-site');
    expect(plan.statements).toBeNull();
    // No level from the gateway: the row's own, not a mix of sources.
    expect(plan.identity.level_raw).toBe(777);
  });
});

describe('principalProfileId', () => {
  it("writes the principal id's first 16 bytes as a UUID", () => {
    const principal = '0x00112233445566778899aabbccddeeff' + 'ab'.repeat(16);
    expect(principalProfileId(principal)).toBe(
      '00112233-4455-6677-8899-aabbccddeeff'
    );
    expect(
      principalProfileId(principal.toUpperCase().replace('0X', '0x'))
    ).toBe('00112233-4455-6677-8899-aabbccddeeff');
    expect(() => principalProfileId('0x1234')).toThrow('Not a principal id');
  });

  it('takes rep and level from the chain only', () => {
    const plan = planIdentity(chain(), state());
    expect(plan.identity.rep).toBe(30);
    expect(plan.identity.level_raw).toBe(1234);
    // Without the chain's level, the row's own; a new row starts at 0.
    const noLevel = planIdentity(chain({ levelRaw: null }), state());
    expect(noLevel.identity.level_raw).toBe(0);
    const kept = planIdentity(
      chain({ levelRaw: null }),
      state({ rows: [row(AB, U, { level_raw: 1500 })] })
    );
    expect(kept.identity.level_raw).toBe(1500);
    expect(kept.identity.rep).toBe(30);
  });

  it("keeps another identity's row on its remaining wallets", () => {
    const D = W(4);
    const CD = consolidationKeyOf([C, D]);
    const plan = planIdentity(
      chain({ wallets: [A, B, C] }),
      state({
        rows: [
          row(AB, U, { tdh: 1000 }),
          row(CD, V, { tdh: 70, xtdh: 3, primary_address: C, handle: 'quinn' })
        ],
        walletsByKey: { [AB]: [A, B], [CD]: [C, D] }
      })
    );
    expect(plan.deleteKeys).toEqual([AB, CD].sort());
    expect(plan.rekeyedRows).toEqual([
      expect.objectContaining({
        consolidation_key: D,
        profile_id: V,
        primary_address: D,
        tdh: 70,
        xtdh: 3,
        handle: 'quinn'
      })
    ]);
    expect(plan.soloRows).toEqual([]);
    expect(plan.addressKeys).toContainEqual({
      address: D,
      consolidation_key: D
    });
    expect(plan.regroupedWallets).toEqual([A, B, C, D]);
    expect(plan.pairs).toHaveLength(3);
  });

  it('keeps the case of a handle the owner wrote', () => {
    expect(
      planIdentity(chain({ handle: 'alice' }), state()).profile.handle
    ).toBe('Alice');
    expect(
      planIdentity(
        chain({
          handle: 'bob',
          doc: { ...EMPTY_PROFILE_DOC_FIELDS, displayName: 'BoB' }
        }),
        state()
      ).profile.handle
    ).toBe('BoB');
    // A new case its owner writes on the chain wins over 6529.io's.
    expect(
      planIdentity(
        chain({
          handle: 'alice',
          doc: { ...EMPTY_PROFILE_DOC_FIELDS, displayName: 'ALICE' }
        }),
        state()
      ).profile.handle
    ).toBe('ALICE');
  });

  it('does not take a placeholder another profile holds', () => {
    const plan = planIdentity(
      chain({ handle: null, wallets: [C], primary: C }),
      {
        rows: [],
        walletsByKey: {},
        profile: null,
        handleHolder: null,
        placeholderTaken: true
      }
    );
    expect(plan.profile.handle).toBe(`id-${U}`);
  });
});
