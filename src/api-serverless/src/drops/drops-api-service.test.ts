jest.mock('@/api/api-helpers', () => ({
  giveReadReplicaTimeToCatchUp: jest.fn().mockResolvedValue(undefined)
}));

import { AuthenticationContext } from '@/auth-context';
import { directMessageWaveDisplayService } from '@/api/waves/direct-message-wave-display.service';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { wavesApiDb } from '../waves/waves.api.db';
import { ApiDropSearchStrategy } from '../generated/models/ApiDropSearchStrategy';
import { DropsApiService } from './drops.api.service';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { PageSortDirection } from '@/api/page-request';
import { LeaderboardSort } from '@/drops/drops.db';
import { userNotifier } from '@/notifications/user.notifier';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import { WaveType } from '@/entities/IWave';
import { DropType } from '@/entities/IDrop';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { ApiLightDrop } from '@/api/generated/models/ApiLightDrop';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';
import { mapDropMedia } from '@/api/drops/drop-media.mapper';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

// Waves scope lookups read the database; here every wave moves.
beforeEach(() => {
  stubWavesScope();
});

describe('DropsApiService', () => {
  function makeWave(overrides: Record<string, unknown> = {}) {
    return {
      id: 'wave-1',
      name: 'Wave 1',
      picture: null,
      description_drop_id: 'description-drop-1',
      created_by: 'creator-1',
      last_drop_time: 1,
      submission_type: null,
      chat_enabled: false,
      chat_group_id: null,
      voting_group_id: null,
      participation_group_id: null,
      admin_group_id: null,
      voting_credit_type: 'TDH',
      voting_credit_scope: 'WAVE',
      voting_period_start: null,
      voting_period_end: null,
      visibility_group_id: null,
      admin_drop_deletion_enabled: false,
      forbid_negative_votes: false,
      time_lock_ms: null,
      type: 'APPROVE',
      ...overrides
    };
  }

  function makeApiDrop({
    authorId = 'profile-1',
    waveId = 'wave-1'
  }: {
    authorId?: string;
    waveId?: string;
  } = {}) {
    return {
      id: 'drop-1',
      author: { id: authorId },
      wave: { id: waveId, visibility_group_id: null }
    } as ApiDrop;
  }

  function createService({
    curation = {
      id: 'curation-1',
      wave_id: 'wave-1',
      community_group_id: 'community-group-1'
    },
    curatedDropEntities = [],
    wave = makeWave()
  }: {
    curation?: Record<string, unknown> | null;
    curatedDropEntities?: Record<string, unknown>[];
    wave?: Record<string, unknown> | null;
  } = {}) {
    const dropsDb = {
      findDropById: jest.fn().mockResolvedValue({
        id: 'drop-1',
        author_id: 'author-1',
        wave_id: 'wave-1'
      }),
      findDropByIdWithEligibilityCheck: jest.fn().mockResolvedValue({
        id: 'drop-1',
        author_id: 'author-1',
        wave_id: 'wave-1'
      }),
      findDropByIdWithoutEligibilityCheck: jest.fn(),
      findLatestDrops: jest.fn().mockResolvedValue([]),
      findLatestDropsSimple: jest.fn().mockResolvedValue([]),
      findDropsByCurationPriorityOrder: jest
        .fn()
        .mockResolvedValue(curatedDropEntities),
      findLightDropIdsByWave: jest.fn().mockResolvedValue([]),
      findVisibleLightDropIds: jest.fn().mockResolvedValue([]),
      findLightDropsByIds: jest.fn().mockResolvedValue([]),
      countParticipatoryDrops: jest.fn().mockResolvedValue(0),
      findRealtimeLeaderboardDrops: jest.fn().mockResolvedValue([]),
      findWeightedLeaderboardDrops: jest.fn().mockResolvedValue([]),
      executeNativeQueriesInTransaction: jest.fn(
        async (callback: (connection: unknown) => Promise<unknown>) =>
          await callback('tx-connection')
      ),
      boostDrop: jest.fn().mockResolvedValue(undefined)
    };
    const dropsMappers = {
      convertToDropFulls: jest.fn().mockResolvedValue([]),
      convertToDropsWithoutWaves: jest
        .fn()
        .mockImplementation(async (entities) => entities)
    };
    const curationsDb = {
      findWaveCurationById: jest.fn().mockResolvedValue(curation)
    };
    const userGroupsService = {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
    };
    const metricsRecorder = {
      recordActiveIdentity: jest.fn().mockResolvedValue(undefined)
    };
    const wsListenersNotifier = {
      notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
    };
    jest.spyOn(wavesApiDb, 'findWaveById').mockResolvedValue(wave as any);
    jest.spyOn(wavesApiDb, 'findById').mockResolvedValue(wave as any);
    jest
      .spyOn(wavesApiDb, 'whichOfWavesArePinnedByGivenProfile')
      .mockResolvedValue(new Set<string>());
    jest
      .spyOn(wavesApiDb, 'findWaveVotingCreditNftsByWaveIds')
      .mockResolvedValue({});
    jest
      .spyOn(profileWavesDb, 'findSelectedWaveIdsByWaveIds')
      .mockResolvedValue(new Set<string>());
    jest
      .spyOn(
        directMessageWaveDisplayService,
        'resolveWaveDisplayByWaveIdForContext'
      )
      .mockResolvedValue({});
    jest.spyOn(userNotifier, 'notifyOfDropBoost').mockResolvedValue(undefined);

    const apiDropMapper = {
      mapDrops: jest.fn().mockResolvedValue({})
    };
    const moderationDb = {
      getPresentations: jest.fn().mockResolvedValue({})
    };

    return {
      service: new DropsApiService(
        dropsMappers as any,
        dropsDb as any,
        curationsDb as any,
        userGroupsService as any,
        {} as any,
        {} as any,
        metricsRecorder as any,
        wsListenersNotifier as any,
        apiDropMapper as any,
        moderationDb as any
      ),
      dropsDb,
      dropsMappers,
      apiDropMapper,
      moderationDb,
      curationsDb,
      userGroupsService,
      metricsRecorder,
      wsListenersNotifier,
      ctx: {
        authenticationContext: AuthenticationContext.fromProfileId('profile-1'),
        timer: undefined
      } as any
    };
  }

  describe('findLightDrops', () => {
    it.each(Object.values(DropType))(
      'keeps V1 authors as strings while concealing an unrevealed entry presented as %s',
      async (dropType) => {
        const { service, dropsDb, ctx } = createService();
        const ids = ['unrevealed-entry', 'revealed-entry'];
        dropsDb.findLightDropIdsByWave.mockResolvedValue(
          ids.map((id) => ({ id }))
        );
        dropsDb.findLightDropsByIds.mockResolvedValue(
          ids.map((id, index) => ({
            id,
            wave_id: 'wave-1',
            wave_name: 'Wave 1',
            author: 'RealArtist',
            created_at: 1,
            serial_no: index + 1,
            drop_type: dropType,
            title: 'Entry',
            part_content: 'Submission',
            medias_json: '[]'
          }))
        );
        const hiddenDropIds = jest
          .spyOn(competitionAnonymityService, 'hiddenDropIds')
          .mockResolvedValue(new Set(['unrevealed-entry']));

        const result: ApiLightDrop[] = await service.findLightDrops(
          {
            waveId: 'wave-1',
            limit: 10,
            max_serial_no: null,
            min_serial_no: null,
            older_first: false
          },
          ctx
        );

        expect(hiddenDropIds).toHaveBeenCalledWith(ids, ctx);
        expect(result.map(({ author }) => author)).toEqual([
          'Anonymous',
          'RealArtist'
        ]);
        expect(result.every(({ author }) => typeof author === 'string')).toBe(
          true
        );
        expect(JSON.parse(JSON.stringify(result))[0].author).toBe('Anonymous');
        expect(ApiLightDrop.getAttributeTypeMap()).toContainEqual({
          name: 'author',
          baseName: 'author',
          type: 'string',
          format: ''
        });
      }
    );

    it.each([
      ['wave', 'wave-1', 'findLightDropIdsByWave'],
      ['visible', null, 'findVisibleLightDropIds']
    ] as const)(
      'hydrates %s light drops with the viewer groups',
      async (_label, waveId, idLookup) => {
        const { service, dropsDb, userGroupsService, ctx } = createService();
        userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
          'group-a'
        ]);
        dropsDb[idLookup].mockResolvedValue([{ id: 'drop-1' }]);

        await service.findLightDrops(
          {
            waveId,
            limit: 10,
            max_serial_no: null,
            min_serial_no: null,
            older_first: false
          },
          ctx
        );

        expect(dropsDb.findLightDropsByIds).toHaveBeenCalledWith(
          ['drop-1'],
          ['group-a'],
          ctx
        );
      }
    );

    it('sends the stored completing and sanitizing states as processing, like the other drops routes', async () => {
      const { service, dropsDb, ctx } = createService();
      const storedMedias = [
        'uploading',
        'completing',
        'processing',
        'sanitizing',
        'ready',
        'failed'
      ].map((status, index) => ({
        url: `https://example.com/media-${index}.png`,
        mime_type: 'image/png',
        media_upload_id: `upload-${index}`,
        media_status: status,
        media_error: status === 'failed' ? 'failure-code' : null
      }));
      const mediaWithoutUpload = {
        url: 'https://example.com/linked.png',
        mime_type: 'image/png',
        media_upload_id: null,
        media_status: 'ready',
        media_error: null,
        width: 927,
        height: 447,
        thumbhash: 'placeholder'
      };
      dropsDb.findLightDropIdsByWave.mockResolvedValue([{ id: 'drop-1' }]);
      dropsDb.findLightDropsByIds.mockResolvedValue([
        {
          id: 'drop-1',
          wave_id: 'wave-1',
          wave_name: 'Wave 1',
          author: 'Artist',
          created_at: 1,
          serial_no: 1,
          drop_type: DropType.CHAT,
          title: null,
          part_content: 'Media',
          medias_json: JSON.stringify([...storedMedias, mediaWithoutUpload])
        }
      ]);
      jest
        .spyOn(competitionAnonymityService, 'hiddenDropIds')
        .mockResolvedValue(new Set());

      const [drop] = await service.findLightDrops(
        {
          waveId: 'wave-1',
          limit: 10,
          max_serial_no: null,
          min_serial_no: null,
          older_first: false
        },
        ctx
      );

      expect(drop.part_1_medias.map((media) => media.media_status)).toEqual([
        'uploading',
        'processing',
        'processing',
        'processing',
        'ready',
        'failed',
        'ready'
      ]);
      // Every other field and status, and error text that holds no
      // credential, go out byte for byte as stored, keys in the same order.
      const expected = [...storedMedias, mediaWithoutUpload].map((media) =>
        ['completing', 'sanitizing'].includes(media.media_status)
          ? { ...media, media_status: 'processing' }
          : media
      );
      expect(JSON.stringify(drop.part_1_medias)).toBe(JSON.stringify(expected));
    });

    it('redacts stored media error text as the full drop does', async () => {
      const { service, dropsDb, ctx } = createService();
      const key = 'PlantedDropMediaKey0123456789abc';
      const storedError = `failed: https://user:${key}@storage.example.test/upload`;
      const storedMedia = {
        url: 'https://example.com/media.png',
        mime_type: 'image/png',
        media_upload_id: 'upload-1',
        media_status: 'failed',
        media_error: storedError
      };
      dropsDb.findLightDropIdsByWave.mockResolvedValue([{ id: 'drop-1' }]);
      dropsDb.findLightDropsByIds.mockResolvedValue([
        {
          id: 'drop-1',
          wave_id: 'wave-1',
          wave_name: 'Wave 1',
          author: 'Artist',
          created_at: 1,
          serial_no: 1,
          drop_type: DropType.CHAT,
          title: null,
          part_content: 'Media',
          medias_json: JSON.stringify([storedMedia])
        }
      ]);
      jest
        .spyOn(competitionAnonymityService, 'hiddenDropIds')
        .mockResolvedValue(new Set());

      const [drop] = await service.findLightDrops(
        {
          waveId: 'wave-1',
          limit: 10,
          max_serial_no: null,
          min_serial_no: null,
          older_first: false
        },
        ctx
      );

      const fullDropMedia = mapDropMedia({
        id: 'media-1',
        drop_id: 'drop-1',
        drop_part_id: 1,
        wave_id: 'wave-1',
        url: storedMedia.url,
        mime_type: storedMedia.mime_type,
        media_upload_id: storedMedia.media_upload_id,
        media_status: DropMediaUploadStatus.FAILED,
        media_error: storedError
      });
      expect(drop.part_1_medias[0].media_error).toBe(
        'failed: https://[redacted]@storage.example.test/upload'
      );
      expect(drop.part_1_medias[0].media_error).toBe(fullDropMedia.media_error);
      expect(JSON.stringify(drop.part_1_medias)).toBe(
        JSON.stringify([
          { ...storedMedia, media_error: fullDropMedia.media_error }
        ])
      );
      expect(JSON.stringify(drop)).not.toContain(key);
    });
  });

  describe('findViewableDropByIdOrThrow', () => {
    const params = {
      dropId: 'drop-1',
      unavailableMessage: 'Artwork unavailable'
    };

    it('keeps the full-drop lookup available for internal broadcasts', async () => {
      const { service, dropsDb, dropsMappers, ctx } = createService();
      const entity = { id: 'drop-1', author_id: 'author-1', wave_id: 'wave-1' };
      const apiDrop = makeApiDrop();
      dropsDb.findDropByIdWithoutEligibilityCheck.mockResolvedValue(entity);
      dropsMappers.convertToDropFulls.mockResolvedValue([apiDrop]);

      await expect(
        service.findDropByIdOrThrow(
          { dropId: 'drop-1', skipEligibilityCheck: true },
          ctx
        )
      ).resolves.toBe(apiDrop);
      expect(dropsDb.findDropByIdWithEligibilityCheck).not.toHaveBeenCalled();
      expect(dropsMappers.convertToDropFulls).toHaveBeenCalledWith(
        {
          dropEntities: [entity],
          authenticationContext: ctx.authenticationContext
        },
        undefined
      );
    });

    it('checks eligibility and moderation without mapping full drop data', async () => {
      const {
        service,
        dropsDb,
        dropsMappers,
        userGroupsService,
        moderationDb,
        ctx
      } = createService();
      userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
        'read-group'
      ]);
      ctx.connection = { connection: 'request-connection' };
      const drop = await service.findViewableDropByIdOrThrow(params, ctx);

      expect(drop).toMatchObject({ id: 'drop-1', author_id: 'author-1' });

      expect(dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
        'drop-1',
        ['read-group'],
        ctx.connection
      );
      expect(
        dropsDb.findDropByIdWithoutEligibilityCheck
      ).not.toHaveBeenCalled();
      expect(moderationDb.getPresentations).toHaveBeenCalledWith(
        [drop],
        'profile-1',
        ctx.connection
      );
      expect(dropsMappers.convertToDropFulls).not.toHaveBeenCalled();
    });

    it('does not inspect moderation for missing drops or inaccessible waves', async () => {
      const { service, dropsDb, moderationDb, ctx } = createService();
      dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

      await expect(
        service.findViewableDropByIdOrThrow(params, ctx)
      ).rejects.toThrow(NotFoundException);
      expect(moderationDb.getPresentations).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'honors viewer-specific moderation access (can_view=%s)',
      async (canView) => {
        const { service, moderationDb, ctx } = createService();
        moderationDb.getPresentations.mockResolvedValue({
          'drop-1': { moderation: { can_view: canView } }
        });
        const result = service.findViewableDropByIdOrThrow(params, ctx);
        if (canView) {
          await expect(result).resolves.toMatchObject({ id: 'drop-1' });
        } else {
          await expect(result).rejects.toThrow(params.unavailableMessage);
        }
      }
    );

    it.each([false, true])(
      'uses proxy read permission for eligibility and moderation (read=%s)',
      async (canRead) => {
        const { service, moderationDb, userGroupsService, ctx } =
          createService();
        ctx.authenticationContext = new AuthenticationContext({
          authenticatedWallet: null,
          authenticatedProfileId: 'profile-1',
          roleProfileId: 'represented-profile',
          activeProxyActions: canRead
            ? [
                {
                  id: 'read',
                  type: ProfileProxyActionType.READ_WAVE,
                  credit_amount: null,
                  credit_spent: null
                }
              ]
            : []
        });

        await service.findViewableDropByIdOrThrow(params, ctx);

        const viewerId = canRead ? 'represented-profile' : null;
        expect(
          userGroupsService.getGroupsUserIsEligibleFor
        ).toHaveBeenCalledWith(viewerId);
        expect(moderationDb.getPresentations).toHaveBeenCalledWith(
          expect.any(Array),
          viewerId,
          undefined
        );
      }
    );
  });

  it('notifies the real submitter when another profile boosts an anonymous entry', async () => {
    const { service, dropsDb, ctx } = createService();
    const apiDrop = makeApiDrop({ authorId: 'anonymous-projection' });
    apiDrop.author.is_anonymous = true;
    jest.spyOn(service, 'findDropByIdOrThrow').mockResolvedValue(apiDrop);
    await service.boostDrop('drop-1', ctx);
    expect(dropsDb.findDropById).toHaveBeenCalledWith('drop-1', ctx.connection);
    expect(userNotifier.notifyOfDropBoost).toHaveBeenCalledWith(
      expect.objectContaining({
        drop_author_id: 'author-1',
        booster_id: 'profile-1'
      }),
      null,
      'tx-connection'
    );
    expect(apiDrop.author.id).toBe('anonymous-projection');
    expect(userNotifier.notifyOfDropBoost).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(jest.mocked(userNotifier.notifyOfDropBoost).mock.calls)
    ).not.toContain('anonymous-projection');
  });

  it('rejects self-boosts from non-admin wave participants', async () => {
    const { service, dropsDb, ctx } = createService({
      wave: makeWave({ admin_group_id: 'admin-group' })
    });
    jest.spyOn(service, 'findDropByIdOrThrow').mockResolvedValue(makeApiDrop());

    await expect(service.boostDrop('drop-1', ctx)).rejects.toThrow(
      ForbiddenException
    );

    expect(wavesApiDb.findById).toHaveBeenCalledWith('wave-1', ctx.connection);
    expect(dropsDb.executeNativeQueriesInTransaction).not.toHaveBeenCalled();
    expect(dropsDb.boostDrop).not.toHaveBeenCalled();
  });

  it('allows self-boosts from the wave creator', async () => {
    const { service, dropsDb, ctx, metricsRecorder, wsListenersNotifier } =
      createService({
        wave: makeWave({ created_by: 'profile-1' })
      });
    const apiDrop = makeApiDrop();
    const updatedDrop = { ...apiDrop, boosts: 1 };
    jest
      .spyOn(service, 'findDropByIdOrThrow')
      .mockResolvedValueOnce(apiDrop)
      .mockResolvedValueOnce(updatedDrop);

    await service.boostDrop('drop-1', ctx);

    expect(dropsDb.boostDrop).toHaveBeenCalledWith(
      {
        drop_id: 'drop-1',
        booster_id: 'profile-1',
        wave_id: 'wave-1'
      },
      expect.objectContaining({ connection: 'tx-connection' })
    );
    expect(userNotifier.notifyOfDropBoost).toHaveBeenCalledWith(
      {
        booster_id: 'profile-1',
        drop_id: 'drop-1',
        drop_author_id: 'profile-1',
        wave_id: 'wave-1'
      },
      null,
      'tx-connection'
    );
    expect(metricsRecorder.recordActiveIdentity).toHaveBeenCalledWith(
      { identityId: 'profile-1' },
      expect.objectContaining({ connection: 'tx-connection' })
    );
    expect(giveReadReplicaTimeToCatchUp).toHaveBeenCalledTimes(1);
    expect(wsListenersNotifier.notifyAboutDropUpdate).toHaveBeenCalledWith(
      updatedDrop,
      ctx
    );
  });

  it('allows self-boosts from wave admins', async () => {
    const { service, dropsDb, userGroupsService, ctx } = createService({
      wave: makeWave({ admin_group_id: 'admin-group' })
    });
    userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
      'admin-group'
    ]);
    const apiDrop = makeApiDrop();
    jest
      .spyOn(service, 'findDropByIdOrThrow')
      .mockResolvedValueOnce(apiDrop)
      .mockResolvedValueOnce({ ...apiDrop, boosts: 1 });

    await service.boostDrop('drop-1', ctx);

    expect(userGroupsService.getGroupsUserIsEligibleFor).toHaveBeenCalledWith(
      'profile-1',
      ctx.timer
    );
    expect(dropsDb.boostDrop).toHaveBeenCalledTimes(1);
  });

  it.each([true, false, undefined])(
    'keeps viewer context while forwarding public_only=%s',
    async (public_only) => {
      const { service, dropsDb, dropsMappers, userGroupsService, ctx } =
        createService();
      userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
        'private-group'
      ]);
      await service.findLatestDrops(
        {
          amount: 10,
          group_id: null,
          serial_no_less_than: null,
          wave_id: null,
          curation_id: null,
          curation_name: null,
          author_id: 'author-1',
          include_replies: true,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false,
          public_only
        },
        ctx
      );
      expect(dropsDb.findLatestDrops).toHaveBeenCalledWith(
        expect.objectContaining({
          public_only: public_only ?? false,
          group_ids_user_is_eligible_for: ['private-group']
        }),
        ctx
      );
      expect(dropsMappers.convertToDropFulls).toHaveBeenCalledWith(
        { dropEntities: [], authenticationContext: ctx.authenticationContext },
        undefined
      );
    }
  );

  it('constrains latest drop filtering to the curation wave and persisted membership', async () => {
    const { service, dropsDb, ctx } = createService();

    await expect(
      service.findLatestDrops(
        {
          amount: 10,
          group_id: null,
          serial_no_less_than: null,
          wave_id: null,
          curation_id: 'curation-1',
          curation_name: null,
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      )
    ).resolves.toEqual([]);

    expect(dropsDb.findLatestDrops).toHaveBeenCalledWith(
      expect.objectContaining({
        wave_id: 'wave-1',
        curation_id: 'curation-1'
      }),
      ctx
    );
  });

  it.each([
    { waveType: WaveType.APPROVE, includeLargestVote: false },
    { waveType: WaveType.RANK, includeLargestVote: true }
  ])(
    'maps $waveType leaderboard drops with the correct vote enrichment',
    async ({ waveType, includeLargestVote }) => {
      const { service, dropsDb, apiDropMapper, ctx } = createService({
        wave: makeWave({ type: waveType })
      });
      const dropEntities = [{ id: 'drop-1' }, { id: 'drop-2' }];
      dropsDb.countParticipatoryDrops.mockResolvedValue(3);
      dropsDb.findRealtimeLeaderboardDrops.mockResolvedValue(dropEntities);
      apiDropMapper.mapDrops.mockResolvedValue({
        'drop-1': { id: 'drop-1', parts_count: 1 },
        'drop-2': { id: 'drop-2', parts_count: 1 }
      });

      const result = await service.findLeaderboardV2(
        {
          wave_id: 'wave-1',
          page_size: 2,
          page: 1,
          curation_id: null,
          unvoted_by_me: false,
          is_additional_action_promised: true,
          price_currency: null,
          min_price: null,
          max_price: null,
          sort_direction: PageSortDirection.ASC,
          sort: LeaderboardSort.RANK
        },
        ctx
      );

      expect(dropsDb.findRealtimeLeaderboardDrops).toHaveBeenCalledWith(
        {
          wave_id: 'wave-1',
          limit: 2,
          offset: 0,
          sort_order: PageSortDirection.ASC,
          sort_by_realtime_vote: false,
          curation_id: null,
          unvoted_by_me: false,
          voter_id: 'profile-1',
          is_additional_action_promised: true,
          price_currency: null,
          min_price: null,
          max_price: null
        },
        ctx
      );
      expect(apiDropMapper.mapDrops).toHaveBeenCalledWith(dropEntities, ctx, {
        includeLargestVote
      });
      expect(result).toEqual(
        expect.objectContaining({
          drops: [
            { id: 'drop-1', parts_count: 1 },
            { id: 'drop-2', parts_count: 1 }
          ],
          count: 3,
          page: 1,
          next: true
        })
      );
      expect(result.wave.id).toBe('wave-1');
    }
  );

  it('marks realtime leaderboard sorting for non-time-locked waves', async () => {
    const { service, dropsDb, apiDropMapper, ctx } = createService();
    const dropEntities = [{ id: 'drop-1' }];
    dropsDb.countParticipatoryDrops.mockResolvedValue(1);
    dropsDb.findRealtimeLeaderboardDrops.mockResolvedValue(dropEntities);
    apiDropMapper.mapDrops.mockResolvedValue({
      'drop-1': { id: 'drop-1', parts_count: 1 }
    });

    await service.findLeaderboardV2(
      {
        wave_id: 'wave-1',
        page_size: 50,
        page: 1,
        curation_id: null,
        unvoted_by_me: false,
        is_additional_action_promised: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        sort_direction: PageSortDirection.DESC,
        sort: LeaderboardSort.REALTIME_VOTE
      },
      ctx
    );

    expect(dropsDb.findRealtimeLeaderboardDrops).toHaveBeenCalledWith(
      expect.objectContaining({
        sort_order: PageSortDirection.DESC,
        sort_by_realtime_vote: true
      }),
      ctx
    );
  });

  it('uses weighted leaderboard entries for time-locked realtime vote sorting', async () => {
    const { service, dropsDb, apiDropMapper, ctx } = createService({
      wave: {
        id: 'wave-1',
        name: 'Wave 1',
        picture: null,
        description_drop_id: 'description-drop-1',
        created_by: 'creator-1',
        last_drop_time: 1,
        submission_type: null,
        chat_enabled: false,
        chat_group_id: null,
        voting_group_id: null,
        participation_group_id: null,
        admin_group_id: null,
        voting_credit_type: 'TDH',
        voting_credit_scope: 'WAVE',
        voting_period_start: null,
        voting_period_end: null,
        visibility_group_id: null,
        admin_drop_deletion_enabled: false,
        forbid_negative_votes: false,
        time_lock_ms: 1000,
        type: 'APPROVE'
      }
    });
    const dropEntities = [{ id: 'drop-1' }];
    dropsDb.countParticipatoryDrops.mockResolvedValue(1);
    dropsDb.findWeightedLeaderboardDrops.mockResolvedValue(dropEntities);
    apiDropMapper.mapDrops.mockResolvedValue({
      'drop-1': { id: 'drop-1', parts_count: 1 }
    });

    await service.findLeaderboardV2(
      {
        wave_id: 'wave-1',
        page_size: 50,
        page: 1,
        curation_id: null,
        unvoted_by_me: false,
        is_additional_action_promised: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        sort_direction: PageSortDirection.DESC,
        sort: LeaderboardSort.REALTIME_VOTE
      },
      ctx
    );

    expect(dropsDb.findWeightedLeaderboardDrops).toHaveBeenCalledWith(
      expect.objectContaining({
        sort_direction: PageSortDirection.DESC,
        sort: LeaderboardSort.REALTIME_VOTE
      }),
      ctx,
      'profile-1'
    );
    expect(dropsDb.findRealtimeLeaderboardDrops).not.toHaveBeenCalled();
  });

  it('rejects latest drop filtering when the curation does not exist', async () => {
    const { service, dropsDb, ctx } = createService({
      curation: null
    });

    await expect(
      service.findLatestDrops(
        {
          amount: 10,
          group_id: null,
          serial_no_less_than: null,
          wave_id: null,
          curation_id: 'curation-1',
          curation_name: null,
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      )
    ).rejects.toThrow(`Curation curation-1 not found`);

    expect(dropsDb.findLatestDrops).not.toHaveBeenCalled();
  });

  it('rejects latest drop filtering when the curation wave is not readable', async () => {
    const { service, dropsDb, ctx } = createService({
      wave: {
        id: 'wave-1',
        name: 'Private Wave',
        picture: null,
        description_drop_id: 'description-drop-1',
        last_drop_time: 1,
        submission_type: null,
        chat_enabled: false,
        chat_group_id: null,
        voting_group_id: null,
        participation_group_id: null,
        admin_group_id: null,
        voting_credit_type: 'TDH',
        voting_credit_scope: 'WAVE',
        voting_period_start: null,
        voting_period_end: null,
        visibility_group_id: 'private-group',
        admin_drop_deletion_enabled: false,
        forbid_negative_votes: false,
        time_lock_ms: null
      }
    });

    await expect(
      service.findLatestDrops(
        {
          amount: 10,
          group_id: null,
          serial_no_less_than: null,
          wave_id: null,
          curation_id: 'curation-1',
          curation_name: null,
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      )
    ).rejects.toThrow(`Curation curation-1 not found`);

    expect(dropsDb.findLatestDrops).not.toHaveBeenCalled();
  });

  it('passes curation name filters into latest drops without resolving a single wave', async () => {
    const { service, dropsDb, curationsDb, ctx } = createService();

    await expect(
      service.findLatestDrops(
        {
          amount: 10,
          group_id: null,
          serial_no_less_than: null,
          wave_id: null,
          curation_id: null,
          curation_name: ' Art ',
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      )
    ).resolves.toEqual([]);

    expect(curationsDb.findWaveCurationById).not.toHaveBeenCalled();
    expect(dropsDb.findLatestDrops).toHaveBeenCalledWith(
      expect.objectContaining({
        wave_id: null,
        curation_id: null,
        curation_name: 'Art'
      }),
      ctx
    );
  });

  it('rejects latest drop filtering by curation id and name together', async () => {
    const { service, dropsDb, ctx } = createService();

    await expect(
      service.findLatestDrops(
        {
          amount: 10,
          group_id: null,
          serial_no_less_than: null,
          wave_id: null,
          curation_id: 'curation-1',
          curation_name: 'Art',
          author_id: null,
          include_replies: false,
          drop_type: null,
          ids: null,
          serial_nos: null,
          contains_media: false
        },
        ctx
      )
    ).rejects.toThrow(`Use either curation_id or curation_name, not both`);

    expect(dropsDb.findLatestDrops).not.toHaveBeenCalled();
  });

  it('passes curation filters into wave drop feeds', async () => {
    const { service, dropsDb, ctx } = createService();

    await expect(
      service.findWaveDropsFeed(
        {
          wave_id: 'wave-1',
          drop_id: null,
          amount: 10,
          serial_no_limit: null,
          search_strategy: ApiDropSearchStrategy.Older,
          drop_type: null,
          curation_id: 'curation-1'
        },
        ctx
      )
    ).resolves.toEqual({
      drops: [],
      wave: expect.objectContaining({
        id: 'wave-1'
      })
    });

    expect(dropsDb.findLatestDropsSimple).toHaveBeenCalledWith(
      expect.objectContaining({
        wave_id: 'wave-1',
        curation_id: 'curation-1'
      }),
      ctx
    );
  });

  it('returns curation drops with no-count pagination', async () => {
    const { service, dropsDb, dropsMappers, ctx } = createService({
      curatedDropEntities: [
        { id: 'drop-1', drop_priority_order: 1 },
        { id: 'drop-2', drop_priority_order: 2 },
        { id: 'drop-3', drop_priority_order: 3 }
      ]
    });
    dropsMappers.convertToDropsWithoutWaves.mockResolvedValue([
      { id: 'drop-1' },
      { id: 'drop-2' }
    ]);

    await expect(
      service.findWaveCurationDrops(
        {
          wave_id: 'wave-1',
          curation_id: 'curation-1',
          page: 2,
          page_size: 2
        },
        ctx
      )
    ).resolves.toEqual({
      data: [
        { id: 'drop-1', drop_priority_order: 1 },
        { id: 'drop-2', drop_priority_order: 2 }
      ],
      page: 2,
      next: true
    });

    expect(dropsDb.findDropsByCurationPriorityOrder).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        curation_id: 'curation-1',
        limit: 3,
        offset: 2
      },
      ctx
    );
    expect(dropsMappers.convertToDropsWithoutWaves).toHaveBeenCalledWith(
      [
        { id: 'drop-1', drop_priority_order: 1 },
        { id: 'drop-2', drop_priority_order: 2 }
      ],
      ctx
    );
  });

  it.each([
    { page: 0, page_size: 2 },
    { page: 1, page_size: 0 }
  ])(
    'rejects invalid curation drops pagination before querying drops (page=$page, page_size=$page_size)',
    async ({ page, page_size }) => {
      const { service, dropsDb, dropsMappers, curationsDb, ctx } =
        createService();

      await expect(
        service.findWaveCurationDrops(
          {
            wave_id: 'wave-1',
            curation_id: 'curation-1',
            page,
            page_size
          },
          ctx
        )
      ).rejects.toThrow(BadRequestException);

      expect(curationsDb.findWaveCurationById).not.toHaveBeenCalled();
      expect(dropsDb.findDropsByCurationPriorityOrder).not.toHaveBeenCalled();
      expect(dropsMappers.convertToDropsWithoutWaves).not.toHaveBeenCalled();
    }
  );

  it('rejects curation drops when the curation is not in the requested wave', async () => {
    const { service, dropsDb, ctx } = createService({
      curation: {
        id: 'curation-1',
        wave_id: 'wave-2',
        community_group_id: 'community-group-1'
      }
    });

    await expect(
      service.findWaveCurationDrops(
        {
          wave_id: 'wave-1',
          curation_id: 'curation-1',
          page: 1,
          page_size: 2
        },
        ctx
      )
    ).rejects.toThrow(`Curation curation-1 not found`);

    expect(dropsDb.findDropsByCurationPriorityOrder).not.toHaveBeenCalled();
  });
});
