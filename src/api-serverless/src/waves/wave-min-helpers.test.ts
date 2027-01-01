import {
  mapWaveToApiWaveMin,
  WaveMinSource
} from '@/api/waves/wave-min.helpers';

describe('mapWaveToApiWaveMin', () => {
  function wave(overrides: Partial<WaveMinSource> = {}): WaveMinSource {
    return {
      id: 'wave-1',
      name: 'Wave 1',
      picture: null,
      description_drop_id: 'description-drop',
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
      forbid_negative_votes: false,
      ...overrides
    };
  }

  it('says whether the wave stays on 6529.io', () => {
    const map = (staysOnSite: boolean) =>
      mapWaveToApiWaveMin({
        wave: wave(),
        displayByWaveId: {},
        groupIdsUserIsEligibleFor: [],
        noRightToVote: false,
        noRightToParticipate: false,
        pinned: false,
        identityWave: false,
        authenticatedProfileId: null,
        staysOnSite,
        chainId: null
      }).stays_on_site;
    expect(map(true)).toBe(true);
    expect(map(false)).toBe(false);
  });

  it('gives the wave its chain id, or null while it is not on the chain', () => {
    const map = (chainId: string | null) =>
      mapWaveToApiWaveMin({
        wave: wave(),
        displayByWaveId: {},
        groupIdsUserIsEligibleFor: [],
        noRightToVote: false,
        noRightToParticipate: false,
        pinned: false,
        identityWave: false,
        authenticatedProfileId: null,
        staysOnSite: false,
        chainId
      }).chain_id;
    const chainId = `0x${'0a'.repeat(32)}`;
    expect(map(chainId)).toBe(chainId);
    expect(map(null)).toBeNull();
  });

  it('sets authenticated_user_admin when the authenticated user created the wave', () => {
    const mapped = mapWaveToApiWaveMin({
      wave: wave(),
      displayByWaveId: {},
      groupIdsUserIsEligibleFor: [],
      noRightToVote: false,
      noRightToParticipate: false,
      pinned: false,
      identityWave: false,
      authenticatedProfileId: 'creator',
      staysOnSite: false,
      chainId: null
    });

    expect(mapped.authenticated_user_admin).toBe(true);
  });

  it('lets outsiders reply only when the wave opens replies', () => {
    const map = (chatRepliesOpen: boolean) =>
      mapWaveToApiWaveMin({
        wave: wave({
          chat_group_id: 'dev-team',
          chat_replies_open: chatRepliesOpen
        }),
        displayByWaveId: {},
        groupIdsUserIsEligibleFor: [],
        noRightToVote: false,
        noRightToParticipate: false,
        pinned: false,
        identityWave: false,
        authenticatedProfileId: 'viewer',
        staysOnSite: false,
        chainId: null
      });

    expect(map(true)).toMatchObject({
      authenticated_user_eligible_to_chat: false,
      authenticated_user_eligible_to_reply: true,
      authenticated_user_can_delete_replies: false
    });
    expect(map(false)).toMatchObject({
      authenticated_user_eligible_to_chat: false,
      authenticated_user_eligible_to_reply: false
    });
  });

  it('maps card-set TDH config into ApiWaveMin', () => {
    const mapped = mapWaveToApiWaveMin({
      wave: wave({
        voting_credit_type: 'CARD_SET_TDH',
        voting_credit_nfts: [
          {
            contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
            tokenId: 1
          },
          {
            contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
            tokenId: 2
          }
        ]
      }),
      displayByWaveId: {},
      groupIdsUserIsEligibleFor: [],
      noRightToVote: false,
      noRightToParticipate: false,
      pinned: false,
      identityWave: false,
      authenticatedProfileId: 'creator',
      staysOnSite: false,
      chainId: null
    });

    expect(mapped.voting_credit_nfts).toEqual([
      {
        contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
        token_id: 1
      },
      {
        contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
        token_id: 2
      }
    ]);
    expect(mapped.voting_credit_scope).toBe('WAVE');
  });
});
