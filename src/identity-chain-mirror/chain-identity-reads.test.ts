import {
  chainGatewayClient,
  ChainGatewayError,
  identityReadsGatewayClient
} from '@/chain-gateway/chain-gateway.client';
import { DbPoolName } from '@/db-query.options';
import {
  ChainHandle,
  ChainHandleClaim,
  ChainHandleRules,
  ChainIdentity
} from '@/chain-gateway/chain-gateway.types';
import { IdentityEntity } from '@/entities/IIdentity';
import { ProfileClassification } from '@/entities/IProfile';
import { CustomApiCompliantException } from '@/exceptions';
import { rawCidOf } from '@/identity-content/raw-cid';
import { loggerContext } from '@/logger-context';
import { Logger } from '@/logging';
import {
  chainIdentityReads,
  ChainIdentityReads,
  MIRROR_FRESH_MS
} from './chain-identity-reads';
import { FirstBinding } from './identity-chain-mirror.db';
import { principalProfileId } from './identity-plan';
import { ProfileIds } from './profile-ids';
import * as profileDocChecks from './profile-doc-checks';

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const P = '0x' + 'ab'.repeat(32);
const Q = '0x' + 'cd'.repeat(32);
const ALICE = '00000000-0000-4000-8000-0000000a11ce';
const OLD = '00000000-0000-4000-8000-000000000001';
/** Placeholder profiles' and other rows' ids: UUIDs, as 6529.io's are. */
const W7_PLACEHOLDER = '00000000-0000-4000-8000-0000000000a7';
const P_ANCHOR = '00000000-0000-4000-8000-0000000000a0';
const P_SURVIVOR = '00000000-0000-4000-8000-0000000000a5';
const UUID =
  /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function chainIdentity(other: Partial<ChainIdentity> = {}): ChainIdentity {
  return {
    principalId: P,
    kind: 'person',
    status: 'active',
    createdHeight: 3,
    handle: 'alice',
    anchor: W(2),
    primary: W(1),
    primarySource: 'anchor',
    wallets: [W(2), W(1)],
    profile: {
      docCid: '0x01551220' + '00'.repeat(32),
      version: 1,
      updatedHeight: 4
    },
    rep: { total: '500', raters: 3 },
    nic: { total: '-20', raters: 1 },
    level: {
      level: 8,
      raw: '4734',
      rep: '500',
      tdh: '3000',
      tdhDay: 25
    },
    mergedInto: null,
    // Imported: the gateway finds it by its legacy id too.
    legacyId: ALICE,
    ...other
  };
}

function row(other: Partial<IdentityEntity> = {}): IdentityEntity {
  return {
    consolidation_key: `${W(1)}-${W(2)}`,
    profile_id: ALICE,
    primary_address: W(1),
    handle: 'Alice',
    normalised_handle: 'alice',
    tdh: 3000,
    chain_tdh_day: 25,
    chainTdhDay: 25,
    rep: 1,
    cic: 1,
    level_raw: 1,
    pfp: 'old',
    banner1: null,
    banner2: null,
    classification: null,
    sub_classification: null,
    xtdh: 12.5,
    xtdh_rate: 0.5,
    basetdh_rate: 2,
    produced_xtdh: 4,
    granted_xtdh: 1,
    ...other
  };
}

/** The document is decoded from JSON, as a JSON upload would be. */
const DOC = Buffer.from(
  JSON.stringify({
    fields: {
      displayName: 'Alice',
      avatar: 'ipfs://pfp',
      banner1: '#111111',
      classification: 'ORGANIZATION',
      subClassification: 'Painter'
    }
  })
);

/** What the mirror's choice of a profile id reads (see ProfileIds). */
interface Choice {
  /**
   * The chain the gateway's membership answers are of (default: the chain
   * the gateway serves, `network`, else 'chain').
   */
  membershipNetwork?: string;
  /** Placeholder profiles no principal holds, by wallet. */
  placeholders?: Map<string, string>;
  /** The mirror's own first bindings, by wallet. */
  firstBindings?: Map<string, FirstBinding>;
  /** Whether those are exact, and how far the bindings have read. */
  bindings?: { exact: boolean; nextHeight: number | null };
  /** Legacy ids by principal, as the import's entries give them. */
  imported?: Map<string, string>;
  /** Each wallet's history, as the gateway gives it. */
  history?: (wallet: string) => unknown;
  /** The chain the gateway serves, and the one the mirror's tables are of. */
  network?: string | null;
  mirrorChain?: string | null;
  /** The mirror has listed the placeholder profiles (default yes). */
  placeholdersListed?: boolean;
  /** The import, as the gateway's membership gives it. */
  importCompleted?: boolean;
  importStart?: number;
  importDone?: number;
  /** No node holds the answer to whether the import took a placeholder. */
  legacyLookupNotHeld?: boolean;
  /** No node holds the import's entry of an identity. */
  importEntryNotHeld?: boolean;
  /** Handle-less identities rows (no handle, no profile, no principal). */
  handleless?: { consolidation_key: string; profile_id: string }[];
  /**
   * When the mirror's identity sync last saved a page or read the feed to
   * its head (default: now).
   */
  identitiesSyncedAt?: number | null;
  /** The network the reads' gateway client last read (default: none). */
  lastSeen?: string | null;
}

/** The reads' clock; the gateway's head time is 2,000 ms. */
const HEAD_TTL = 2_000;

function setup({
  identities = new Map<string, ChainIdentity>([[P, chainIdentity()]]),
  mapping = new Map<string, string>([[P, ALICE]]),
  rows = [row()],
  choice = {}
}: {
  identities?: Map<string, ChainIdentity>;
  mapping?: Map<string, string>;
  rows?: IdentityEntity[];
  choice?: Choice;
} = {}) {
  const byWallet = (w: string) =>
    Array.from(identities.values()).find((it) => it.wallets.includes(w)) ??
    null;
  const gateway = {
    getIdentityByWallet: jest.fn(async (w: string) => byWallet(w)),
    getIdentityByHandle: jest.fn(
      async (h: string) =>
        Array.from(identities.values()).find((it) => it.handle === h) ?? null
    ),
    getIdentityByPrincipal: jest.fn(
      async (p: string) => identities.get(p) ?? null
    ),
    getIdentityByLegacyProfileId: jest.fn(async (uuid: string) => {
      // As the client: a malformed id is refused before anything is sent.
      if (!UUID.test(uuid)) {
        throw new ChainGatewayError(
          `Not a profile id: ${uuid}`,
          null,
          'bad_request',
          ''
        );
      }
      if (choice.legacyLookupNotHeld) {
        throw new ChainGatewayError('not here', 404, 'not_held', '/v1');
      }
      return uuid === ALICE ? (identities.get(P) ?? null) : null;
    }),
    getProfileDoc: jest.fn(async () => DOC),
    getMembership: jest.fn(async (opts?: { network?: string }) => {
      // The chain the gateway serves, unless a test makes it answer another.
      const answering = choice.membershipNetwork ?? choice.network ?? 'chain';
      if (opts?.network !== undefined && opts.network !== answering) {
        throw new ChainGatewayError(
          'another chain',
          null,
          'wrong_network',
          '/v1/membership'
        );
      }
      return {
        import: {
          completed: choice.importCompleted ?? true,
          startHeight: choice.importStart ?? 50,
          doneHeight: choice.importDone ?? 60
        }
      };
    }),
    getHead: jest.fn(async () => ({
      network: choice.network === undefined ? 'chain' : choice.network
    })),
    getMembershipWallet: jest.fn(async (wallet: string) => {
      const owner = byWallet(wallet);
      return {
        wallet,
        principalId: owner?.principalId ?? null,
        firstBoundHeight: owner?.createdHeight ?? null
      };
    }),
    getMembershipWalletHistory: jest.fn(async (wallet: string) =>
      choice.history ? choice.history(wallet) : null
    ),
    getImportedIdentity: jest.fn(async (p: string) => {
      if (choice.importEntryNotHeld) {
        throw new ChainGatewayError('not here', 404, 'not_held', '/v1');
      }
      return choice.imported?.has(p)
        ? { legacyId: choice.imported.get(p) }
        : null;
    }),
    getHandle: jest.fn(
      async (h: string, _opts?: { for?: string }): Promise<ChainHandle> => ({
        handle: h,
        valid: h !== 'x',
        available: h === 'free',
        status: 'free',
        principalId: null,
        since: null,
        reservedUntil: null
      })
    ),
    // No handle limits (before rule version 8) unless a test sets them.
    getHandleRules: jest.fn(async (): Promise<ChainHandleRules | null> => null),
    lastSeenNetwork: jest.fn(() => choice.lastSeen ?? null)
  };
  const clock = { now: 1_000_000 };
  const mappingDb = {
    profileIdOfPrincipal: jest.fn(async (p: string) => mapping.get(p) ?? null),
    principalOfProfile: jest.fn(
      async (id: string) =>
        Array.from(mapping.entries()).find(([, v]) => v === id)?.[0] ?? null
    )
  };
  const rowsDb = {
    unlinkedTdh: jest.fn(async () => ({ tdh: 3000, day: 25 })),
    getIdentityByWallet: jest.fn(
      async (w: string) =>
        rows.find((it) => it.consolidation_key.split('-').includes(w)) ?? null
    ),
    getIdentityByProfileId: jest.fn(
      async (id: string) => rows.find((it) => it.profile_id === id) ?? null
    ),
    getIdentityByHandle: jest.fn(
      async (h: string) =>
        rows.find((it) => it.normalised_handle === h.toLowerCase()) ?? null
    )
  };
  // The mirror's tables as the choice reads them; a write throws.
  const readOnly = () => {
    throw new Error('a read wrote to the mirror');
  };
  const mirrorDb = {
    profileIdOfPrincipal: mappingDb.profileIdOfPrincipal,
    // As the table: a placeholder a principal holds isn't unmapped.
    unmappedPlaceholderProfile: jest.fn(async (w: string) => {
      const placeholder = choice.placeholders?.get(w) ?? null;
      return placeholder && !Array.from(mapping.values()).includes(placeholder)
        ? placeholder
        : null;
    }),
    // As the table: rows under the key or holding one of the wallets,
    // whose id no principal holds.
    handlelessRowsOf: jest.fn(async (wallets: readonly string[], key: string) =>
      (choice.handleless ?? []).filter(
        (it) =>
          !Array.from(mapping.values()).includes(it.profile_id) &&
          (it.consolidation_key === key ||
            it.consolidation_key.split('-').some((w) => wallets.includes(w)))
      )
    ),
    firstBindingOf: jest.fn(async (w: string) => ({
      first: choice.firstBindings?.get(w) ?? null,
      exact: choice.bindings?.exact ?? false,
      nextHeight: choice.bindings?.nextHeight ?? null
    })),
    executeNativeQueriesInTransaction: jest.fn(readOnly),
    insertMapping: jest.fn(readOnly),
    founderWaitSince: jest.fn(readOnly),
    founderWaitDone: jest.fn(readOnly),
    founderDecisionOf: jest.fn(async () => null),
    founderDecided: jest.fn(readOnly),
    mirrorChainState: jest.fn(async () => ({
      chainId: choice.mirrorChain === undefined ? 'chain' : choice.mirrorChain,
      placeholdersAt: (choice.placeholdersListed ?? true) ? 1 : null,
      identitiesSyncedAt:
        choice.identitiesSyncedAt === undefined
          ? clock.now
          : choice.identitiesSyncedAt
    }))
  };
  const shadow = { mirrorFallback: jest.fn(), mirror503: jest.fn() };
  /**
   * What the mirror's run stores for the identity in the same state: its
   * profileIdOf, with the import's heights the run reads, over a copy of
   * the tables it may write ('wait' when it tries again later).
   */
  const mirrorStores = async (identity: ChainIdentity) => {
    const stored = new Map(mapping);
    const ids = new ProfileIds(
      gateway as never,
      {
        ...mirrorDb,
        profileIdOfPrincipal: async (p: string) => stored.get(p) ?? null,
        unmappedPlaceholderProfile: async (w: string) => {
          const placeholder = choice.placeholders?.get(w) ?? null;
          return placeholder &&
            !Array.from(stored.values()).includes(placeholder)
            ? placeholder
            : null;
        },
        executeNativeQueriesInTransaction: async (
          fn: (c: unknown) => unknown
        ) => await fn({}),
        insertMapping: async (p: string, id: string) => {
          stored.set(p, id);
        },
        founderWaitSince: async (_: string, now: number) => now,
        founderWaitDone: async () => undefined,
        founderDecided: async () => undefined
      } as never,
      () => 1_000
    );
    ids.setImportHeights(choice.importStart ?? 50, choice.importDone ?? 60);
    try {
      return await ids.profileIdOf(identity);
    } catch (error) {
      if ((error as { retryLater?: boolean }).retryLater) return 'wait';
      throw error;
    }
  };
  return {
    reads: new ChainIdentityReads(
      gateway as never,
      mappingDb as never,
      rowsDb as never,
      mirrorDb as never,
      {
        now: () => clock.now,
        headTtlMs: () => HEAD_TTL,
        shadow: shadow as never
      }
    ),
    gateway,
    mirrorDb,
    mappingDb,
    rowsDb,
    shadow,
    clock,
    /** Past the head time: the mirror's state is read again. */
    tick: (ms = HEAD_TTL) => {
      clock.now += ms;
    },
    mirrorStores
  };
}

describe('ChainIdentityReads', () => {
  it('reads an identity by wallet from the chain, shaped as a row', async () => {
    const { reads } = setup();
    expect(await reads.byWallet(W(2))).toEqual({
      consolidation_key: `${W(1)}-${W(2)}`,
      profile_id: ALICE,
      primary_address: W(1),
      handle: 'Alice',
      normalised_handle: 'alice',
      tdh: 3000,
      chainTdhDay: 25,
      rep: 500,
      cic: -20,
      level_raw: 4734,
      pfp: 'ipfs://pfp',
      banner1: '#111111',
      banner2: null,
      classification: ProfileClassification.ORGANIZATION,
      sub_classification: 'Painter',
      xtdh: 0,
      xtdh_rate: 0,
      basetdh_rate: 2,
      produced_xtdh: 0,
      granted_xtdh: 0
    });
  });

  it.each([
    ['1413017', 0],
    ['0', 3000]
  ] as const)(
    'reads finalized TDH %s even if the local grouping has %d',
    async (tdh, cached) => {
      const identity = chainIdentity();
      const { reads } = setup({
        identities: new Map([
          [P, { ...identity, level: { ...identity.level!, tdh } }]
        ]),
        rows: [row({ tdh: cached })]
      });
      expect((await reads.byWallet(W(2)))?.tdh).toBe(Number(tdh));
    }
  );

  it('rejects an undated index total when the identity response has no level', async () => {
    const { reads } = setup({
      identities: new Map([[P, chainIdentity({ level: null as never })]]),
      rows: [row({ chain_tdh_day: null, tdh: 9999 })]
    });
    await expect(reads.byWallet(W(2))).rejects.toThrow(
      'Waiting for the first TDH update'
    );
  });

  it('keeps the level the row has when the chain gives none, as the mirror does', async () => {
    const { reads } = setup({
      identities: new Map([[P, chainIdentity({ level: null as never })]]),
      rows: [row({ level_raw: 2000, tdh: '3000' as never })]
    });
    // Neither REP 500 plus TDH 3000 (3500) nor anything with xTDH.
    expect(await reads.byWallet(W(2))).toMatchObject({
      level_raw: 2000,
      tdh: 3000
    });
    // With neither source a zero would be invented.
    const unrowed = setup({
      identities: new Map([[P, chainIdentity({ level: null as never })]]),
      rows: []
    });
    await expect(unrowed.reads.byWallet(W(2))).rejects.toThrow(
      'Waiting for the first TDH update'
    );
  });

  it('answers a wallet the chain holds no identity for from the index, if unmapped', async () => {
    const unimported = row({
      consolidation_key: W(9),
      profile_id: OLD,
      handle: `id-${W(9)}`
    });
    const { reads } = setup({ rows: [row(), unimported] });
    expect(await reads.byWallet(W(9))).toEqual(unimported);
    const legacy = setup({
      rows: [{ ...unimported, tdh: 9999, chain_tdh_day: null }]
    });
    legacy.rowsDb.unlinkedTdh.mockResolvedValue({ tdh: 6271, day: 26 });
    expect(await legacy.reads.byWallet(W(9))).toMatchObject({
      tdh: 6271,
      chainTdhDay: 26
    });
    // A wallet that left a chain identity is answered as no identity.
    const { reads: after } = setup({
      identities: new Map([[P, chainIdentity({ wallets: [W(1)] })]])
    });
    expect(await after.byWallet(W(2))).toBeNull();
  });

  it('answers an index row only when the chain holds no identity imported from its profile', async () => {
    const unimported = row({
      consolidation_key: W(9),
      profile_id: OLD,
      handle: `id-${W(9)}`,
      normalised_handle: `id-${W(9)}`
    });
    // Never imported: the row, by wallet and by its placeholder.
    const never = setup({ rows: [row(), unimported] });
    expect(await never.reads.byHandle(`id-${W(9)}`)).toEqual(unimported);
    // W(2) left Alice's imported identity, which isn't mapped yet: her old
    // row, under her legacy id, is stale.
    const left = setup({
      identities: new Map([[P, chainIdentity({ wallets: [W(1)] })]]),
      mapping: new Map()
    });
    expect(await left.reads.byWallet(W(2))).toBeNull();
    expect(left.gateway.getIdentityByLegacyProfileId).toHaveBeenCalledWith(
      ALICE
    );
    // The node can't say whether the import took the profile: the gateway
    // didn't answer, so the lookup is the mirror's tables', marked.
    const notHeld = setup({
      identities: new Map(),
      mapping: new Map(),
      rows: [unimported],
      choice: { legacyLookupNotHeld: true }
    });
    for (const lookup of [
      () => notHeld.reads.byWallet(W(9)),
      () => notHeld.reads.byHandle(`id-${W(9)}`)
    ]) {
      expect(
        await loggerContext.run({}, async () => ({
          answer: await lookup(),
          source: loggerContext.get()?.identitySource
        }))
      ).toEqual({ answer: unimported, source: 'mirror' });
    }
    expect(notHeld.shadow.mirrorFallback).toHaveBeenCalledTimes(2);
  });

  it('finds an identity without a chain handle by its placeholder', async () => {
    const { reads } = setup({
      identities: new Map([[P, chainIdentity({ handle: null })]]),
      rows: [row({ handle: `id-${W(1)}`, normalised_handle: `id-${W(1)}` })]
    });
    const found = await reads.byHandle(`id-${W(1)}`);
    expect(found?.profile_id).toBe(ALICE);
    expect(found?.handle).toBe(`id-${W(1)}`);
    expect(await reads.byHandle('nobody')).toBeNull();
  });

  it('reads by profile id through the mapping, the import, or the index', async () => {
    const mapped = setup();
    expect((await mapped.reads.byProfileId(ALICE))?.rep).toBe(500);
    const imported = setup({ mapping: new Map() });
    expect((await imported.reads.byProfileId(ALICE))?.profile_id).toBe(ALICE);
    expect(imported.gateway.getIdentityByLegacyProfileId).toHaveBeenCalledWith(
      ALICE
    );
    const old = row({ profile_id: OLD, consolidation_key: W(9) });
    const index = setup({ rows: [old] });
    expect(await index.reads.byProfileId(OLD)).toEqual(old);
  });

  it('treats a merged or closing identity as none', async () => {
    const { reads } = setup({
      identities: new Map([
        [P, chainIdentity({ status: 'merged', mergedInto: Q })]
      ])
    });
    expect(await reads.byProfileId(ALICE)).toBeNull();
    // Imported and not mapped, its old row in the index: none by its
    // wallet, by its legacy id, or by its placeholder handle.
    for (const inactive of [
      chainIdentity({ status: 'merged', mergedInto: Q, handle: null }),
      chainIdentity({ status: 'closing', handle: null })
    ]) {
      const unmapped = setup({
        identities: new Map([[P, inactive]]),
        mapping: new Map(),
        rows: [row({ handle: `id-${W(1)}`, normalised_handle: `id-${W(1)}` })]
      });
      expect(await unmapped.reads.byWallet(W(1))).toBeNull();
      expect(await unmapped.reads.byProfileId(ALICE)).toBeNull();
      expect(await unmapped.reads.byHandle(`id-${W(1)}`)).toBeNull();
    }
  });

  it('answers a wallet moved into a live survivor with the survivor', async () => {
    const merged = chainIdentity({
      status: 'merged',
      mergedInto: Q,
      wallets: []
    });
    const survivor = chainIdentity({
      principalId: Q,
      legacyId: null,
      handle: 'bob',
      anchor: W(3),
      primary: W(3),
      wallets: [W(3), W(1), W(2)]
    });
    const { reads } = setup({
      identities: new Map([
        [P, merged],
        [Q, survivor]
      ]),
      mapping: new Map([[Q, P_SURVIVOR]])
    });
    expect(await reads.byWallet(W(1))).toMatchObject({
      profile_id: P_SURVIVOR,
      primary_address: W(3)
    });
  });

  it('answers an imported identity not mirrored yet with its legacy id', async () => {
    const { reads } = setup({
      mapping: new Map(),
      choice: { imported: new Map([[Q, ALICE]]) }
    });
    // Given by the gateway.
    expect(
      await reads.profileIdOf(chainIdentity({ legacyId: OLD.toUpperCase() }))
    ).toBe(OLD);
    // Asked of the import when the gateway leaves it out.
    expect(
      await reads.profileIdOf(
        chainIdentity({ principalId: Q, legacyId: undefined })
      )
    ).toBe(ALICE);
  });

  it("gives an identity made on the chain its derived id, never its anchor wallet's other profile", async () => {
    // W(1), its founding wallet and anchor, is in Alice's index row.
    const made = chainIdentity({
      principalId: Q,
      legacyId: null,
      createdHeight: 80,
      founder: W(1),
      anchor: W(1),
      primary: W(1),
      wallets: [W(1)]
    });
    const { reads, mirrorDb } = setup({
      identities: new Map([[Q, made]]),
      mapping: new Map()
    });
    expect(await reads.profileIdOf(made)).toBe(principalProfileId(Q));
    expect((await reads.byWallet(W(1)))?.profile_id).toBe(
      principalProfileId(Q)
    );
    expect(mirrorDb.insertMapping).not.toHaveBeenCalled();
  });

  it("answers an identity made on the chain with its founding wallet's placeholder, or as none until the mirror can choose", async () => {
    const made = chainIdentity({
      principalId: Q,
      legacyId: null,
      handle: null,
      createdHeight: 80,
      founder: W(7),
      anchor: W(7),
      primary: W(7),
      wallets: [W(7)]
    });
    const identities = new Map([[Q, made]]);
    // The wallet's own row in the index, under another profile id.
    const rows = [
      row({
        consolidation_key: W(7),
        profile_id: P_ANCHOR,
        handle: `id-${W(7)}`,
        normalised_handle: `id-${W(7)}`
      })
    ];
    const placeholders = new Map([[W(7), W7_PLACEHOLDER]]);
    // The mirror's own bindings say W(7) was first bound to Q, at its
    // creation: the placeholder.
    const decided = setup({
      identities,
      mapping: new Map(),
      rows,
      choice: {
        placeholders,
        firstBindings: new Map([
          [W(7), { wallet: W(7), principal_id: Q, height: 80 }]
        ]),
        bindings: { exact: true, nextHeight: 100 }
      }
    });
    expect((await decided.reads.byWallet(W(7)))?.profile_id).toBe(
      W7_PLACEHOLDER
    );
    // No binding of its own, and a history that starts after the import's
    // start, so it can't say: a founder wait. None, and no wait started.
    const waiting = setup({
      identities,
      mapping: new Map(),
      rows,
      choice: {
        placeholders,
        history: (wallet) => ({
          wallet,
          changes: [{ height: 80, principalId: Q }],
          ranges: [[70, 1000]],
          readHeight: 100
        })
      }
    });
    expect(await waiting.reads.byWallet(W(7))).toBeNull();
    // A wallet's history isn't asked by a read.
    expect(waiting.gateway.getMembershipWalletHistory).not.toHaveBeenCalled();
    expect(waiting.mirrorDb.founderWaitSince).not.toHaveBeenCalled();
    // The mirror's bindings not at the creation yet: none as well.
    const behind = setup({
      identities,
      mapping: new Map(),
      rows,
      choice: { placeholders, bindings: { exact: true, nextHeight: 70 } }
    });
    expect(await behind.reads.byWallet(W(7))).toBeNull();
    // Once mapped, the mapping.
    const mapped = setup({
      identities,
      mapping: new Map([[Q, W7_PLACEHOLDER]]),
      rows
    });
    expect((await mapped.reads.byWallet(W(7)))?.profile_id).toBe(
      W7_PLACEHOLDER
    );
  });

  describe('agrees with the id the mirror stores', () => {
    const OTHER = '0x' + 'ee'.repeat(32);
    /** An identity made on the chain at 80 by W(7), whose placeholder is p-7. */
    const made = (other: Partial<ChainIdentity> = {}) =>
      chainIdentity({
        principalId: Q,
        legacyId: null,
        handle: null,
        createdHeight: 80,
        founder: W(7),
        anchor: W(7),
        primary: W(7),
        wallets: [W(7)],
        ...other
      });
    const placeholders = new Map([[W(7), W7_PLACEHOLDER]]);
    /** Handle-less rows' ids: from before switch-on (UUID version 4), after. */
    const ROW_V4 = '00000000-0000-4000-8000-00000000ad01';
    const ROW_V5 = '00000000-0000-5000-8000-00000000ad05';
    /** W(7)'s history as the gateway gives it, held from `from`. */
    const historyOf =
      (changes: { height: number; principalId: string | null }[], from = 50) =>
      (wallet: string) => ({
        wallet,
        changes,
        ranges: [[from, 1000]],
        readHeight: 100
      });

    it.each<[string, ChainIdentity, Choice, 'same' | 'none', string | null]>([
      [
        'imported, its legacy id given',
        made({ legacyId: OLD }),
        {},
        'same',
        OLD
      ],
      [
        'imported, its legacy id asked of the import',
        made({ createdHeight: 55 }),
        { imported: new Map([[Q, ALICE]]) },
        'same',
        ALICE
      ],
      [
        'made on the chain, no placeholder: derived',
        made(),
        {},
        'same',
        principalProfileId(Q)
      ],
      [
        "a handle-less row under its own key, an id from before switch-on: that row's id",
        made(),
        {
          placeholders,
          handleless: [{ consolidation_key: W(7), profile_id: ROW_V4 }]
        },
        'same',
        ROW_V4
      ],
      [
        'imported, a handle-less row under its key: the legacy id',
        made({ legacyId: OLD }),
        { handleless: [{ consolidation_key: W(7), profile_id: ROW_V4 }] },
        'same',
        OLD
      ],
      [
        'a handle-less row under another key: not taken',
        made(),
        {
          handleless: [
            { consolidation_key: `${W(7)}-${W(8)}`, profile_id: ROW_V4 }
          ]
        },
        'same',
        principalProfileId(Q)
      ],
      [
        'a handle-less row with an id from after switch-on (version 5): not taken',
        made(),
        { handleless: [{ consolidation_key: W(7), profile_id: ROW_V5 }] },
        'same',
        principalProfileId(Q)
      ],
      [
        // One node's whole history says first; a node restarted from a
        // checkpoint can't say to the mirror's runs, which then wait and
        // store the derived id. A read can't tell which the runs will get.
        "a node's history says first, the mirror's own bindings can't tell",
        made(),
        { placeholders, history: historyOf([{ height: 80, principalId: Q }]) },
        'none',
        null
      ],
      [
        "a node's history says not first, with a placeholder",
        made(),
        {
          placeholders,
          history: historyOf([
            { height: 65, principalId: OTHER },
            { height: 70, principalId: null },
            { height: 80, principalId: Q }
          ])
        },
        'none',
        null
      ],
      [
        "the mirror's own bindings past the creation without the wallet: derived",
        made(),
        { placeholders, bindings: { exact: true, nextHeight: 100 } },
        'same',
        principalProfileId(Q)
      ],
      [
        "the mirror's own bindings say first: the placeholder",
        made(),
        {
          placeholders,
          firstBindings: new Map([
            [W(7), { wallet: W(7), principal_id: Q, height: 80 }]
          ]),
          bindings: { exact: true, nextHeight: 100 }
        },
        'same',
        W7_PLACEHOLDER
      ],
      [
        "the history can't say: a founder wait",
        made(),
        {
          placeholders,
          history: historyOf([{ height: 80, principalId: Q }], 70)
        },
        'none',
        null
      ],
      [
        "the mirror's bindings behind the creation",
        made(),
        { placeholders, bindings: { exact: true, nextHeight: 70 } },
        'none',
        null
      ],
      [
        'no founder from the gateway (the anchor decides, in time)',
        made({ founder: undefined }),
        {
          placeholders,
          firstBindings: new Map([
            [W(7), { wallet: W(7), principal_id: Q, height: 80 }]
          ]),
          bindings: { exact: true, nextHeight: 100 }
        },
        'none',
        null
      ],
      [
        'the placeholders not listed yet',
        made(),
        { placeholdersListed: false },
        'none',
        null
      ],
      [
        'the import not complete',
        made({ legacyId: OLD }),
        { importCompleted: false },
        'none',
        null
      ],
      [
        "the mirror's tables of another chain",
        made({ legacyId: OLD }),
        { network: 'relaunched' },
        'none',
        null
      ]
    ])('%s', async (_, identity, choice, expected, id) => {
      const { reads, mirrorStores, gateway } = setup({
        identities: new Map([[Q, identity]]),
        mapping: new Map(),
        choice
      });
      const read = await reads.profileIdOf(identity);
      // A read asks no wallet's history (uncached, and one node's).
      expect(gateway.getMembershipWalletHistory).not.toHaveBeenCalled();
      const stored = await mirrorStores(identity);
      expect(read).toBe(id);
      if (expected === 'same') expect(read).toBe(stored);
    });

    it('notes no handle-less row it leaves: the mirror run does', async () => {
      const warn = jest.spyOn(Logger.get('IDENTITY_CHAIN_MIRROR'), 'warn');
      try {
        const { reads, mirrorDb } = setup({
          identities: new Map([[Q, made()]]),
          mapping: new Map(),
          choice: {
            handleless: [
              { consolidation_key: `${W(7)}-${W(8)}`, profile_id: ROW_V4 },
              { consolidation_key: W(7), profile_id: 'not-a-uuid' }
            ]
          }
        });
        expect(await reads.profileIdOf(made())).toBe(principalProfileId(Q));
        expect(mirrorDb.handlelessRowsOf).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("falls back to the mirror's tables when no node holds the import's answer, never guessing an id", async () => {
      const choices: Choice[] = [
        // Whether the import took the founder's placeholder.
        { placeholders, legacyLookupNotHeld: true },
        // Its legacy id, asked of the import's entry.
        { importEntryNotHeld: true }
      ];
      for (const choice of choices) {
        const identity = made(
          choice.importEntryNotHeld
            ? { legacyId: undefined, createdHeight: 55 }
            : {}
        );
        const { reads, mirrorStores, rowsDb } = setup({
          identities: new Map([[Q, identity]]),
          mapping: new Map(),
          rows: [
            row({
              consolidation_key: W(7),
              profile_id: W7_PLACEHOLDER,
              handle: `id-${W(7)}`,
              normalised_handle: `id-${W(7)}`
            })
          ],
          choice
        });
        await expect(reads.profileIdOf(identity)).rejects.toMatchObject({
          code: 'not_held'
        });
        expect((await reads.byWallet(W(7)))?.profile_id).toBe(W7_PLACEHOLDER);
        expect(rowsDb.getIdentityByWallet).toHaveBeenLastCalledWith(W(7));
        // The mirror's run tries again later.
        expect(await mirrorStores(identity)).toBe('wait');
      }
    });

    it("answers no mapping of the old chain's across a relaunch", async () => {
      const choice: Choice = { network: 'relaunched' };
      const { reads, mirrorDb, tick } = setup({ choice });
      expect(await reads.profileIdOf(chainIdentity())).toBeNull();
      expect(mirrorDb.profileIdOfPrincipal).not.toHaveBeenCalled();
      choice.mirrorChain = 'relaunched';
      // Within the head time the mirror's state isn't read again.
      expect(await reads.profileIdOf(chainIdentity())).toBeNull();
      tick();
      expect(await reads.profileIdOf(chainIdentity())).toBe(ALICE);
      expect(mirrorDb.mirrorChainState).toHaveBeenCalledTimes(2);
    });

    it('answers the mapping the mirror makes while the read chooses', async () => {
      const mapping = new Map<string, string>();
      const { reads, mirrorDb } = setup({
        identities: new Map([[Q, made()]]),
        mapping,
        choice: {
          placeholders,
          firstBindings: new Map([
            [W(7), { wallet: W(7), principal_id: Q, height: 80 }]
          ]),
          bindings: { exact: true, nextHeight: 100 }
        }
      });
      // No mapping when the read asks; the mirror then maps Q to its
      // placeholder, which the read's choice no longer sees as unmapped.
      mirrorDb.profileIdOfPrincipal.mockImplementationOnce(async () => {
        mapping.set(Q, W7_PLACEHOLDER);
        return null;
      });
      expect(await reads.profileIdOf(made())).toBe(W7_PLACEHOLDER);
      expect(
        await mirrorDb.unmappedPlaceholderProfile.mock.results[0].value
      ).toBeNull();
      // The mapping read twice, again on the writer: a replica may lag.
      expect(mirrorDb.profileIdOfPrincipal).toHaveBeenCalledTimes(2);
      expect(mirrorDb.profileIdOfPrincipal).toHaveBeenLastCalledWith(
        Q,
        undefined,
        { forcePool: DbPoolName.WRITE }
      );
    });

    it('answers none for an id a lagging replica offers but the writer maps to another principal', async () => {
      // The writer maps the handle-less row's id to OTHER; a replica that
      // hasn't applied that mapping still lists the row as unmapped, under
      // Q's key.
      const mapping = new Map<string, string>([[OTHER, ROW_V4]]);
      const { reads, mirrorDb, mappingDb } = setup({
        identities: new Map([[Q, made()]]),
        mapping,
        choice: { placeholders }
      });
      mirrorDb.handlelessRowsOf.mockImplementation(async () => [
        { consolidation_key: W(7), profile_id: ROW_V4 }
      ]);
      expect(await reads.profileIdOf(made())).toBeNull();
      // The choice took the row; the writer said whose it is.
      expect(mirrorDb.handlelessRowsOf).toHaveBeenCalled();
      expect(mappingDb.principalOfProfile).toHaveBeenLastCalledWith(
        ROW_V4,
        undefined,
        { forcePool: DbPoolName.WRITE }
      );
      // Unmapped on the writer too, the row's id is Q's.
      mapping.clear();
      expect(await reads.profileIdOf(made())).toBe(ROW_V4);
    });

    it("reads the mapping again when the choice can't be made", async () => {
      const mapping = new Map<string, string>();
      // The mirror's own bindings can't tell: no choice. The mirror maps
      // Q while the read asks them.
      const { reads, mirrorDb } = setup({
        identities: new Map([[Q, made()]]),
        mapping,
        choice: { placeholders }
      });
      mirrorDb.firstBindingOf.mockImplementationOnce(async () => {
        mapping.set(Q, W7_PLACEHOLDER);
        return { first: null, exact: false, nextHeight: null };
      });
      expect(await reads.profileIdOf(made())).toBe(W7_PLACEHOLDER);
      // The choice saw the placeholder unmapped and couldn't decide.
      expect(
        await mirrorDb.unmappedPlaceholderProfile.mock.results[0].value
      ).toBe(W7_PLACEHOLDER);
      expect(mirrorDb.firstBindingOf).toHaveBeenCalledTimes(1);
      expect(mirrorDb.profileIdOfPrincipal).toHaveBeenCalledTimes(2);
    });

    it('reads the mapping again when the choice fails, and fails only without one', async () => {
      const mapping = new Map<string, string>();
      const failing = setup({
        identities: new Map([[Q, made()]]),
        mapping
      });
      failing.gateway.getMembership.mockRejectedValue(
        new Error('gateway down')
      );
      failing.mirrorDb.profileIdOfPrincipal.mockImplementationOnce(async () => {
        mapping.set(Q, W7_PLACEHOLDER);
        return null;
      });
      expect(await failing.reads.profileIdOf(made())).toBe(W7_PLACEHOLDER);
      mapping.clear();
      await expect(failing.reads.profileIdOf(made())).rejects.toThrow(
        'gateway down'
      );
    });

    it("reads the import's completion on the network it keeps it under", async () => {
      const pinned = setup({
        identities: new Map([[Q, made()]]),
        mapping: new Map()
      });
      await pinned.reads.profileIdOf(made());
      // An answer of another chain throws wrong_network instead of being
      // kept as this one's.
      expect(pinned.gateway.getMembership).toHaveBeenCalledWith({
        network: 'chain'
      });
      // A head that names no network: read as it comes, and not kept.
      const unnamed = setup({
        identities: new Map([[Q, made()]]),
        mapping: new Map(),
        choice: { network: null }
      });
      await unnamed.reads.profileIdOf(made());
      await unnamed.reads.profileIdOf(made());
      expect(unnamed.gateway.getMembership).toHaveBeenCalledWith(undefined);
      expect(unnamed.gateway.getMembership).toHaveBeenCalledTimes(2);
    });

    it("keeps no completion when the gateway's membership is of another chain", async () => {
      const choice: Choice = { membershipNetwork: 'relaunched' };
      const { reads, gateway } = setup({
        identities: new Map([[Q, made()]]),
        mapping: new Map(),
        choice
      });
      await expect(reads.profileIdOf(made())).rejects.toMatchObject({
        code: 'wrong_network'
      });
      // Back on the head's chain: read again, then kept.
      choice.membershipNetwork = 'chain';
      await reads.profileIdOf(made());
      await reads.profileIdOf(made());
      expect(gateway.getMembership).toHaveBeenCalledTimes(2);
    });

    it('takes the import as complete as soon as it is', async () => {
      const choice: Choice = { importCompleted: false };
      const { reads, mirrorStores } = setup({
        identities: new Map([[Q, made({ legacyId: OLD })]]),
        mapping: new Map(),
        choice
      });
      expect(await reads.profileIdOf(made({ legacyId: OLD }))).toBeNull();
      choice.importCompleted = true;
      expect(await reads.profileIdOf(made({ legacyId: OLD }))).toBe(
        await mirrorStores(made({ legacyId: OLD }))
      );
    });

    it("takes a relaunched chain's import heights at once", async () => {
      // Made at 100, after the old chain's import (done at 60): derived.
      const identity = made({ createdHeight: 100 });
      const choice: Choice = {
        network: 'old',
        mirrorChain: 'old',
        imported: new Map([[Q, ALICE]])
      };
      const { reads, mirrorStores, tick } = setup({
        identities: new Map([[Q, identity]]),
        mapping: new Map(),
        choice
      });
      expect(await reads.profileIdOf(identity)).toBe(principalProfileId(Q));
      expect(await mirrorStores(identity)).toBe(principalProfileId(Q));
      // Relaunched: the gateway serves the new chain before the mirror has
      // seen it; its tables are the old chain's.
      choice.network = 'new';
      expect(await reads.profileIdOf(identity)).toBeNull();
      // The mirror on the new chain, whose import ended at 200: imported.
      choice.mirrorChain = 'new';
      choice.importStart = 150;
      choice.importDone = 200;
      tick();
      expect(await reads.profileIdOf(identity)).toBe(ALICE);
      expect(await mirrorStores(identity)).toBe(ALICE);
    });
  });

  it('answers handle availability from the chain', async () => {
    const { reads } = setup();
    expect(await reads.handleAvailability('free')).toEqual({
      available: true,
      message: 'Username is available.'
    });
    expect((await reads.handleAvailability('taken')).available).toBe(false);
    expect((await reads.handleAvailability('x')).message).toContain(
      'Invalid username'
    );
  });
});

describe("ChainIdentityReads while the gateway can't answer", () => {
  const unavailable = (code: string, status: number | null = null) =>
    new ChainGatewayError(`gateway ${code}`, status, code, '/v1/identities');

  /** Every gateway read fails with `error`; the index has Alice's row. */
  function failing(error: unknown, choice: Choice = {}) {
    const ctx = setup({ choice });
    for (const read of [
      ctx.gateway.getIdentityByWallet,
      ctx.gateway.getIdentityByHandle,
      ctx.gateway.getIdentityByPrincipal,
      ctx.gateway.getIdentityByLegacyProfileId,
      ctx.gateway.getHandle,
      ctx.gateway.getHead
    ]) {
      (read as jest.Mock).mockRejectedValue(error);
    }
    return ctx;
  }

  /** The lookup's answer, and whether the request was marked. */
  async function inRequest<T>(lookup: () => Promise<T>) {
    return await loggerContext.run({}, async () => {
      const answer = await lookup();
      return { answer, source: loggerContext.get()?.identitySource };
    });
  }

  it.each<[string, number | null]>([
    ['network', null],
    ['timeout', null],
    ['not_held', 404],
    ['height_gone', 410],
    ['bad_answer', 200],
    ['wrong_network', 200],
    ['rate_limited', 429],
    ['internal', 500],
    ['http_502', 502],
    ['not_ready', 503],
    ['http_504', 504]
  ])(
    "answers from the mirror's tables, as with the flag off, on %s (%s)",
    async (code, status) => {
      const { reads, rowsDb, shadow } = failing(unavailable(code, status));
      expect(await inRequest(() => reads.byWallet(W(2)))).toEqual({
        answer: row(),
        source: 'mirror'
      });
      expect(rowsDb.getIdentityByWallet).toHaveBeenLastCalledWith(W(2));
      expect(await inRequest(() => reads.byHandle('Alice'))).toEqual({
        answer: row(),
        source: 'mirror'
      });
      expect(rowsDb.getIdentityByHandle).toHaveBeenLastCalledWith('Alice', {});
      expect(
        await inRequest(() => reads.byProfileId(ALICE.toUpperCase()))
      ).toEqual({ answer: row(), source: 'mirror' });
      expect(rowsDb.getIdentityByProfileId).toHaveBeenLastCalledWith(ALICE);
      expect(shadow.mirrorFallback).toHaveBeenCalledTimes(3);
      expect(shadow.mirror503).not.toHaveBeenCalled();
    }
  );

  it('lets any other failure through, reading nothing else', async () => {
    for (const error of [
      new ChainGatewayError('refused', 400, 'bad_request', '/v1/identities'),
      new ChainGatewayError('no URL', null, 'not_configured', ''),
      new Error('something else')
    ]) {
      const { reads, rowsDb, mirrorDb, shadow } = failing(error);
      await expect(reads.byWallet(W(2))).rejects.toBe(error);
      await expect(reads.byHandle('alice')).rejects.toBe(error);
      await expect(reads.handleAvailability('free')).rejects.toBe(error);
      expect(rowsDb.getIdentityByWallet).not.toHaveBeenCalled();
      expect(rowsDb.getIdentityByHandle).not.toHaveBeenCalled();
      expect(mirrorDb.mirrorChainState).not.toHaveBeenCalled();
      expect(shadow.mirrorFallback).not.toHaveBeenCalled();
      expect(shadow.mirror503).not.toHaveBeenCalled();
    }
  });

  it("answers 503 when the mirror's identity sync hasn't saved a page or caught up within MIRROR_FRESH_MS", async () => {
    const now = 1_000_000;
    const fresh = failing(unavailable('timeout'), {
      identitiesSyncedAt: now - MIRROR_FRESH_MS
    });
    expect((await inRequest(() => fresh.reads.byWallet(W(2)))).source).toBe(
      'mirror'
    );
    const stale = failing(unavailable('timeout'), {
      identitiesSyncedAt: now - MIRROR_FRESH_MS - 1
    });
    const refused = await inRequest(() =>
      stale.reads.byWallet(W(2)).catch((error: unknown) => error)
    );
    expect(refused.source).toBeUndefined();
    expect(refused.answer).toBeInstanceOf(CustomApiCompliantException);
    expect(
      (refused.answer as CustomApiCompliantException).getStatusCode()
    ).toBe(503);
    expect(stale.rowsDb.getIdentityByWallet).not.toHaveBeenCalled();
    expect(stale.shadow.mirror503).toHaveBeenCalledTimes(1);
    expect(stale.shadow.mirrorFallback).not.toHaveBeenCalled();
    // No state at all: 503 too.
    const none = failing(unavailable('timeout'));
    none.mirrorDb.mirrorChainState.mockResolvedValue(null as never);
    await expect(none.reads.byProfileId(ALICE)).rejects.toThrow(
      CustomApiCompliantException
    );
    expect(none.rowsDb.getIdentityByProfileId).not.toHaveBeenCalled();
  });

  it("answers the same 503 when the mirror's state or rows can't be read, and reads the state again next time", async () => {
    // The state can't be read.
    const noState = failing(unavailable('timeout'));
    noState.mirrorDb.mirrorChainState.mockRejectedValueOnce(
      Object.assign(new Error('Lock wait timeout exceeded'), {
        code: 'ER_LOCK_WAIT_TIMEOUT'
      })
    );
    const refused = await inRequest(() =>
      noState.reads.byWallet(W(2)).catch((error: unknown) => error)
    );
    expect(refused.source).toBeUndefined();
    expect(
      (refused.answer as CustomApiCompliantException).getStatusCode()
    ).toBe(503);
    expect(noState.rowsDb.getIdentityByWallet).not.toHaveBeenCalled();
    expect(noState.shadow.mirror503).toHaveBeenCalledTimes(1);
    // The failed read wasn't kept: the next lookup reads the state again
    // and answers from the mirror.
    expect((await inRequest(() => noState.reads.byWallet(W(2)))).source).toBe(
      'mirror'
    );
    expect(noState.mirrorDb.mirrorChainState).toHaveBeenCalledTimes(2);
    // The state is fresh but the rows can't be read: the same 503, unmarked.
    const noRows = failing(unavailable('timeout'));
    noRows.rowsDb.getIdentityByHandle.mockRejectedValueOnce(
      Object.assign(new Error('Too many connections'), {
        code: 'ER_CON_COUNT_ERROR'
      })
    );
    const rowsRefused = await inRequest(() =>
      noRows.reads.byHandle('alice').catch((error: unknown) => error)
    );
    expect(rowsRefused.source).toBeUndefined();
    expect(
      (rowsRefused.answer as CustomApiCompliantException).getStatusCode()
    ).toBe(503);
    expect(noRows.shadow.mirror503).toHaveBeenCalledTimes(1);
    expect(noRows.shadow.mirrorFallback).not.toHaveBeenCalled();
  });

  it('logs a failed mirror read by its code, never its message, and lets a bug through', async () => {
    const warn = jest
      .spyOn(Logger.get('CHAIN_IDENTITY_READS'), 'warn')
      .mockImplementation(() => undefined);
    try {
      const down = failing(unavailable('timeout'));
      down.rowsDb.getIdentityByWallet.mockRejectedValueOnce(
        Object.assign(
          new Error('connect ECONNREFUSED db.example.internal:3306'),
          {
            code: 'ECONNREFUSED'
          }
        )
      );
      await expect(down.reads.byWallet(W(2))).rejects.toThrow(
        CustomApiCompliantException
      );
      const lines = warn.mock.calls.map(([it]) => String(it));
      expect(lines.join(' | ')).toContain(
        'THE MIRROR COULD NOT BE READ: ECONNREFUSED'
      );
      expect(lines.join(' | ')).not.toContain('db.example.internal');
      // Without a code of that shape, the error's class; a thrown value
      // that isn't an error, just Error.
      for (const [thrown, logged] of [
        [
          Object.assign(new Error('to db.example.internal'), {
            name: 'QueryFailedError'
          }),
          'QueryFailedError'
        ],
        [
          Object.assign(new Error('to db.example.internal'), {
            code: 'db.example.internal:3306'
          }),
          'Error'
        ],
        ['db.example.internal is down', 'Error']
      ] as const) {
        warn.mockClear();
        const odd = failing(unavailable('timeout'));
        odd.rowsDb.getIdentityByWallet.mockRejectedValueOnce(thrown);
        await expect(odd.reads.byWallet(W(2))).rejects.toThrow(
          CustomApiCompliantException
        );
        const line = warn.mock.calls.map(([it]) => String(it)).join(' | ');
        expect(line).toContain(`THE MIRROR COULD NOT BE READ: ${logged}]`);
        expect(line).not.toContain('db.example.internal');
      }
      // A bug in this code isn't a 503.
      for (const bug of [
        new TypeError("Cannot read properties of undefined (reading 'x')"),
        new ReferenceError('x is not defined'),
        new RangeError('Invalid array length')
      ]) {
        const buggy = failing(unavailable('timeout'));
        buggy.rowsDb.getIdentityByWallet.mockRejectedValueOnce(bug);
        await expect(buggy.reads.byWallet(W(2))).rejects.toBe(bug);
        expect(buggy.shadow.mirror503).not.toHaveBeenCalled();
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("logs a failed mirror read and a stale mirror's 503 apart, within one minute", async () => {
    const warn = jest
      .spyOn(Logger.get('CHAIN_IDENTITY_READS'), 'warn')
      .mockImplementation(() => undefined);
    try {
      const both = failing(unavailable('timeout'), {
        identitiesSyncedAt: 1_000_000 - MIRROR_FRESH_MS - 1
      });
      both.mirrorDb.mirrorChainState.mockRejectedValueOnce(
        Object.assign(new Error('Lock wait timeout exceeded'), {
          code: 'ER_LOCK_WAIT_TIMEOUT'
        })
      );
      for (let i = 0; i < 2; i++) {
        await expect(both.reads.byWallet(W(2))).rejects.toThrow(
          CustomApiCompliantException
        );
      }
      const lines = warn.mock.calls
        .map(([it]) => String(it))
        .filter((line) => line.startsWith('[IDENTITY LOOKUP '));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(
        'THE MIRROR COULD NOT BE READ: ER_LOCK_WAIT_TIMEOUT'
      );
      expect(lines[1]).toContain('ANSWERED 503');
      expect(lines[1]).not.toContain('COULD NOT BE READ');
      expect(both.shadow.mirror503).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('answers from the mirror while its identity sync saved a page in the last 30 minutes, 503 after', async () => {
    const minutesAgo = (n: number) => 1_000_000 - n * 60_000;
    // Pages 4.5 minutes apart, the worst stacked run's 24 minutes between
    // marks, or a mark exactly 30 minutes old.
    for (const identitiesSyncedAt of [
      minutesAgo(4.5),
      minutesAgo(24),
      minutesAgo(30)
    ]) {
      const fresh = failing(unavailable('timeout'), { identitiesSyncedAt });
      expect(await fresh.reads.byHandle('alice')).toEqual(row());
    }
    // No mark for over 30 minutes, or none since the mirror has a state.
    for (const identitiesSyncedAt of [minutesAgo(30) - 1, null]) {
      const stale = failing(unavailable('timeout'), { identitiesSyncedAt });
      await expect(stale.reads.byHandle('alice')).rejects.toThrow(
        "Identities can't be read right now"
      );
      expect(stale.rowsDb.getIdentityByHandle).not.toHaveBeenCalled();
    }
  });

  it("answers 503 when the mirror's tables aren't of the network the client last read", async () => {
    const other = failing(unavailable('network'), { lastSeen: 'other' });
    await expect(other.reads.byHandle('alice')).rejects.toThrow(
      "Identities can't be read right now"
    );
    expect(other.rowsDb.getIdentityByHandle).not.toHaveBeenCalled();
    // The same network, or none read yet: the mirror's tables.
    for (const lastSeen of ['CHAIN', null]) {
      const ok = failing(unavailable('network'), { lastSeen });
      expect(await ok.reads.byHandle('alice')).toEqual(row());
    }
  });

  it('answers 503 for handle availability, never from the mirror', async () => {
    const { reads, rowsDb, mirrorDb, shadow } = failing(unavailable('timeout'));
    const refused = await reads
      .handleAvailability('free')
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CustomApiCompliantException);
    expect((refused as CustomApiCompliantException).getStatusCode()).toBe(503);
    expect((refused as Error).message).toBe(
      "Handles can't be checked right now. Try again in a minute."
    );
    expect(rowsDb.getIdentityByHandle).not.toHaveBeenCalled();
    expect(mirrorDb.mirrorChainState).not.toHaveBeenCalled();
    expect(shadow.mirror503).toHaveBeenCalledTimes(1);
  });

  it('logs at most one WARN a minute per kind and outcome, with the count since the last', async () => {
    const warn = jest
      .spyOn(Logger.get('CHAIN_IDENTITY_READS'), 'warn')
      .mockImplementation(() => undefined);
    try {
      const { reads, tick } = failing(unavailable('timeout'));
      await reads.byWallet(W(2));
      await reads.byWallet(W(2));
      await reads.byHandle('alice');
      tick(30_000);
      await reads.byWallet(W(2));
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0][0]).toBe(
        '[IDENTITY LOOKUP ANSWERED FROM THE MIRROR] [by_wallet] [GATEWAY timeout] [1 SINCE THE LAST LINE]'
      );
      expect(warn.mock.calls[1][0]).toContain('[by_handle]');
      tick(30_000);
      await reads.byWallet(W(2));
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls[2][0]).toContain(
        '[by_wallet] [GATEWAY timeout] [3 SINCE THE LAST LINE]'
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("ChainIdentityReads: the mirror's state", () => {
  it('is read once per head time, not once per lookup', async () => {
    const { reads, mirrorDb, tick } = setup();
    expect((await reads.byWallet(W(2)))?.profile_id).toBe(ALICE);
    expect((await reads.byHandle('alice'))?.profile_id).toBe(ALICE);
    expect((await reads.byProfileId(ALICE))?.profile_id).toBe(ALICE);
    expect(mirrorDb.mirrorChainState).toHaveBeenCalledTimes(1);
    tick(HEAD_TTL - 1);
    await reads.byWallet(W(2));
    expect(mirrorDb.mirrorChainState).toHaveBeenCalledTimes(1);
    tick(1);
    await reads.byWallet(W(2));
    expect(mirrorDb.mirrorChainState).toHaveBeenCalledTimes(2);
  });

  it('is read again after a failed read', async () => {
    const { reads, mirrorDb } = setup();
    mirrorDb.mirrorChainState.mockRejectedValueOnce(new Error('db down'));
    await expect(reads.byWallet(W(2))).rejects.toThrow('db down');
    expect((await reads.byWallet(W(2)))?.profile_id).toBe(ALICE);
    expect(mirrorDb.mirrorChainState).toHaveBeenCalledTimes(2);
  });
});

describe("ChainIdentityReads' gateway client", () => {
  it("is the identity lookups' own, not the process-wide one", () => {
    const gateway = (chainIdentityReads as unknown as { gateway: unknown })
      .gateway;
    // Compared by identity: printing a client reads its settings.
    expect(gateway === identityReadsGatewayClient).toBe(true);
    expect(gateway === chainGatewayClient).toBe(false);
  });
});

describe("ChainIdentityReads: an identity's profile document", () => {
  it("falls back to the mirror's tables when the gateway can't give the document", async () => {
    for (const error of [
      new ChainGatewayError('slow', null, 'timeout', '/v1/docs'),
      new ChainGatewayError('down', 503, 'unavailable', '/v1/docs'),
      new ChainGatewayError('not the store', 404, 'bad_answer', '/v1/docs')
    ]) {
      const { reads, gateway, rowsDb, shadow } = setup();
      gateway.getProfileDoc.mockRejectedValue(error);
      const answer = await loggerContext.run({}, async () => ({
        identity: await reads.byWallet(W(2)),
        source: loggerContext.get()?.identitySource
      }));
      // The index's row as it is, not the chain's identity without its
      // picture, banners, classification and display name.
      expect(answer).toEqual({ identity: row(), source: 'mirror' });
      expect(rowsDb.getIdentityByWallet).toHaveBeenLastCalledWith(W(2));
      expect(shadow.mirrorFallback).toHaveBeenCalledTimes(1);
    }
  });

  it('answers 503 when the document fails and the mirror is stale', async () => {
    const { reads, gateway } = setup({
      choice: { identitiesSyncedAt: 1_000_000 - MIRROR_FRESH_MS - 1 }
    });
    gateway.getProfileDoc.mockRejectedValue(
      new ChainGatewayError('slow', null, 'timeout', '/v1/docs')
    );
    await expect(reads.byWallet(W(2))).rejects.toThrow(
      CustomApiCompliantException
    );
  });

  it("leaves out a document that can't be read, with one WARN a minute", async () => {
    const warn = jest
      .spyOn(Logger.get('CHAIN_IDENTITY_READS'), 'warn')
      .mockImplementation(() => undefined);
    try {
      const { reads, gateway, rowsDb, tick } = setup();
      // Bytes that aren't a profile document, then a CID that doesn't match.
      gateway.getProfileDoc
        .mockResolvedValueOnce(Buffer.from('not a document'))
        .mockRejectedValueOnce(
          new ChainGatewayError('mismatch', 200, 'cid_mismatch', '/v1/docs')
        )
        .mockResolvedValueOnce(Buffer.from('not a document'));
      for (let i = 0; i < 2; i++) {
        const identity = await reads.byWallet(W(2));
        expect(identity).toMatchObject({
          profile_id: ALICE,
          handle: 'alice',
          pfp: null,
          banner1: null,
          classification: null
        });
      }
      expect(rowsDb.getIdentityByWallet).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('UNREADABLE');
      tick(60_000);
      await reads.byWallet(W(2));
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toContain('[2 SINCE THE LAST LINE]');
    } finally {
      warn.mockRestore();
    }
  });

  it('returns the uploaded picture as an IPFS URL on a direct read', async () => {
    const { reads, gateway } = setup();
    const avatar = rawCidOf(Buffer.from('profile picture'));
    gateway.getProfileDoc.mockResolvedValueOnce(
      Buffer.from(JSON.stringify({ fields: { avatar } }))
    );
    expect(await reads.byWallet(W(2))).toMatchObject({
      profile_id: ALICE,
      pfp: `ipfs://${avatar}`
    });
  });

  it("answers an avatar or banner the mirror's checks refuse as none, and reads no statements", async () => {
    const statementChecks = jest.spyOn(profileDocChecks, 'checkedStatements');
    try {
      const { reads, gateway } = setup();
      gateway.getProfileDoc.mockResolvedValueOnce(
        Buffer.from(
          JSON.stringify({
            fields: {
              displayName: 'Alice',
              avatar: 'https://example.com/pfp.png',
              banner1: 'javascript:alert(1)',
              banner2: '#222222',
              classification: 'ORGANIZATION',
              bio: 'hello',
              'statement.CONTACT.EMAIL.0': 'not an email'
            }
          })
        )
      );
      expect(await reads.byWallet(W(2))).toMatchObject({
        profile_id: ALICE,
        pfp: null,
        banner1: null,
        banner2: '#222222',
        classification: ProfileClassification.ORGANIZATION
      });
      expect(statementChecks).not.toHaveBeenCalled();
    } finally {
      statementChecks.mockRestore();
    }
  });
});

describe("ChainIdentityReads: handle availability under the chain's claim limits", () => {
  /** Rule version 8's limits as the 6529 Network has them now. */
  const RULES: ChainHandleRules = {
    minTdh: '1000',
    seasonDays: 30,
    claimWaitDays: 30,
    shortNamesOpen: false,
    minLength: 5
  };
  const ELIGIBLE: ChainHandleClaim = {
    eligible: true,
    seasonedTdh: '1500',
    minTdh: '1000',
    nextClaimAt: null,
    shortNamesOpen: false,
    reason: null
  };
  const SHORT =
    "Usernames of 3 or 4 characters can't be claimed while $fake6529 is the 6529 Network's currency. Use 5 to 15 characters.";
  const ANYONE =
    'Username is available. Create an identity or sign in to check whether you can claim this name. You can post without a custom handle.';

  /**
   * The gateway with `rules`; every handle but `taken` is free, and read
   * `for` an identity the node answers `claim`.
   */
  function limited(
    rules: ChainHandleRules | null = RULES,
    claim: ChainHandleClaim = ELIGIBLE,
    identities?: Map<string, ChainIdentity>
  ) {
    const ctx = setup(identities ? { identities } : {});
    ctx.gateway.getHandleRules.mockResolvedValue(rules);
    ctx.gateway.getHandle.mockImplementation(async (h, opts) => ({
      handle: h,
      valid: true,
      available: h !== 'taken',
      status: h === 'taken' ? 'claimed' : 'free',
      principalId: null,
      since: null,
      reservedUntil: null,
      ...(opts?.for
        ? { claimable: h !== 'taken' && claim.eligible, handleClaim: claim }
        : {})
    }));
    return ctx;
  }

  it('only describes a testnet name as free after the gateway accepts it', async () => {
    const { reads, gateway } = limited();
    gateway.getHandle.mockResolvedValueOnce({
      handle: 't-riverboat',
      valid: false,
      available: false,
      status: 'invalid',
      principalId: null,
      since: null,
      reservedUntil: null
    });
    expect(await reads.handleAvailability('t-riverboat')).toEqual({
      available: false,
      message: expect.stringContaining('not opened')
    });
    expect(await reads.handleAvailability('t-riverboat')).toEqual({
      available: true,
      message: ANYONE
    });
  });

  it('refuses a free 3 or 4 character handle while short names are closed, for anyone', async () => {
    const { reads, gateway } = limited();
    for (const handle of ['abc', 'abcd']) {
      expect(await reads.handleAvailability(handle)).toEqual({
        available: false,
        message: SHORT
      });
      // Signed in: the same, without reading the identity.
      expect(await reads.handleAvailability(handle, W(2))).toEqual({
        available: false,
        message: SHORT
      });
    }
    expect(gateway.getIdentityByWallet).not.toHaveBeenCalled();
    expect(gateway.getHandle.mock.calls).toEqual([
      ['abc', undefined],
      ['abc', undefined],
      ['abcd', undefined],
      ['abcd', undefined]
    ]);
  });

  it('takes the short lengths from the rules', async () => {
    const four = limited({ ...RULES, minLength: 4 });
    expect((await four.reads.handleAvailability('abc')).message).toBe(
      "Usernames of 3 characters can't be claimed while $fake6529 is the 6529 Network's currency. Use 4 to 15 characters."
    );
    expect((await four.reads.handleAvailability('abcd')).available).toBe(true);
    const six = limited({ ...RULES, minLength: 6 });
    expect((await six.reads.handleAvailability('abcde')).message).toBe(
      "Usernames of 3 to 5 characters can't be claimed while $fake6529 is the 6529 Network's currency. Use 6 to 15 characters."
    );
    // Short names open: a 3 character handle is free like any other.
    const open = limited({ ...RULES, shortNamesOpen: true, minLength: 3 });
    expect(await open.reads.handleAvailability('abc')).toEqual({
      available: true,
      message: ANYONE
    });
  });

  it('answers a taken or invalid handle as before', async () => {
    const { reads } = limited();
    expect(await reads.handleAvailability('taken', W(2))).toEqual({
      available: false,
      message: 'This username is not available. Please choose a different one.'
    });
    const invalid = limited();
    invalid.gateway.getHandle.mockResolvedValue({
      handle: 'x',
      valid: false,
      available: false,
      status: 'invalid',
      principalId: null,
      since: null,
      reservedUntil: null
    });
    expect(await invalid.reads.handleAvailability('x')).toEqual({
      available: false,
      message: 'Invalid username. Use 3-15 letters, numbers, or underscores.'
    });
  });

  it('tells anyone not signed in the TDH bar and the wait', async () => {
    const { reads, gateway } = limited();
    expect(await reads.handleAvailability('newname')).toEqual({
      available: true,
      message: ANYONE
    });
    expect(gateway.getHandle).toHaveBeenCalledWith('newname', undefined);
    expect(gateway.getIdentityByWallet).not.toHaveBeenCalled();
  });

  it('tells a wallet in no identity, or in a merged one, the same', async () => {
    const none = limited();
    expect(await none.reads.handleAvailability('newname', W(9))).toEqual({
      available: true,
      message: expect.stringContaining('wallet linked to an active identity')
    });
    expect(none.gateway.getIdentityByWallet).toHaveBeenCalledWith(W(9));
    expect(none.gateway.getHandle).toHaveBeenCalledWith('newname', undefined);
    const merged = limited(
      RULES,
      ELIGIBLE,
      new Map([[P, chainIdentity({ mergedInto: Q })]])
    );
    expect(await merged.reads.handleAvailability('newname', W(2))).toEqual({
      available: true,
      message: expect.stringContaining('wallet linked to an active identity')
    });
    expect(merged.gateway.getHandle).toHaveBeenCalledWith('newname', undefined);
  });

  it('says a free 5 character handle is available to an identity that may claim', async () => {
    const { reads, gateway } = limited();
    expect(await reads.handleAvailability('abcde', W(2))).toEqual({
      available: true,
      message: 'Username is available.'
    });
    expect(gateway.getIdentityByWallet).toHaveBeenCalledWith(W(2));
    expect(gateway.getHandle).toHaveBeenCalledWith('abcde', { for: P });
  });

  it('says when an identity within its wait can claim again', async () => {
    const { reads } = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      nextClaimAt: Date.UTC(2027, 0, 8, 14, 5, 30),
      reason: 'wait'
    });
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message:
        "Your identity can't claim a new username before 8 January 2027, 14:05 UTC. One claim per 30 days."
    });
    const undated = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      reason: 'wait'
    });
    expect(await undated.reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message:
        "Your identity can't claim a new username yet. One claim per 30 days."
    });
  });

  it("gives the TDH an identity's seasoned wallets have against the bar", async () => {
    const { reads } = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      seasonedTdh: '250',
      reason: 'tdh'
    });
    expect(await reads.handleAvailability('newname', W(2))).toEqual({
      available: false,
      message:
        'Claiming a new username needs 1,000 TDH from wallets that have been in your identity for 30 days or were imported with it. Your identity has 250 TDH from those wallets. You can use your identity without a custom handle.'
    });
    const big = limited(
      { ...RULES, minTdh: '25000000', seasonDays: 45 },
      {
        ...ELIGIBLE,
        eligible: false,
        seasonedTdh: '1234567',
        minTdh: '25000000',
        reason: 'tdh'
      }
    );
    expect((await big.reads.handleAvailability('newname', W(2))).message).toBe(
      'Claiming a new username needs 25,000,000 TDH from wallets that have been in your identity for 45 days or were imported with it. Your identity has 1,234,567 TDH from those wallets. You can use your identity without a custom handle.'
    );
    // Without the TDH the node read: the bar alone.
    const unread = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      seasonedTdh: null,
      reason: 'tdh'
    });
    expect(await unread.reads.handleAvailability('newname', W(2))).toEqual({
      available: false,
      message:
        'Claiming a new username needs 1,000 TDH from wallets that have been in your identity for 30 days or were imported with it. You can use your identity without a custom handle.'
    });
  });

  it('does not suggest paying for an unchecked claim', async () => {
    const { reads } = limited(RULES, {
      ...ELIGIBLE,
      seasonedTdh: null,
      reason: 'tdh_unchecked'
    });
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message: expect.stringContaining('Try again before signing')
    });
  });

  const LEVEL_RULES = {
    minTdh: null,
    seasonDays: 0,
    minLevel: 6,
    claimWaitDays: 7,
    shortNamesOpen: false,
    minLength: 5,
    testPrefix: 't-',
    testDisplayPrefix: 'T-',
    testMinSuffix: 8,
    testMaxSuffix: 13
  } as const;

  const levelClaim: ChainHandleClaim = {
    ...ELIGIBLE,
    minTdh: null,
    seasonedTdh: null,
    minLevel: 6,
    level: 6,
    testEligible: true
  };

  it('requires a recheck for an unchecked regular name despite eligible true', async () => {
    const { reads } = limited(LEVEL_RULES, {
      ...levelClaim,
      reason: 'level_unchecked',
      level: null
    });
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message: expect.stringContaining('could not check your Level')
    });
  });

  it('uses per-name eligibility for regular, testnet and waiting claims', async () => {
    const check = (name: string, claim: ChainHandleClaim) =>
      limited(LEVEL_RULES, claim).reads.handleAvailability(name, W(1));
    expect(await check('newname', levelClaim)).toMatchObject({
      available: true
    });
    expect(
      await check('newname', {
        ...levelClaim,
        level: 5,
        eligible: false,
        reason: 'level'
      })
    ).toEqual({
      available: false,
      message: expect.stringContaining('Level 6. T- handles are available')
    });
    const testClaim = { ...levelClaim, minLevel: 0, level: null };
    expect(await check('t-test_123', testClaim)).toMatchObject({
      available: true
    });
    expect(
      await check('t-test_123', {
        ...testClaim,
        testEligible: false,
        eligible: false,
        reason: 'wait'
      })
    ).toEqual({
      available: false,
      message: expect.stringContaining('7 days')
    });
  });

  it('only confirms a reserved short name for its personalized take-back', async () => {
    const { reads, gateway } = limited(LEVEL_RULES);
    const reserved = {
      handle: 'ally',
      valid: true,
      available: false,
      status: 'reserved' as const,
      principalId: null,
      since: null,
      reservedUntil: '2000000000000',
      claimable: true,
      handleClaim: {
        ...levelClaim,
        takeBack: true,
        testEligible: false,
        level: 0
      }
    };
    gateway.getHandle.mockResolvedValue(reserved);
    expect(await reads.handleAvailability('ally', W(2))).toMatchObject({
      available: true
    });
    expect(gateway.getHandle).toHaveBeenCalledWith('ally', { for: P });
    expect(await reads.handleAvailability('ally')).toMatchObject({
      available: false
    });
    gateway.getHandle.mockResolvedValueOnce({ ...reserved, claimable: false });
    expect(await reads.handleAvailability('ally', W(2))).toMatchObject({
      available: false
    });
    gateway.getHandle.mockResolvedValueOnce({
      ...reserved,
      handleClaim: levelClaim
    });
    expect(await reads.handleAvailability('ally', W(2))).toMatchObject({
      available: false
    });
  });

  it('does not carry a finalized TDH approval across the Level switch', async () => {
    const { reads, gateway } = limited(LEVEL_RULES, ELIGIBLE);
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message: expect.stringContaining('Check again before signing')
    });
    gateway.getHandle.mockResolvedValueOnce({
      handle: 'newname',
      valid: true,
      available: true,
      status: 'free',
      principalId: null,
      since: null,
      reservedUntil: null,
      claimable: true,
      handleClaim: levelClaim
    });
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: true,
      message: 'Username is available.'
    });
  });

  it('keeps a finalized TDH refusal safe when the head has switched', async () => {
    const { reads } = limited(LEVEL_RULES, {
      ...ELIGIBLE,
      eligible: false,
      reason: 'tdh'
    });
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message: 'Handle requirements are changing. Check again before signing.'
    });
  });

  it('explains the testnet option on a level refusal', async () => {
    const { reads } = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      reason: 'level'
    });
    expect(await reads.handleAvailability('newname', W(1))).toEqual({
      available: false,
      message: expect.stringContaining('Level 6')
    });
  });

  it("gives the chain's 3 or 4 for the node's own short reason, whatever the head's rules say", async () => {
    // The head already says short names are open (minLength 3), while the
    // node, reading a finalized height, still holds a 4 character handle.
    const { reads } = limited(
      { ...RULES, shortNamesOpen: true, minLength: 3 },
      { ...ELIGIBLE, eligible: false, shortNamesOpen: false, reason: 'short' }
    );
    expect(await reads.handleAvailability('abcd', W(2))).toEqual({
      available: false,
      message: SHORT
    });
    // With short names closed at the head too, the reads' own check says it.
    const closed = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      reason: 'short'
    });
    expect(await closed.reads.handleAvailability('abcd', W(2))).toEqual({
      available: false,
      message: SHORT
    });
  });

  it("doesn't call a handle available on a reason it doesn't know", async () => {
    const { reads } = limited(RULES, {
      ...ELIGIBLE,
      eligible: false,
      reason: 'later' as ChainHandleClaim['reason']
    });
    expect(await reads.handleAvailability('newname', W(2))).toEqual({
      available: false,
      message: "Your identity can't claim this username now."
    });
  });

  it('asks a signed-in identity to retry when the node gives no claim', async () => {
    const { reads, gateway } = limited();
    // A node that ignores `for`: the handle alone.
    gateway.getHandle.mockImplementation(async (h) => ({
      handle: h,
      valid: true,
      available: true,
      status: 'free',
      principalId: null,
      since: null,
      reservedUntil: null
    }));
    expect(await reads.handleAvailability('newname', W(2))).toEqual({
      available: false,
      message: expect.stringContaining('Check again before signing')
    });
    expect(gateway.getHandle).toHaveBeenCalledWith('newname', { for: P });
  });

  it.each([
    [
      'an older node',
      new ChainGatewayError('no such route', 404, 'not_held', '/v1')
    ],
    [
      'a 404 without the node',
      new ChainGatewayError('a 404', 404, 'bad_answer', '/v1')
    ]
  ])('answers as before without handle rules from %s', async (_name, error) => {
    const { reads, gateway } = limited();
    gateway.getHandleRules.mockRejectedValue(error);
    for (const wallet of [null, W(2)]) {
      expect(await reads.handleAvailability('abc', wallet)).toEqual({
        available: true,
        message: 'Username is available.'
      });
    }
    expect(gateway.getIdentityByWallet).not.toHaveBeenCalled();
    expect(gateway.getHandle.mock.calls).toEqual([
      ['abc', undefined],
      ['abc', undefined]
    ]);
  });

  it('answers as before with no handle limits (before rule version 8)', async () => {
    const { reads, gateway } = limited(null);
    expect(await reads.handleAvailability('abc', W(2))).toEqual({
      available: true,
      message: 'Username is available.'
    });
    expect(gateway.getIdentityByWallet).not.toHaveBeenCalled();
  });

  it("answers the same 503 when the gateway can't give the rules, the identity or the handle", async () => {
    const timeout = new ChainGatewayError('slow', null, 'timeout', '/v1');
    // Only a 404 of the rules keeps the answer from before them.
    const unreadable = new ChainGatewayError('x', 200, 'bad_answer', '/v1');
    const notHeld = new ChainGatewayError('x', 404, 'not_held', '/v1');
    const failures: ((ctx: ReturnType<typeof limited>) => void)[] = [
      (ctx) => ctx.gateway.getHandleRules.mockRejectedValue(timeout),
      (ctx) => ctx.gateway.getHandleRules.mockRejectedValue(unreadable),
      (ctx) => ctx.gateway.getIdentityByWallet.mockRejectedValue(timeout),
      (ctx) => ctx.gateway.getIdentityByWallet.mockRejectedValue(notHeld),
      (ctx) => ctx.gateway.getHandle.mockRejectedValue(timeout),
      (ctx) => ctx.gateway.getHandle.mockRejectedValue(notHeld)
    ];
    for (const fail of failures) {
      const ctx = limited();
      fail(ctx);
      const refused = await ctx.reads
        .handleAvailability('newname', W(2))
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CustomApiCompliantException);
      expect((refused as CustomApiCompliantException).getStatusCode()).toBe(
        503
      );
      expect((refused as Error).message).toBe(
        "Handles can't be checked right now. Try again in a minute."
      );
      expect(ctx.shadow.mirror503).toHaveBeenCalledTimes(1);
      expect(ctx.rowsDb.getIdentityByHandle).not.toHaveBeenCalled();
    }
  });
});
