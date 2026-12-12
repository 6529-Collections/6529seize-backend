import 'reflect-metadata';
import { ChainIdentity } from '@/chain-gateway/chain-gateway.types';
import {
  CHAIN_DECISIONS_TABLE,
  CHAIN_ENTRIES_TABLE,
  CHAIN_GROUPS_TABLE,
  CHAIN_WAVES_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITIONS_TABLE,
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  USER_GROUPS_TABLE,
  WAVES_CHAIN_INDEX_STATE_TABLE
} from '@/constants';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed, Seed } from '@/tests/_setup/seed';
import {
  anIdentity,
  aRandomIdentityKey,
  withIdentities
} from '@/tests/fixtures/identity.fixture';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import {
  groupShortIdOf,
  nativeCompetitionId
} from '@/waves-chain-mirror/waves-chain-mirror.ids';
import { ChainIdResolver, ChainIdResolverDeps } from './chain-id.resolver';

const cid = (n: string) => `0x${n.padStart(64, '0')}`;
const NETWORK = cid('beef');
const OTHER_NETWORK = cid('dead');

// Waves
const W_IMPORTED = cid('a1');
const W_IMPORTED_SITE = '0b1c2d3e-0000-4000-8000-0000000000a1';
const W_NATIVE = cid('a2');
const W_NATIVE_WITH_LEGACY = cid('a3');
const W_NATIVE_LEGACY_SITE = '0b1c2d3e-0000-4000-8000-0000000000a3';

// Entries
const D_IMPORTED = cid('d1');
const D_NATIVE = cid('d2');
const COMP_IMPORTED = '6f1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5a61';
const COMP_NATIVE = nativeCompetitionId(D_NATIVE);
const COMP_WITH_OWN_CHAIN_ID = '6f1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5a63';
const D_OWN = cid('d3');
const E_IMPORTED = cid('e1');
const E_IMPORTED_DROP = '7a1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5ae1';
const E_NATIVE = cid('e2');
const E_SHARED_1 = cid('e3');
const E_SHARED_2 = cid('e4');
const E_SHARED_DROP = '7a1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5ae3';
const ROW_IMPORTED = '8b1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5ae1';
const ROW_NATIVE = '8b1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5ae2';

// Groups
const U_ONE = '1f6e2a4c-1d3b-4c5a-8e7f-9a0b1c2d3e41';
const U_SHARED = '1f6e2a4c-1d3b-4c5a-8e7f-9a0b1c2d3e42';
const U_UNFILLED = '1f6e2a4c-1d3b-4c5a-8e7f-9a0b1c2d3e43';
const G_ONE_SITE = `Group-One-${groupShortIdOf(U_ONE)}`;
const G_SHARED_A = `shared-a-${groupShortIdOf(U_SHARED)}`;
const G_SHARED_B = `shared-b-${groupShortIdOf(U_SHARED)}`;
const G_UNFILLED_SITE = `unfilled-${groupShortIdOf(U_UNFILLED)}`;
const G_ONE = cid('c1');
const G_SHARED = cid('c2');
const G_NATIVE = cid('c3');
const G_UNFILLED = cid('c4');

// Identities
const P_LIVE = cid('f1');
const P_MERGED = cid('f2');
const P_SURVIVOR = cid('f3');
const P_CLOSED = cid('f4');
const P_UNWRITTEN = cid('f5');
const P_MERGED_TWICE = cid('f6');
const P_GATEWAY_DOWN = cid('f7');
const liveKey = aRandomIdentityKey();
const survivorKey = aRandomIdentityKey();
const PROFILE_MERGED = '9c1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5af2';
const PROFILE_CLOSED = '9c1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5af4';
const PROFILE_UNWRITTEN = '9c1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5af5';
const PROFILE_MERGED_TWICE = '9c1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5af6';
const PROFILE_GATEWAY_DOWN = '9c1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5af7';

const chainRow = { height: 1, generation: 0, data: {} };

function indexState(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    name: 'waves',
    last_full_at: 1,
    network: NETWORK.toUpperCase().replace('0X', '0x'),
    updated_at: 1,
    ...overrides
  };
}

function mirrorState(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'identity',
    placeholders_at: 1,
    chain_id: NETWORK,
    updated_at: 1,
    ...overrides
  };
}

const wave = (wave_id: string, legacy_id: string | null, origin: string) => ({
  wave_id,
  legacy_id,
  origin,
  status: 'open',
  members_only: false,
  ...chainRow
});

const entry = (
  entry_id: string,
  legacy_id: string | null,
  decision_id: string,
  origin: string
) => ({
  entry_id,
  legacy_id,
  decision_id,
  origin,
  author: P_LIVE,
  status: 'active',
  total: '0',
  ...chainRow
});

const decision = (
  decision_id: string,
  legacy_id: string | null,
  origin: string
) => ({
  decision_id,
  legacy_id,
  origin,
  wave_id: W_IMPORTED,
  status: 'published',
  kind: 'rank',
  next_result_time: 0,
  due: false,
  ...chainRow
});

const chainGroup = (
  group_id: string,
  legacy_id: string | null,
  origin: string
) => ({ group_id, legacy_id, origin, version: 1, ...chainRow });

const principal = (principal_id: string, profile_id: string) => ({
  principal_id,
  profile_id,
  origin: 'LEGACY',
  created_at: 1
});

const competition = (id: string, chain_id: string | null) => ({
  id,
  wave_id: W_IMPORTED_SITE,
  chain_id,
  type: 'RANK',
  lifecycle: 'PUBLISHED',
  title: 'A competition',
  participation_config: {},
  voting_config: {},
  decision_config: {},
  winner_config: {},
  outcome_config: [],
  created_at: 1,
  updated_at: 1
});

const competitionEntry = (
  id: string,
  competition_id: string,
  drop_id: string
) => ({
  id,
  competition_id,
  wave_id: W_IMPORTED_SITE,
  drop_id,
  submitter_id: liveKey.profile_id,
  status: 'ACTIVE',
  config_version: 1,
  submitted_at: 1
});

const chainSeeds: Seed[] = [
  {
    table: CHAIN_WAVES_TABLE,
    rows: [
      wave(W_IMPORTED, W_IMPORTED_SITE, 'legacy'),
      wave(W_NATIVE, null, 'native'),
      wave(W_NATIVE_WITH_LEGACY, W_NATIVE_LEGACY_SITE, 'native')
    ]
  },
  {
    table: CHAIN_DECISIONS_TABLE,
    rows: [
      decision(D_IMPORTED, COMP_IMPORTED, 'legacy'),
      decision(D_NATIVE, null, 'native')
    ]
  },
  {
    table: CHAIN_ENTRIES_TABLE,
    rows: [
      entry(E_IMPORTED, E_IMPORTED_DROP, D_IMPORTED, 'legacy'),
      entry(E_NATIVE, null, D_NATIVE, 'native'),
      entry(E_SHARED_1, E_SHARED_DROP, D_IMPORTED, 'legacy'),
      entry(E_SHARED_2, E_SHARED_DROP, D_NATIVE, 'legacy')
    ]
  },
  {
    table: CHAIN_GROUPS_TABLE,
    rows: [
      chainGroup(G_ONE, U_ONE, 'legacy'),
      chainGroup(G_SHARED, U_SHARED, 'legacy'),
      chainGroup(G_NATIVE, null, 'native'),
      chainGroup(G_UNFILLED, U_UNFILLED, 'legacy')
    ]
  },
  withUserGroups([
    aUserGroup(
      { is_direct_message: false, chain_legacy_uuid: U_ONE },
      { id: G_ONE_SITE, name: 'one' }
    ),
    aUserGroup(
      { is_direct_message: false, chain_legacy_uuid: U_SHARED },
      { id: G_SHARED_A, name: 'shared a' }
    ),
    aUserGroup(
      { is_direct_message: false, chain_legacy_uuid: U_SHARED },
      { id: G_SHARED_B, name: 'shared b' }
    ),
    aUserGroup(
      { is_direct_message: false, chain_legacy_uuid: null },
      { id: G_UNFILLED_SITE, name: 'unfilled' }
    ),
    aUserGroup(
      { is_direct_message: false, chain_legacy_uuid: null },
      { id: G_NATIVE, name: 'native' }
    )
  ]),
  {
    table: IDENTITY_CHAIN_PRINCIPALS_TABLE,
    rows: [
      principal(P_LIVE, liveKey.profile_id),
      principal(P_MERGED, PROFILE_MERGED),
      principal(P_SURVIVOR, survivorKey.profile_id),
      principal(P_CLOSED, PROFILE_CLOSED),
      principal(P_UNWRITTEN, PROFILE_UNWRITTEN),
      principal(P_MERGED_TWICE, PROFILE_MERGED_TWICE),
      principal(P_GATEWAY_DOWN, PROFILE_GATEWAY_DOWN)
    ]
  },
  withIdentities([anIdentity({}, liveKey), anIdentity({}, survivorKey)]),
  {
    table: COMPETITIONS_TABLE,
    rows: [
      competition(COMP_IMPORTED, null),
      competition(COMP_NATIVE, D_NATIVE),
      competition(COMP_WITH_OWN_CHAIN_ID, D_OWN)
    ]
  },
  {
    table: COMPETITION_ENTRIES_TABLE,
    rows: [
      competitionEntry(ROW_IMPORTED, COMP_IMPORTED, E_IMPORTED_DROP),
      competitionEntry(ROW_NATIVE, COMP_IMPORTED, E_NATIVE)
    ]
  }
];

function anIdentityOnChain(
  principalId: string,
  overrides: Partial<ChainIdentity> = {}
): ChainIdentity {
  return {
    principalId,
    mergedInto: null,
    status: 'active',
    wallets: ['0x0000000000000000000000000000000000000001'],
    ...overrides
  } as unknown as ChainIdentity;
}

const onChain: Record<string, ChainIdentity> = {
  [P_MERGED]: anIdentityOnChain(P_MERGED, {
    mergedInto: P_SURVIVOR.toUpperCase().replace('0X', '0x'),
    wallets: []
  }),
  [P_SURVIVOR]: anIdentityOnChain(P_SURVIVOR),
  [P_CLOSED]: anIdentityOnChain(P_CLOSED, { status: 'closed' }),
  [P_UNWRITTEN]: anIdentityOnChain(P_UNWRITTEN),
  [P_MERGED_TWICE]: anIdentityOnChain(P_MERGED_TWICE, {
    mergedInto: P_MERGED,
    wallets: []
  })
};

function aResolver(
  overrides: Partial<{
    wavesNetwork: string | null;
    identityNetwork: string | null;
  }> = {}
) {
  const getIdentityByPrincipal = jest.fn(async (id: string) => {
    if (id === P_GATEWAY_DOWN) throw new Error('gateway down');
    return onChain[id] ?? null;
  });
  const deps: ChainIdResolverDeps = {
    wavesNetwork: () =>
      'wavesNetwork' in overrides ? overrides.wavesNetwork! : NETWORK,
    identityNetwork: () =>
      'identityNetwork' in overrides ? overrides.identityNetwork! : NETWORK,
    gateway: () => ({ getIdentityByPrincipal, lastSeenNetwork: () => null })
  };
  return {
    resolver: new ChainIdResolver(() => sqlExecutor, deps),
    getIdentityByPrincipal
  };
}

const ctx: RequestContext = {};
const upper = (chainId: string) => `0x${chainId.slice(2).toUpperCase()}`;

describeWithSeed(
  'ChainIdResolver',
  [
    { table: WAVES_CHAIN_INDEX_STATE_TABLE, rows: [indexState()] },
    { table: IDENTITY_CHAIN_MIRROR_STATE_TABLE, rows: [mirrorState()] },
    ...chainSeeds
  ],
  () => {
    const { resolver, getIdentityByPrincipal } = aResolver();

    afterEach(() => getIdentityByPrincipal.mockClear());

    it('answers an empty list with an empty map', async () => {
      for (const kind of [
        'wave',
        'group',
        'entry',
        'competition',
        'identity'
      ] as const) {
        expect(await resolver.toSiteIds(kind, [], ctx)).toEqual(new Map());
        expect(await resolver.toChainIds(kind, [], ctx)).toEqual(new Map());
        expect(await resolver.toChainIds(kind, ['  '], ctx)).toEqual(new Map());
      }
    });

    describe('waves', () => {
      it('maps chain ids to 6529.io ids: imported, native, unknown, uppercase', async () => {
        expect(
          await resolver.toSiteIds(
            'wave',
            [upper(W_IMPORTED), W_NATIVE, cid('99'), 'not-an-id'],
            ctx
          )
        ).toEqual(
          new Map([
            [W_IMPORTED, W_IMPORTED_SITE],
            [W_NATIVE, W_NATIVE]
          ])
        );
      });

      it('maps 6529.io ids to chain ids: imported, native, unknown, mixed case', async () => {
        const unknown = '0b1c2d3e-0000-4000-8000-0000000000ff';
        expect(
          await resolver.toChainIds(
            'wave',
            [W_IMPORTED_SITE.toUpperCase(), upper(W_NATIVE), unknown],
            ctx
          )
        ).toEqual(
          new Map([
            [W_IMPORTED_SITE.toUpperCase(), W_IMPORTED],
            [upper(W_NATIVE), W_NATIVE]
          ])
        );
      });

      it('counts a legacy id only on a row the import made', async () => {
        expect(
          await resolver.toChainIds('wave', [W_NATIVE_LEGACY_SITE], ctx)
        ).toEqual(new Map());
        expect(
          await resolver.toSiteIds('wave', [W_NATIVE_WITH_LEGACY], ctx)
        ).toEqual(new Map([[W_NATIVE_WITH_LEGACY, W_NATIVE_WITH_LEGACY]]));
      });
    });

    describe('entries', () => {
      it('maps chain ids to drop ids', async () => {
        expect(
          await resolver.toSiteIds(
            'entry',
            [E_IMPORTED, upper(E_NATIVE), cid('98'), E_SHARED_1],
            ctx
          )
        ).toEqual(
          new Map([
            [E_IMPORTED, E_IMPORTED_DROP],
            [E_NATIVE, E_NATIVE],
            [E_SHARED_1, E_SHARED_DROP]
          ])
        );
      });

      it('maps drop ids to chain ids; a drop two chain entries claim has none', async () => {
        expect(
          await resolver.toChainIds(
            'entry',
            [E_IMPORTED_DROP, E_NATIVE, E_SHARED_DROP, 'no-such-drop'],
            ctx
          )
        ).toEqual(
          new Map([
            [E_IMPORTED_DROP, E_IMPORTED],
            [E_NATIVE, E_NATIVE]
          ])
        );
      });

      it('maps chain entry ids to competition entry rows', async () => {
        expect(
          await resolver.competitionEntryIds(
            COMP_IMPORTED,
            [upper(E_IMPORTED), E_NATIVE, cid('97'), 'nope'],
            ctx
          )
        ).toEqual(
          new Map([
            [E_IMPORTED, ROW_IMPORTED],
            [E_NATIVE, ROW_NATIVE]
          ])
        );
        expect(
          await resolver.competitionEntryIds(COMP_NATIVE, [E_IMPORTED], ctx)
        ).toEqual(new Map());
        expect(
          await resolver.competitionEntryIds(COMP_IMPORTED, [], ctx)
        ).toEqual(new Map());
      });
    });

    describe('competitions', () => {
      it('maps decision ids: its own row, imported to its own id; an unknown one to none', async () => {
        expect(
          await resolver.toSiteIds(
            'competition',
            [upper(D_IMPORTED), D_NATIVE, D_OWN, cid('96')],
            ctx
          )
        ).toEqual(
          new Map([
            [D_IMPORTED, COMP_IMPORTED],
            [D_NATIVE, COMP_NATIVE],
            [D_OWN, COMP_WITH_OWN_CHAIN_ID]
          ])
        );
      });

      it('maps competition ids to chain ids, the row of its own first', async () => {
        expect(
          await resolver.toChainIds(
            'competition',
            [
              COMP_IMPORTED,
              COMP_NATIVE,
              COMP_WITH_OWN_CHAIN_ID,
              '6f1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5aff'
            ],
            ctx
          )
        ).toEqual(
          new Map([
            [COMP_IMPORTED, D_IMPORTED],
            [COMP_NATIVE, D_NATIVE],
            [COMP_WITH_OWN_CHAIN_ID, D_OWN]
          ])
        );
      });
    });

    describe('groups', () => {
      it('maps chain ids to the group whose stored UUID matches', async () => {
        expect(
          await resolver.toSiteIds(
            'group',
            [upper(G_ONE), G_NATIVE, G_SHARED, G_UNFILLED, cid('95')],
            ctx
          )
        ).toEqual(
          new Map([
            [G_ONE, G_ONE_SITE],
            [G_NATIVE, G_NATIVE]
          ])
        );
      });

      it('maps group ids by the derived UUID, without the stored column, except a shared one', async () => {
        expect(
          await resolver.toChainIds(
            'group',
            [
              G_ONE_SITE,
              G_UNFILLED_SITE,
              G_NATIVE,
              G_SHARED_A,
              G_SHARED_B,
              'no-such-group'
            ],
            ctx
          )
        ).toEqual(
          new Map([
            [G_ONE_SITE, G_ONE],
            [G_UNFILLED_SITE, G_UNFILLED],
            [G_NATIVE, G_NATIVE]
          ])
        );
      });

      it('maps no group of a batch whose ids derive one UUID', async () => {
        const sameUuid = `other-${groupShortIdOf(U_UNFILLED)}`;
        expect(
          await resolver.toChainIds(
            'group',
            [G_UNFILLED_SITE, sameUuid, G_ONE_SITE],
            ctx
          )
        ).toEqual(new Map([[G_ONE_SITE, G_ONE]]));
      });

      it('ignores direct message groups', async () => {
        await sqlExecutor.execute(
          `update ${USER_GROUPS_TABLE} set is_direct_message = true where id = :id`,
          { id: G_ONE_SITE }
        );
        expect(await resolver.toSiteIds('group', [G_ONE], ctx)).toEqual(
          new Map()
        );
      });
    });

    describe('identities', () => {
      it('maps profile ids to principals', async () => {
        expect(
          await resolver.toChainIds(
            'identity',
            [
              liveKey.profile_id.toUpperCase(),
              PROFILE_MERGED,
              '9c1c2a5e-3b4d-4e8f-9a0b-1c2d3e4f5aff'
            ],
            ctx
          )
        ).toEqual(
          new Map([
            [liveKey.profile_id.toUpperCase(), P_LIVE],
            [PROFILE_MERGED, P_MERGED]
          ])
        );
      });

      it('maps a written principal to its profile without asking the chain', async () => {
        expect(
          await resolver.toSiteIds(
            'identity',
            [upper(P_LIVE), P_SURVIVOR, cid('94')],
            ctx
          )
        ).toEqual(
          new Map([
            [P_LIVE, liveKey.profile_id],
            [P_SURVIVOR, survivorKey.profile_id]
          ])
        );
        expect(getIdentityByPrincipal).not.toHaveBeenCalled();
      });

      it('resolves a merged principal to the identity it was merged into', async () => {
        expect(
          await resolver.toSiteIds('identity', [P_MERGED, P_MERGED_TWICE], ctx)
        ).toEqual(
          new Map([
            [P_MERGED, survivorKey.profile_id],
            [P_MERGED_TWICE, survivorKey.profile_id]
          ])
        );
        // Each principal on the way is asked once.
        expect(getIdentityByPrincipal).toHaveBeenCalledTimes(3);
      });

      it('leaves out a closed principal', async () => {
        expect(await resolver.toSiteIds('identity', [P_CLOSED], ctx)).toEqual(
          new Map()
        );
      });

      it('keeps the mapping of a live principal the mirror has not written yet, or when the chain cannot say', async () => {
        expect(
          await resolver.toSiteIds(
            'identity',
            [P_UNWRITTEN, P_GATEWAY_DOWN],
            ctx
          )
        ).toEqual(
          new Map([
            [P_UNWRITTEN, PROFILE_UNWRITTEN],
            [P_GATEWAY_DOWN, PROFILE_GATEWAY_DOWN]
          ])
        );
      });
    });

    it('reads nothing of the other network', async () => {
      const other = aResolver({
        wavesNetwork: OTHER_NETWORK,
        identityNetwork: OTHER_NETWORK
      }).resolver;
      expect(await other.toSiteIds('wave', [W_IMPORTED], ctx)).toEqual(
        new Map()
      );
      expect(await other.toChainIds('wave', [W_IMPORTED_SITE], ctx)).toEqual(
        new Map()
      );
      expect(await other.toChainIds('group', [G_ONE_SITE], ctx)).toEqual(
        new Map()
      );
      expect(
        await other.toSiteIds('competition', [D_IMPORTED, D_NATIVE], ctx)
      ).toEqual(new Map([[D_NATIVE, COMP_NATIVE]]));
      expect(
        await other.competitionEntryIds(COMP_IMPORTED, [E_IMPORTED], ctx)
      ).toEqual(new Map());
      expect(await other.toSiteIds('identity', [P_LIVE], ctx)).toEqual(
        new Map()
      );
      expect(
        await other.toChainIds('identity', [liveKey.profile_id], ctx)
      ).toEqual(new Map());
    });

    it('reads any network when none is expected', async () => {
      const any = aResolver({
        wavesNetwork: null,
        identityNetwork: null
      }).resolver;
      expect(await any.toSiteIds('wave', [W_IMPORTED], ctx)).toEqual(
        new Map([[W_IMPORTED, W_IMPORTED_SITE]])
      );
      expect(await any.toSiteIds('identity', [P_LIVE], ctx)).toEqual(
        new Map([[P_LIVE, liveKey.profile_id]])
      );
    });
  }
);

describeWithSeed(
  'ChainIdResolver before the chain index has read in full, and before the identity mirror listed its placeholders',
  [
    {
      table: WAVES_CHAIN_INDEX_STATE_TABLE,
      rows: [indexState({ last_full_at: null })]
    },
    {
      table: IDENTITY_CHAIN_MIRROR_STATE_TABLE,
      rows: [mirrorState({ placeholders_at: null })]
    },
    ...chainSeeds
  ],
  () => {
    const { resolver } = aResolver();

    it('counts the chain index rows already read', async () => {
      expect(await resolver.toSiteIds('wave', [W_IMPORTED], ctx)).toEqual(
        new Map([[W_IMPORTED, W_IMPORTED_SITE]])
      );
      expect(
        await resolver.toChainIds('entry', [E_IMPORTED_DROP], ctx)
      ).toEqual(new Map([[E_IMPORTED_DROP, E_IMPORTED]]));
      expect(await resolver.toChainIds('group', [G_ONE_SITE], ctx)).toEqual(
        new Map([[G_ONE_SITE, G_ONE]])
      );
      expect(
        await resolver.toSiteIds('competition', [D_IMPORTED], ctx)
      ).toEqual(new Map([[D_IMPORTED, COMP_IMPORTED]]));
    });

    it('counts no identity row', async () => {
      expect(await resolver.toSiteIds('identity', [P_LIVE], ctx)).toEqual(
        new Map()
      );
      expect(
        await resolver.toChainIds('identity', [liveKey.profile_id], ctx)
      ).toEqual(new Map());
    });
  }
);

describeWithSeed(
  'ChainIdResolver without the chain state rows',
  chainSeeds,
  () => {
    const { resolver } = aResolver({
      wavesNetwork: null,
      identityNetwork: null
    });

    it('finds no import rows, and gives native ids back as they are', async () => {
      expect(await resolver.toSiteIds('wave', [W_IMPORTED], ctx)).toEqual(
        new Map()
      );
      expect(
        await resolver.toChainIds('wave', [W_IMPORTED_SITE, W_NATIVE], ctx)
      ).toEqual(new Map([[W_NATIVE, W_NATIVE]]));
      expect(
        await resolver.toChainIds('entry', [E_IMPORTED_DROP], ctx)
      ).toEqual(new Map());
      expect(
        await resolver.toChainIds('group', [G_ONE_SITE, G_NATIVE], ctx)
      ).toEqual(new Map([[G_NATIVE, G_NATIVE]]));
      expect(
        await resolver.competitionEntryIds(COMP_IMPORTED, [E_IMPORTED], ctx)
      ).toEqual(new Map());
      expect(
        await resolver.toChainIds('identity', [liveKey.profile_id], ctx)
      ).toEqual(new Map());
    });

    it('knows only the competitions whose row carries the chain id, guessing none', async () => {
      expect(
        await resolver.toSiteIds(
          'competition',
          [D_IMPORTED, D_NATIVE, D_OWN, cid('93')],
          ctx
        )
      ).toEqual(
        new Map([
          [D_NATIVE, COMP_NATIVE],
          [D_OWN, COMP_WITH_OWN_CHAIN_ID]
        ])
      );
      expect(
        await resolver.toChainIds(
          'competition',
          [COMP_IMPORTED, COMP_NATIVE],
          ctx
        )
      ).toEqual(new Map([[COMP_NATIVE, D_NATIVE]]));
    });
  }
);
