import { env } from '@/env';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { AuthenticationContext } from '@/auth-context';
import { DropEntity, DropPartEntity, DropType } from '@/entities/IDrop';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { directMessageWaveDisplayService } from '@/api/waves/direct-message-wave-display.service';
import {
  ChainIdOutputContext,
  ChainIdOutputs
} from '@/chain-ids/chain-id-output';
import { DropsMappers } from './drops.mappers';

function aDropEntity(
  id: string,
  overrides: Partial<DropEntity> = {}
): DropEntity {
  return {
    id,
    serial_no: 1,
    wave_id: 'wave-1',
    author_id: `${id}-author`,
    created_at: 1,
    updated_at: null,
    title: null,
    parts_count: 1,
    drop_type: DropType.CHAT,
    reply_to_drop_id: null,
    reply_to_part_id: null,
    signature: null,
    is_additional_action_promised: null,
    hide_link_preview: false,
    ...overrides
  };
}

function aPart(dropId: string, quotedDropId?: string): DropPartEntity {
  return {
    drop_id: dropId,
    drop_part_id: 1,
    content: `${dropId} content`,
    quoted_drop_id: quotedDropId ?? null,
    quoted_drop_part_id: quotedDropId ? 1 : null,
    wave_id: 'wave-1'
  };
}

const PARENT_CHAIN_ID = `0x${'a'.repeat(64)}`;
const QUOTED_CHAIN_ID = `0x${'b'.repeat(64)}`;

// A chat reply that quotes an entry, its parent (an entry, also a root) and
// one more chat root.
const ENTITIES = [
  aDropEntity('root-reply', {
    reply_to_drop_id: 'parent',
    reply_to_part_id: 1
  }),
  aDropEntity('parent', { drop_type: DropType.PARTICIPATORY }),
  aDropEntity('quoted', { drop_type: DropType.WINNER }),
  aDropEntity('root-plain')
];
const PARTS: Record<string, DropPartEntity[]> = {
  'root-reply': [aPart('root-reply', 'quoted')],
  parent: [aPart('parent')],
  quoted: [aPart('quoted')],
  'root-plain': [aPart('root-plain')]
};

function createMapper() {
  const dropsDb = {
    getQuoteIds: jest.fn().mockResolvedValue(['quoted']),
    getDropsByIds: jest.fn().mockResolvedValue(ENTITIES),
    getDropsParts: jest.fn().mockResolvedValue(PARTS),
    findMentionsByDropIds: jest.fn().mockResolvedValue([]),
    findDropGroupMentionsByDropIds: jest.fn().mockResolvedValue([]),
    findMentionedWavesByDropIds: jest.fn().mockResolvedValue([]),
    findReferencedNftsByDropIds: jest.fn().mockResolvedValue([]),
    findMetadataByDropIds: jest.fn().mockResolvedValue([]),
    getDropMedia: jest.fn().mockResolvedValue({}),
    getWinDecisionsForDrops: jest.fn().mockResolvedValue({
      quoted: {
        ranking: 1,
        decision_time: 1,
        sale_time: null,
        sale_price: null,
        sale_price_currency: null,
        prizes: [],
        final_vote: 10
      }
    }),
    findDeletedDrops: jest.fn().mockResolvedValue({}),
    findCollapsedReplyRoots: jest.fn().mockResolvedValue({}),
    findDropIdsOfWavesWhereNegativeVotesAreNotAllowed: jest
      .fn()
      .mockResolvedValue([]),
    countBoostsOfGivenDrops: jest.fn().mockResolvedValue({})
  };
  const dropVotingDb = {
    getParticipationDropsRealtimeRanks: jest.fn().mockResolvedValue({}),
    findDropsTopContributors: jest.fn().mockResolvedValue({}),
    getTallyForDrops: jest.fn().mockResolvedValue({}),
    getWinningDropsTopRaters: jest.fn().mockResolvedValue({}),
    getWinningDropsRatersCount: jest.fn().mockResolvedValue({}),
    getTimeLockedDropsWeightedVotes: jest.fn().mockResolvedValue({}),
    getWeightedDropRates: jest.fn().mockResolvedValue({})
  };
  const moderationDb = { getPresentations: jest.fn().mockResolvedValue({}) };
  const authorSignaturesDb = {
    findAuthorSignedDropIds: jest.fn().mockResolvedValue(new Set<string>())
  };
  const entryChainIds = {
    toChainIds: jest.fn().mockResolvedValue(
      new Map([
        ['parent', PARENT_CHAIN_ID],
        ['quoted', QUOTED_CHAIN_ID]
      ])
    )
  };
  const mapper = new DropsMappers(
    { getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([]) } as any,
    {
      getOverviewsByIds: jest.fn().mockResolvedValue({}),
      getDropResolvedIdentitiesByIds: jest.fn().mockResolvedValue({})
    } as any,
    dropsDb as any,
    {
      findWavesByIdsEligibleForRead: jest
        .fn()
        .mockResolvedValue([{ id: 'wave-1' }]),
      findWaveVotingCreditNftsByWaveIds: jest.fn().mockResolvedValue({}),
      whichOfWavesArePinnedByGivenProfile: jest
        .fn()
        .mockResolvedValue(new Set())
    } as any,
    null as any,
    dropVotingDb as any,
    { findCreditLeftForVotingForDrops: jest.fn().mockResolvedValue({}) } as any,
    { getByDropIds: jest.fn().mockResolvedValue(new Map()) } as any,
    null as any,
    { findWaveCurationsByWaveIds: jest.fn().mockResolvedValue([]) } as any,
    { findByDropIds: jest.fn().mockResolvedValue([]) } as any,
    { findByCanonicalIds: jest.fn().mockResolvedValue([]) } as any,
    null as any,
    { getDropAttachments: jest.fn().mockResolvedValue({}) } as any,
    { findPollsByDropIds: jest.fn().mockResolvedValue({}) } as any,
    moderationDb as any,
    authorSignaturesDb,
    // As in production: the lenient output lookup around the resolver.
    new ChainIdOutputs(entryChainIds)
  );
  return { mapper, dropsDb, entryChainIds, moderationDb };
}

function mapRoots(
  mapper: DropsMappers,
  ctx: ChainIdOutputContext = {
    authenticationContext: AuthenticationContext.notAuthenticated()
  }
) {
  return mapper.convertToDropsWithoutWaves(
    ENTITIES.filter((it) => it.id.startsWith('root') || it.id === 'parent'),
    ctx
  );
}

describe('DropsMappers chain ids', () => {
  beforeEach(() => {
    jest.spyOn(memeCollaborationsDb, 'acceptedByDrops').mockResolvedValue({});
    jest
      .spyOn(memeCollaborationsDb, 'presentationByDrops')
      .mockResolvedValue({});
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set());
    jest
      .spyOn(profileWavesDb, 'findSelectedWaveIdsByWaveIds')
      .mockResolvedValue(new Set());
    jest
      .spyOn(
        directMessageWaveDisplayService,
        'resolveWaveDisplayByWaveIdForContext'
      )
      .mockResolvedValue({});
  });

  afterEach(() => jest.restoreAllMocks());

  it('gives entries, nested ones too, their chain id and chat drops null', async () => {
    const { mapper } = createMapper();

    const [rootReply, parent, rootPlain] = await mapRoots(mapper);

    expect(rootReply.chain_id).toBeNull();
    expect(rootReply.reply_to?.drop?.chain_id).toBe(PARENT_CHAIN_ID);
    expect(rootReply.parts[0].quoted_drop?.drop?.chain_id).toBe(
      QUOTED_CHAIN_ID
    );
    expect(parent.chain_id).toBe(PARENT_CHAIN_ID);
    expect(rootPlain.chain_id).toBeNull();
  });

  it('reports the standard edit deadline on roots and quoted drops', async () => {
    jest.spyOn(env, 'getIntOrNull').mockReturnValue(300_000);
    const { mapper } = createMapper();
    const [reply] = await mapRoots(mapper);
    expect(reply.editable_until).toBe(300_001);
    expect(reply.parts[0].quoted_drop?.drop?.editable_until).toBe(300_001);
  });

  it('looks up only the entries, once per response', async () => {
    const { mapper, entryChainIds } = createMapper();

    await mapRoots(mapper);

    expect(entryChainIds.toChainIds).toHaveBeenCalledTimes(1);
    const [kind, ids] = entryChainIds.toChainIds.mock.calls[0];
    expect(kind).toBe('entry');
    expect([...ids].sort((a: string, b: string) => a.localeCompare(b))).toEqual(
      ['parent', 'quoted']
    );
  });

  it('makes no lookup for a response of chat drops only', async () => {
    const { mapper, dropsDb, entryChainIds } = createMapper();
    const chatOnly = ENTITIES.filter((it) => it.id === 'root-plain');
    dropsDb.getQuoteIds.mockResolvedValue([]);
    dropsDb.getDropsByIds.mockResolvedValue(chatOnly);

    const [rootPlain] = await mapper.convertToDropsWithoutWaves(chatOnly, {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(rootPlain.chain_id).toBeNull();
    expect(entryChainIds.toChainIds).not.toHaveBeenCalled();
  });

  it('answers chain_id null when the chain id lookup fails', async () => {
    const { mapper, entryChainIds } = createMapper();
    entryChainIds.toChainIds.mockRejectedValue(new Error('lookup failed'));

    const [rootReply, parent] = await mapRoots(mapper);

    expect(parent.chain_id).toBeNull();
    expect(rootReply.reply_to?.drop?.chain_id).toBeNull();
    expect(rootReply.parts[0].quoted_drop?.drop?.chain_id).toBeNull();
  });

  it('fails the response when the lookup fails under a strict context', async () => {
    const { mapper, entryChainIds } = createMapper();
    entryChainIds.toChainIds.mockRejectedValue(new Error('lookup failed'));

    await expect(
      mapRoots(mapper, {
        authenticationContext: AuthenticationContext.notAuthenticated(),
        strictChainIdOutputs: true
      })
    ).rejects.toThrow('lookup failed');
  });

  it('hides the chain id of an entry the viewer may not see', async () => {
    const { mapper, moderationDb } = createMapper();
    moderationDb.getPresentations.mockResolvedValue({
      parent: {
        viewer: { author_blocked: false, drop_hidden: false },
        moderation: { status: 'MODERATOR_REMOVED', can_view: false }
      }
    });

    const [rootReply, parent] = await mapRoots(mapper);

    expect(parent.moderation).toMatchObject({ can_view: false });
    expect(parent.chain_id).toBeNull();
    expect(rootReply.reply_to?.drop?.chain_id).toBeNull();
    expect(rootReply.parts[0].quoted_drop?.drop?.chain_id).toBe(
      QUOTED_CHAIN_ID
    );
  });

  it('hides the chain id of an entry whose author is anonymous', async () => {
    const { mapper } = createMapper();
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set(['parent']));

    const [rootReply, parent] = await mapRoots(mapper);

    expect(parent.author).toMatchObject({ is_anonymous: true });
    expect(parent.chain_id).toBeNull();
    expect(rootReply.reply_to?.drop?.chain_id).toBeNull();
    expect(rootReply.parts[0].quoted_drop?.drop?.chain_id).toBe(
      QUOTED_CHAIN_ID
    );
  });
});
