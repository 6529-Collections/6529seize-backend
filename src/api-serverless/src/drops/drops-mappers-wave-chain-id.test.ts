import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { AuthenticationContext } from '@/auth-context';
import { DropType } from '@/entities/IDrop';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { directMessageWaveDisplayService } from '@/api/waves/direct-message-wave-display.service';
import { wavesScopeService } from '@/waves-scope/waves-scope.service';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { DropsMappers } from './drops.mappers';

const ON_CHAIN_WAVE = 'on-chain-wave';
const SITE_WAVE = 'site-wave';
const WAVE_CHAIN_ID = `0x${'ab'.repeat(32)}`;

function aDropEntity(id: string, waveId: string): any {
  return {
    id,
    serial_no: 1,
    wave_id: waveId,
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
    hide_link_preview: false
  };
}

function aWaveEntity(id: string): any {
  return {
    id,
    name: id,
    picture: null,
    description_drop_id: `${id}-description`,
    created_by: 'creator',
    last_drop_time: 0,
    submission_type: null,
    chat_enabled: true,
    chat_group_id: null,
    chat_replies_open: false,
    voting_group_id: null,
    participation_group_id: null,
    admin_group_id: null,
    voting_credit_type: 'TDH',
    voting_credit_scope: 'WAVE',
    voting_credit_nfts: null,
    voting_period_start: null,
    voting_period_end: null,
    visibility_group_id: null,
    admin_drop_deletion_enabled: false,
    forbid_negative_votes: false
  };
}

function relatedData(entities: any[], mentionedWaves: any[] = []): any {
  return {
    dropsRanks: {},
    submissionDropsVotingRanges: {},
    mentions: [],
    mentionedGroups: [],
    mentionedWaves,
    referencedNfts: [],
    metadata: [],
    dropsVoteCounts: {},
    dropsTopVoters: {},
    dropMedia: {},
    dropAttachments: {},
    attachmentsById: {},
    dropsParts: entities.reduce(
      (acc, it) => ({
        ...acc,
        [it.id]: [
          {
            drop_id: it.id,
            drop_part_id: 1,
            content: 'hello',
            quoted_drop_id: null,
            quoted_drop_part_id: null
          }
        ]
      }),
      {}
    ),
    winDecisions: {},
    winningDropsTopRaters: {},
    winningDropsRatersCounts: {},
    winningDropsRatingsByVoter: {},
    subscribedActions: {},
    deletedDrops: {},
    allEntities: entities,
    weightedDropsRanks: {},
    weightedDropsRates: {},
    dropsInWavesWhereNegativeVotesAreNotAllowed: [],
    dropReactions: new Map(),
    boostsCount: {},
    boostsByAuthenticatedUser: new Set(),
    bookmarksByAuthenticatedUser: new Set(),
    dropPollsByDropId: {},
    rootDropNftLinksByDropId: {},
    authorSignedDropIds: new Set()
  };
}

function createMapper(entities: any[], data: any) {
  const wavesApiDb = {
    findWavesByIdsEligibleForRead: jest.fn(async (waveIds: string[]) =>
      waveIds.map((id) => aWaveEntity(id))
    ),
    getWavesByDropIds: jest.fn(async () =>
      Object.fromEntries(entities.map((it) => [it.id, aWaveEntity(it.wave_id)]))
    ),
    findWaveVotingCreditNftsByWaveIds: jest.fn().mockResolvedValue({}),
    whichOfWavesArePinnedByGivenProfile: jest.fn().mockResolvedValue(new Set())
  };
  const mapper = new DropsMappers(
    { getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([]) } as any,
    {
      getOverviewsByIds: jest.fn().mockResolvedValue({}),
      getDropResolvedIdentitiesByIds: jest.fn().mockResolvedValue({})
    } as any,
    null as any,
    wavesApiDb as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    { findWaveCurationsByWaveIds: jest.fn().mockResolvedValue([]) } as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    { getPresentations: jest.fn().mockResolvedValue({}) } as any
  );
  jest.spyOn(mapper as any, 'getAllDropsRelatedData').mockResolvedValue(data);
  return mapper;
}

describe('DropsMappers wave chain ids', () => {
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
    jest
      .spyOn(wavesScopeService, 'staysForDisplay')
      .mockImplementation(async (ids) => new Map(ids.map((id) => [id, true])));
    jest
      .spyOn(chainIdResolver, 'toChainIds')
      .mockImplementation(
        async (_kind, ids) =>
          new Map(
            ids
              .filter((id) => id === ON_CHAIN_WAVE)
              .map((id) => [id, WAVE_CHAIN_ID])
          )
      );
  });

  afterEach(() => jest.restoreAllMocks());

  it("gives each drop's wave its chain id from one lookup", async () => {
    const entities = [
      aDropEntity('drop-1', ON_CHAIN_WAVE),
      aDropEntity('drop-2', SITE_WAVE)
    ];
    const mapper = createMapper(entities, relatedData(entities));

    const drops = await mapper.convertToDropFulls({
      dropEntities: entities,
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(drops.map((it) => [it.id, it.wave.chain_id])).toEqual([
      ['drop-1', WAVE_CHAIN_ID],
      ['drop-2', null]
    ]);
    expect(chainIdResolver.toChainIds).toHaveBeenCalledWith(
      'wave',
      [ON_CHAIN_WAVE, SITE_WAVE],
      expect.anything()
    );
  });

  it('gives each mentioned wave its chain id from one lookup', async () => {
    const entities = [aDropEntity('drop-1', SITE_WAVE)];
    const mapper = createMapper(
      entities,
      relatedData(entities, [
        {
          drop_id: 'drop-1',
          wave_id: ON_CHAIN_WAVE,
          wave_name_in_content: 'On chain'
        },
        {
          drop_id: 'drop-1',
          wave_id: SITE_WAVE,
          wave_name_in_content: 'On site'
        }
      ])
    );

    const [drop] = await mapper.convertToDropsWithoutWaves(entities, {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(
      drop.mentioned_waves.map((it) => [it.wave_id, it.wave?.chain_id])
    ).toEqual([
      [ON_CHAIN_WAVE, WAVE_CHAIN_ID],
      [SITE_WAVE, null]
    ]);
    expect(chainIdResolver.toChainIds).toHaveBeenCalledTimes(1);
    expect(chainIdResolver.toChainIds).toHaveBeenCalledWith(
      'wave',
      [ON_CHAIN_WAVE, SITE_WAVE],
      expect.anything()
    );
  });
});
