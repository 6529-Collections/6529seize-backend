import { apiCompliantErrorBody } from '@/exceptions';
import { DropCreationApiService } from '@/api/drops/drop-creation.api.service';
jest.mock('@/competitions/competition-entry-drop-hooks');
import { waveScoreService } from '@/api/waves/wave-score.service';
import { invalidateWaveUnreadCacheForWave } from '@/api/waves/wave-unread-cache';
import { DropType } from '@/entities/IDrop';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { waveDropMetricsRefreshService } from '@/drops/wave-drop-metrics-refresh.service';
import { sendIdentityPushNotifications } from '@/api/push-notifications/push-notifications.service';
import { DbPoolName } from '@/db-query.options';
import { dropsMappers } from '@/api/drops/drops.mappers';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import { moderationReviewDb } from '@/content-moderation/moderation-review.db';
import { moderationFingerprint } from '@/content-moderation/moderation-review.types';
import {
  dropModerationFingerprint,
  sanitizeDropStructuredFields
} from '@/drops/create-or-update-drop.use-case';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';

jest.mock('@/api/waves/wave-unread-cache', () => ({
  // After-commit bumps from the DB chokepoints (drop insert/delete, reader
  // metrics, wave insert, blocks and mutes).
  invalidateWaveUnreadCacheForWaveAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForWavesAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForReaderWaveAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForReaderAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForWave: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('@/api/push-notifications/push-notifications.service', () => ({
  sendIdentityPushNotifications: jest.fn().mockResolvedValue(undefined)
}));

function makeService({
  currentHidden,
  refreshedHidden = currentHidden,
  updateChanged = true
}: {
  readonly currentHidden: boolean;
  readonly refreshedHidden?: boolean;
  readonly updateChanged?: boolean;
}) {
  const dropsService = {
    findDropByIdOrThrow: jest.fn().mockResolvedValue({
      id: 'drop-1',
      hide_link_preview: refreshedHidden
    })
  };
  const dropsDb = {
    executeNativeQueriesInTransaction: jest.fn(async (callback) =>
      callback({})
    ),
    findDropById: jest.fn().mockResolvedValue({
      id: 'drop-1',
      author_id: 'profile-1',
      hide_link_preview: currentHidden
    }),
    updateHideLinkPreview: jest.fn().mockResolvedValue(updateChanged)
  };
  const wsListenersNotifier = {
    notifyAboutDropUpdate: jest.fn()
  };
  const service = new DropCreationApiService(
    dropsService as never,
    dropsDb as never,
    {} as never,
    {} as never,
    {} as never,
    wsListenersNotifier as never,
    {} as never,
    {} as never,
    {} as never
  );
  const ctx = {
    authenticationContext: {
      getActingAsId: jest.fn().mockReturnValue('profile-1'),
      isAuthenticatedAsProxy: jest.fn().mockReturnValue(false)
    },
    timer: {
      start: jest.fn(),
      stop: jest.fn()
    }
  };

  return {
    ctx,
    dropsDb,
    dropsService,
    service,
    wsListenersNotifier
  };
}

// Waves scope lookups read the database; here every wave moves.
beforeEach(() => {
  stubWavesScope();
});

describe('DropCreationApiService.setDropReplyCollapse', () => {
  function setup({
    authorId = 'profile-1',
    proxy = false,
    replyTo = null as string | null,
    waveCollapsed = false,
    directMessage = false,
    hasReplies = false
  } = {}) {
    const root = {
      id: 'drop-1',
      author_id: authorId,
      wave_id: 'wave-1',
      drop_type: DropType.CHAT,
      reply_to_drop_id: replyTo
    };
    const writerConnection = {};
    const dropsService = {
      findViewableDropByIdOrThrow: jest.fn().mockResolvedValue(root),
      findDropByIdOrThrow: jest.fn().mockResolvedValue({ id: root.id })
    };
    const dropsDb = {
      executeNativeQueriesInTransaction: jest.fn(async (callback) =>
        callback(writerConnection)
      ),
      findDropById: jest.fn().mockResolvedValue(root),
      hasDropReplies: jest.fn().mockResolvedValue(hasReplies),
      setDropReplyCollapse: jest.fn().mockResolvedValue(true)
    };
    const waves = {
      findWaveByIdForUpdate: jest.fn().mockResolvedValue({
        id: root.wave_id,
        chat_replies_collapsed: waveCollapsed,
        is_direct_message: directMessage
      })
    };
    const notifier = { notifyAboutDropUpdate: jest.fn() };
    const service = new DropCreationApiService(
      dropsService as never,
      dropsDb as never,
      {} as never,
      {} as never,
      {} as never,
      notifier as never,
      {} as never,
      {} as never,
      {} as never,
      waves as never
    );
    const ctx = {
      authenticationContext: {
        getActingAsId: () => 'profile-1',
        isAuthenticatedAsProxy: () => proxy
      }
    };
    return {
      dropsDb,
      notifier,
      dropsService,
      writerConnection,
      save: (collapseReplies: boolean) =>
        service.setDropReplyCollapse(
          { dropId: root.id, collapseReplies },
          ctx as never
        )
    };
  }

  it.each([true, false])(
    'saves the author’s requested state %s',
    async (collapsed) => {
      const { dropsDb, dropsService, notifier, save, writerConnection } = setup(
        { hasReplies: collapsed }
      );
      await expect(save(collapsed)).resolves.toMatchObject({
        reply_placement_has_replies: collapsed
      });
      expect(dropsDb.setDropReplyCollapse).toHaveBeenCalledWith(
        { dropId: 'drop-1', waveId: 'wave-1', collapseReplies: collapsed },
        expect.objectContaining({ connection: expect.anything() })
      );
      expect(dropsService.findDropByIdOrThrow).toHaveBeenCalledWith(
        { dropId: 'drop-1', skipEligibilityCheck: true },
        expect.objectContaining({ connection: writerConnection })
      );
      expect(notifier.notifyAboutDropUpdate).toHaveBeenCalledWith(
        { id: 'drop-1', reply_placement_has_replies: collapsed },
        expect.anything(),
        { reason: 'REPLY_COLLAPSE' }
      );
    }
  );

  it('does not send a live update for an unchanged placement', async () => {
    const { dropsDb, notifier, save } = setup();
    dropsDb.setDropReplyCollapse.mockResolvedValueOnce(false);
    await save(false);
    expect(notifier.notifyAboutDropUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [{ authorId: 'profile-2' }, 'Only the author'],
    [{ proxy: true }, 'Only the author'],
    [{ replyTo: 'another-drop' }, 'top-level chat drops'],
    [{ waveCollapsed: true }, 'waves with inline replies'],
    [{ directMessage: true }, 'waves with inline replies']
  ])('rejects ineligible settings %j', async (overrides, message) => {
    const { dropsDb, save } = setup(overrides);
    await expect(save(true)).rejects.toThrow(message);
    expect(dropsDb.setDropReplyCollapse).not.toHaveBeenCalled();
  });
});

describe('DropCreationApiService.toggleHideLinkPreview', () => {
  it('keeps legacy toggle behavior when no final state is provided', async () => {
    const { ctx, dropsDb, service, wsListenersNotifier } = makeService({
      currentHidden: false,
      refreshedHidden: true
    });

    await service.toggleHideLinkPreview({ dropId: 'drop-1' }, ctx as never);

    expect(dropsDb.updateHideLinkPreview).toHaveBeenCalledWith(
      { drop_id: 'drop-1', hide_link_preview: true },
      expect.objectContaining({ ...ctx, connection: expect.any(Object) })
    );
    expect(wsListenersNotifier.notifyAboutDropUpdate).toHaveBeenCalledWith(
      { id: 'drop-1', hide_link_preview: true },
      ctx
    );
  });

  it('sets previews hidden when an explicit hidden state is provided', async () => {
    const { ctx, dropsDb, service, wsListenersNotifier } = makeService({
      currentHidden: false,
      refreshedHidden: true
    });

    await service.toggleHideLinkPreview(
      { dropId: 'drop-1', hideLinkPreview: true },
      ctx as never
    );

    expect(dropsDb.updateHideLinkPreview).toHaveBeenCalledWith(
      { drop_id: 'drop-1', hide_link_preview: true },
      expect.objectContaining({ ...ctx, connection: expect.any(Object) })
    );
    expect(wsListenersNotifier.notifyAboutDropUpdate).toHaveBeenCalledWith(
      { id: 'drop-1', hide_link_preview: true },
      ctx
    );
  });

  it('restores previews when an explicit visible state is provided', async () => {
    const { ctx, dropsDb, service, wsListenersNotifier } = makeService({
      currentHidden: true,
      refreshedHidden: false
    });

    await service.toggleHideLinkPreview(
      { dropId: 'drop-1', hideLinkPreview: false },
      ctx as never
    );

    expect(dropsDb.updateHideLinkPreview).toHaveBeenCalledWith(
      { drop_id: 'drop-1', hide_link_preview: false },
      expect.objectContaining({ ...ctx, connection: expect.any(Object) })
    );
    expect(wsListenersNotifier.notifyAboutDropUpdate).toHaveBeenCalledWith(
      { id: 'drop-1', hide_link_preview: false },
      ctx
    );
  });

  it('does not notify when explicit state already matches', async () => {
    const { ctx, dropsDb, service, wsListenersNotifier } = makeService({
      currentHidden: true,
      updateChanged: false
    });

    await service.toggleHideLinkPreview(
      { dropId: 'drop-1', hideLinkPreview: true },
      ctx as never
    );

    expect(dropsDb.updateHideLinkPreview).toHaveBeenCalledWith(
      { drop_id: 'drop-1', hide_link_preview: true },
      expect.objectContaining({ ...ctx, connection: expect.any(Object) })
    );
    expect(wsListenersNotifier.notifyAboutDropUpdate).not.toHaveBeenCalled();
  });
});

describe('DropCreationApiService.updateDrop', () => {
  it('requires the drop creation proxy action before loading the drop', async () => {
    const dropsDb = { findDropById: jest.fn() };
    const service = new DropCreationApiService(
      {} as never,
      dropsDb as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    const proxyContext = new AuthenticationContext({
      authenticatedWallet: '0xproxy',
      authenticatedProfileId: 'proxy-profile',
      roleProfileId: 'grantor-profile',
      activeProxyActions: [
        {
          id: 'action-1',
          type: ProfileProxyActionType.READ_WAVE,
          credit_amount: null,
          credit_spent: null
        }
      ]
    });

    await expect(
      service.updateDrop(
        {
          dropId: 'drop-1',
          request: {} as never,
          authorId: 'grantor-profile',
          representativeId: 'proxy-profile'
        },
        { authenticationContext: proxyContext } as never
      )
    ).rejects.toThrow(`Proxy doesn't have permission to edit drops`);
    expect(dropsDb.findDropById).not.toHaveBeenCalled();
  });

  it('rejects a non-author before preparing or moderating the update', async () => {
    const dropsDb = {
      findDropById: jest.fn().mockResolvedValue({
        id: 'drop-1',
        author_id: 'original-author'
      })
    };
    const dropsMappers = {
      updateDropApiToUseCaseModel: jest.fn()
    };
    const createOrUpdateDrop = {
      preResolveIdentityNomination: jest.fn(),
      preparePrePublication: jest.fn()
    };
    const service = new DropCreationApiService(
      {} as never,
      dropsDb as never,
      dropsMappers as never,
      createOrUpdateDrop as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );

    await expect(
      service.updateDrop(
        {
          dropId: 'drop-1',
          request: {} as never,
          authorId: 'different-author',
          representativeId: 'different-author'
        },
        {} as never
      )
    ).rejects.toThrow('Only the author can update drop drop-1');

    expect(dropsMappers.updateDropApiToUseCaseModel).not.toHaveBeenCalled();
    expect(createOrUpdateDrop.preparePrePublication).not.toHaveBeenCalled();
  });
});

describe('DropCreationApiService.createDrop', () => {
  beforeEach(() => {
    (sendIdentityPushNotifications as jest.Mock).mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('after the post committed', () => {
    function serviceWithReadBack(
      findDropByIdOrThrow: jest.Mock,
      dropId = 'drop-1',
      replayed = false
    ) {
      const dropsDb = {
        findPublicDropReceipt: jest.fn(),
        executeNativeQueriesInTransaction: jest.fn(
          async (callback: (connection: unknown) => Promise<unknown>) =>
            await callback({})
        )
      };
      const createOrUpdateDrop = {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({
          dropId,
          operation: 'CREATE'
        }),
        execute: jest.fn().mockResolvedValue({
          drop_id: dropId,
          replayed,
          pending_push_notification_ids: [41]
        })
      };
      const wsListenersNotifier = {
        notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
      };
      const service = new DropCreationApiService(
        {
          findDropByIdOrThrow: jest.fn().mockResolvedValue({ id: dropId })
        } as never,
        dropsDb as never,
        {
          createDropApiToUseCaseModel: jest.fn().mockReturnValue({
            wave_id: 'wave-1',
            drop_type: DropType.CHAT
          })
        } as never,
        createOrUpdateDrop as never,
        {} as never,
        wsListenersNotifier as never,
        { findByDropId: jest.fn().mockResolvedValue([]) } as never,
        {} as never,
        {
          createPollForDrop: jest.fn().mockResolvedValue(undefined)
        } as never,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          readCommittedDrop: findDropByIdOrThrow,
          processOutbox: async () => undefined
        }
      );
      const push = jest
        .spyOn(service as any, 'sendPendingPushNotifications')
        .mockResolvedValue(undefined);
      jest
        .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
        .mockResolvedValue(undefined);
      return {
        service,
        push,
        wsListenersNotifier,
        dropsDb,
        createOrUpdateDrop
      };
    }

    it.each([
      'public',
      'missing',
      'other-drop',
      'other-author',
      'other-wave',
      'unavailable',
      'proxy',
      'different-actor',
      'relay',
      'replayed'
    ])('checks the committed creator receipt for %s', async (scenario) => {
      const id = '01234567-89ab-cdef-0123-456789abcdef';
      const read = jest.fn().mockRejectedValue(new Error('read failed'));
      const { service, dropsDb, createOrUpdateDrop } = serviceWithReadBack(
        read,
        id,
        scenario === 'replayed'
      );
      const auth = new AuthenticationContext({
        authenticatedWallet: '0xauthor',
        authenticatedProfileId:
          scenario === 'different-actor' ? 'other' : 'author-profile',
        roleProfileId: scenario === 'proxy' ? 'other' : null,
        activeProxyActions: []
      });
      const probe = dropsDb.findPublicDropReceipt;
      if (scenario === 'unavailable') {
        probe.mockRejectedValue(new Error('read unavailable'));
      } else {
        probe.mockResolvedValue(
          scenario === 'missing'
            ? null
            : {
                id: scenario === 'other-drop' ? 'other' : id,
                author_id:
                  scenario === 'other-author' ? 'other' : 'author-profile',
                wave_id: scenario === 'other-wave' ? 'other' : 'wave-1'
              }
        );
      }
      const error = await service
        .createDrop(
          {
            createDropRequest: {} as never,
            authorId: 'author-profile',
            representativeId: 'author-profile',
            notify: scenario !== 'relay'
          },
          { authenticationContext: auth }
        )
        .catch((err) => err);
      expect(error.getStatusCode()).toBe(409);
      expect(apiCompliantErrorBody(error)).toEqual({
        code: 'DROP_SAVED_REFRESH',
        error: 'Your drop was posted. Refresh to see it.',
        ...(scenario === 'public' ? { drop_id: id, wave_id: 'wave-1' } : {})
      });
      const skips = ['proxy', 'different-actor', 'relay', 'replayed'];
      expect(probe).toHaveBeenCalledTimes(skips.includes(scenario) ? 0 : 1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(createOrUpdateDrop.execute).toHaveBeenCalledTimes(1);
    });
  });

  it.each([true, false])(
    'persists explicit hideLinkPreview=%s before invalidating unread cache',
    async (hideLinkPreview) => {
      const connection = {} as any;
      const order: string[] = [];
      const dropsDb = {
        executeNativeQueriesInTransaction: jest.fn(
          async (callback: (connection: unknown) => Promise<unknown>) => {
            order.push('transaction');
            const result = await callback(connection);
            order.push('committed');
            return result;
          }
        )
      };
      const dropsMappers = {
        createDropApiToUseCaseModel: jest.fn().mockReturnValue({
          wave_id: 'wave-1',
          drop_type: DropType.CHAT
        })
      };
      const createOrUpdateDrop = {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({
          dropId: 'drop-1',
          operation: 'CREATE'
        }),
        execute: jest.fn().mockImplementation(async () => {
          order.push('drop-written');
          return {
            drop_id: 'drop-1',
            pending_push_notification_ids: []
          };
        })
      };
      const dropPollsApiService = {
        createPollForDrop: jest.fn().mockResolvedValue(undefined)
      };
      const dropsService = {
        findDropByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'drop-1',
          wave_id: 'wave-1'
        })
      };
      const wsListenersNotifier = {
        notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
      };
      const dropNftLinksDb = {
        findByDropId: jest.fn().mockResolvedValue([])
      };
      const service = new DropCreationApiService(
        dropsService as never,
        dropsDb as never,
        dropsMappers as never,
        createOrUpdateDrop as never,
        {} as never,
        wsListenersNotifier as never,
        dropNftLinksDb as never,
        {} as never,
        dropPollsApiService as never
      );
      jest
        .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
        .mockResolvedValue(undefined);
      (invalidateWaveUnreadCacheForWave as jest.Mock).mockImplementationOnce(
        async () => {
          order.push('unread-cache-invalidated');
        }
      );

      await service.createDrop(
        {
          createDropRequest: { hide_link_preview: hideLinkPreview } as never,
          authorId: 'author-profile',
          representativeId: 'author-profile',
          hideLinkPreview
        },
        { timer: undefined } as never
      );

      expect(dropsMappers.createDropApiToUseCaseModel).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({
            hide_link_preview: hideLinkPreview
          })
        })
      );
      expect(createOrUpdateDrop.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          hide_link_preview: hideLinkPreview
        }),
        false,
        expect.anything()
      );
      expect(invalidateWaveUnreadCacheForWave).toHaveBeenCalledWith('wave-1');
      expect(order).toEqual([
        'transaction',
        'drop-written',
        'committed',
        'unread-cache-invalidated'
      ]);
    }
  );

  it('broadcasts the writer-authoritative unread state after a direct-message drop commits', async () => {
    const connection = {} as any;
    const order: string[] = [];
    const dmUnreadState = {
      profile_id: 'reader-profile',
      wave_id: 'wave-1',
      unread_count: 1,
      first_unread_drop_serial_no: 42,
      latest_drop_serial_no: 42,
      latest_read_serial_no: 41,
      version: 7
    };
    const dropsDb = {
      executeNativeQueriesInTransaction: jest.fn(
        async (callback: (connection: unknown) => Promise<unknown>) => {
          const result = await callback(connection);
          order.push('committed');
          return result;
        }
      )
    };
    const dropsMappers = {
      createDropApiToUseCaseModel: jest.fn().mockReturnValue({
        wave_id: 'wave-1',
        drop_type: DropType.CHAT
      })
    };
    const createOrUpdateDrop = {
      preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
      preparePrePublication: jest.fn().mockResolvedValue({
        dropId: 'drop-1',
        operation: 'CREATE'
      }),
      execute: jest.fn().mockImplementation(async () => {
        order.push('drop-written');
        return {
          drop_id: 'drop-1',
          pending_push_notification_ids: [],
          dm_unread_recipient_ids: ['reader-profile']
        };
      })
    };
    const dropsService = {
      findDropByIdOrThrow: jest.fn().mockResolvedValue({ id: 'drop-1' })
    };
    const wsListenersNotifier = {
      notifyAboutDropUpdate: jest.fn().mockImplementation(async () => {
        order.push('drop-broadcast');
      }),
      findConnectedNotificationRecipients: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-1', identityId: 'reader-profile' }
        ]),
      notifyAboutDmUnreadStateChanged: jest
        .fn()
        .mockImplementation(async () => {
          order.push('unread-broadcast');
        })
    };
    const wavesApiDb = {
      findDmUnreadConversationStatesForIdentities: jest
        .fn()
        .mockImplementation(async () => {
          order.push('unread-state-read');
          return [dmUnreadState];
        })
    };
    const service = new DropCreationApiService(
      dropsService as never,
      dropsDb as never,
      dropsMappers as never,
      createOrUpdateDrop as never,
      {} as never,
      wsListenersNotifier as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never,
      wavesApiDb as never
    );
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);

    await service.createDrop(
      {
        createDropRequest: {} as never,
        authorId: 'author-profile',
        representativeId: 'author-profile'
      },
      { timer: undefined } as never
    );

    expect(
      wavesApiDb.findDmUnreadConversationStatesForIdentities
    ).toHaveBeenCalledWith(
      { identityIds: ['reader-profile'], waveIds: ['wave-1'] },
      expect.objectContaining({ timer: undefined }),
      DbPoolName.WRITE
    );
    expect(
      wsListenersNotifier.notifyAboutDmUnreadStateChanged
    ).toHaveBeenCalledWith(
      [dmUnreadState],
      [{ connectionId: 'connection-1', identityId: 'reader-profile' }]
    );
    expect(order).toEqual([
      'drop-written',
      'committed',
      'drop-broadcast',
      'unread-state-read',
      'unread-broadcast'
    ]);
  });

  it('waits for pending push notifications to be enqueued before resolving', async () => {
    const connection = {} as any;
    let resolvePush!: () => void;
    const pushStarted = new Promise<void>((resolveStarted) => {
      (sendIdentityPushNotifications as jest.Mock).mockImplementationOnce(
        () => {
          resolveStarted();
          return new Promise<void>((resolve) => {
            resolvePush = resolve;
          });
        }
      );
    });
    const dropsDb = {
      executeNativeQueriesInTransaction: jest.fn(
        async (callback: (connection: unknown) => Promise<unknown>) =>
          callback(connection)
      )
    };
    const dropsMappers = {
      createDropApiToUseCaseModel: jest.fn().mockReturnValue({
        wave_id: 'wave-1',
        drop_type: DropType.CHAT
      })
    };
    const createOrUpdateDrop = {
      preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
      preparePrePublication: jest.fn().mockResolvedValue({
        dropId: 'drop-1',
        operation: 'CREATE'
      }),
      execute: jest.fn().mockResolvedValue({
        drop_id: 'drop-1',
        pending_push_notification_ids: [3711]
      })
    };
    const dropPollsApiService = {
      createPollForDrop: jest.fn().mockResolvedValue(undefined)
    };
    const dropsService = {
      findDropByIdOrThrow: jest.fn().mockResolvedValue({
        id: 'drop-1',
        wave_id: 'wave-1'
      })
    };
    const wsListenersNotifier = {
      notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
    };
    const dropNftLinksDb = {
      findByDropId: jest.fn().mockResolvedValue([])
    };
    const service = new DropCreationApiService(
      dropsService as never,
      dropsDb as never,
      dropsMappers as never,
      createOrUpdateDrop as never,
      {} as never,
      wsListenersNotifier as never,
      dropNftLinksDb as never,
      {} as never,
      dropPollsApiService as never
    );
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);

    let resolved = false;
    const createDrop = service
      .createDrop(
        {
          createDropRequest: {} as never,
          authorId: 'author-profile',
          representativeId: 'author-profile'
        },
        { timer: undefined } as never
      )
      .then((drop) => {
        resolved = true;
        return drop;
      });

    await pushStarted;
    await Promise.resolve();

    expect(sendIdentityPushNotifications).toHaveBeenCalledWith([3711]);
    expect(resolved).toBe(false);

    resolvePush();

    await expect(createDrop).resolves.toEqual({
      id: 'drop-1',
      wave_id: 'wave-1'
    });
    expect(resolved).toBe(true);
  });
});

describe('DropCreationApiService.deleteDropById', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('requests async drop metric and score refresh after the delete transaction commits', async () => {
    const connection = {} as any;
    const deleteResponse = {
      id: 'drop-1',
      serial_no: 7,
      visibility_group_id: 'group-1',
      wave_id: 'wave-1',
      dm_unread_recipient_ids: ['reader-1']
    };
    const dropsDb = {
      executeNativeQueriesInTransaction: jest.fn(
        async (callback: (connection: unknown) => Promise<unknown>) =>
          callback(connection)
      )
    };
    const deleteDrop = {
      execute: jest.fn().mockResolvedValue(deleteResponse)
    };
    const wsListenersNotifier = {
      notifyAboutDropDelete: jest.fn().mockResolvedValue(undefined),
      findConnectedNotificationRecipients: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-1', identityId: 'reader-1' }
        ]),
      notifyAboutDmUnreadStateChanged: jest.fn().mockResolvedValue(undefined)
    };
    const dmUnreadState = {
      profile_id: 'reader-1',
      wave_id: 'wave-1',
      unread_count: 0,
      first_unread_drop_serial_no: null,
      latest_drop_serial_no: 6,
      latest_read_serial_no: 0,
      version: 2
    };
    const wavesApiDb = {
      findDmUnreadConversationStatesForIdentities: jest
        .fn()
        .mockResolvedValue([dmUnreadState])
    };
    const service = new DropCreationApiService(
      {} as never,
      dropsDb as never,
      {} as never,
      {} as never,
      deleteDrop as never,
      wsListenersNotifier as never,
      {} as never,
      {} as never,
      {} as never,
      wavesApiDb as never
    );
    const requestWaveDropMetricsRefreshSpy = jest
      .spyOn(
        waveDropMetricsRefreshService,
        'requestWaveDropMetricsRefreshBestEffort'
      )
      .mockResolvedValue(undefined);
    const requestWaveScoreRefreshSpy = jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
    const ctx = {
      authenticationContext: {
        getActingAsId: jest.fn().mockReturnValue('profile-1'),
        isAuthenticatedAsProxy: jest.fn().mockReturnValue(false)
      },
      timer: {
        start: jest.fn(),
        stop: jest.fn()
      }
    };

    await service.deleteDropById({ id: 'drop-1' }, ctx as never);

    expect(deleteDrop.execute).toHaveBeenCalledWith(
      {
        drop_id: 'drop-1',
        deleter_identity: 'profile-1',
        deleter_id: 'profile-1',
        deletion_purpose: 'DELETE'
      },
      { timer: ctx.timer, connection }
    );
    expect(requestWaveDropMetricsRefreshSpy).toHaveBeenCalledWith(
      ['wave-1'],
      'DROP_DELETED',
      {
        timer: ctx.timer,
        authenticationContext: ctx.authenticationContext
      }
    );
    expect(requestWaveScoreRefreshSpy).toHaveBeenCalledWith(
      ['wave-1'],
      'DROP_DELETED',
      {
        timer: ctx.timer,
        authenticationContext: ctx.authenticationContext
      }
    );
    expect(invalidateWaveUnreadCacheForWave).toHaveBeenCalledWith('wave-1');
    expect(wsListenersNotifier.notifyAboutDropDelete).toHaveBeenCalledWith(
      {
        drop_id: 'drop-1',
        drop_serial: 7,
        wave_id: 'wave-1'
      },
      'group-1',
      {
        timer: ctx.timer,
        authenticationContext: ctx.authenticationContext
      }
    );
    expect(
      wavesApiDb.findDmUnreadConversationStatesForIdentities
    ).toHaveBeenCalledWith(
      { identityIds: ['reader-1'], waveIds: ['wave-1'] },
      expect.objectContaining({
        authenticationContext: ctx.authenticationContext
      }),
      DbPoolName.WRITE
    );
    expect(
      wsListenersNotifier.notifyAboutDmUnreadStateChanged
    ).toHaveBeenCalledWith(
      [dmUnreadState],
      [{ connectionId: 'connection-1', identityId: 'reader-1' }]
    );
  });
});

describe('DropCreationApiService bounded chat history purge', () => {
  function setup() {
    process.env.JWT_SECRET = 'purge-unit-test-secret';
    const connection = {};
    const dropsDb = {
      executeNativeQueriesInTransaction: jest.fn(async (callback) =>
        callback(connection)
      ),
      findDropById: jest.fn().mockResolvedValue({
        id: 'pin',
        author_id: 'author',
        drop_type: DropType.CHAT
      })
    };
    const purgeDb = {
      findCutoff: jest.fn().mockResolvedValue(60000),
      findBatchForUpdate: jest
        .fn()
        .mockResolvedValue([{ id: 'chat', serial_no: 1 }])
    };
    const deletion = {
      executeChatHistoryBatch: jest.fn().mockResolvedValue([]),
      execute: jest.fn()
    };
    const notifier = {
      notifyAboutDropDeletes: jest.fn().mockResolvedValue(undefined)
    };
    const waves = {
      findWaveByIdForUpdate: jest.fn().mockResolvedValue({
        id: 'wave',
        description_drop_id: 'pin',
        visibility_group_id: null
      })
    };
    const ctx = {
      authenticationContext: {
        getActingAsId: jest.fn().mockReturnValue('author'),
        isAuthenticatedAsProxy: jest.fn().mockReturnValue(false)
      }
    };
    const service = new DropCreationApiService(
      {} as never,
      dropsDb as never,
      {} as never,
      {} as never,
      deletion as never,
      notifier as never,
      {} as never,
      {} as never,
      {} as never,
      waves as never,
      purgeDb as never
    );
    jest
      .spyOn(
        waveDropMetricsRefreshService,
        'requestWaveDropMetricsRefreshBestEffort'
      )
      .mockResolvedValue(undefined);
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
    return { service, ctx, dropsDb, purgeDb, deletion, notifier, waves };
  }
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('prepares without deletion and retains the frozen cutoff after a lost response', async () => {
    const { service, ctx, purgeDb, deletion } = setup();
    const { purge_token } = await service.prepareMyWaveChatHistoryPurge(
      { waveId: 'wave' },
      ctx as never
    );
    expect(deletion.executeChatHistoryBatch).not.toHaveBeenCalled();
    purgeDb.findCutoff.mockResolvedValue(70000);
    purgeDb.findBatchForUpdate.mockResolvedValue(
      Array.from({ length: 101 }, (_, i) => ({
        id: `chat-${i}`,
        serial_no: i + 1
      }))
    );
    const request = { waveId: 'wave', purgeToken: purge_token };
    const first = await service.deleteMyWaveChatHistory(request, ctx as never);
    expect(first.has_more).toBe(true);
    expect(first.deleted_drop_ids).toHaveLength(100);
    await service.deleteMyWaveChatHistory(request, ctx as never);
    expect(purgeDb.findCutoff).toHaveBeenCalledTimes(1);
    expect(purgeDb.findBatchForUpdate).toHaveBeenLastCalledWith(
      {
        waveId: 'wave',
        authorId: 'author',
        cutoffSerialNo: 60000,
        pinnedDropId: 'pin',
        keepPolls: false
      },
      expect.anything()
    );
    expect(deletion.execute).not.toHaveBeenCalled();
    expect(deletion.executeChatHistoryBatch).toHaveBeenCalledTimes(2);
  });

  it('keeps drops with a poll out of the batch while waves are frozen', async () => {
    const original = process.env.FEATURE_WAVES_FROZEN;
    process.env.FEATURE_WAVES_FROZEN = 'true';
    try {
      const { service, ctx, purgeDb, waves } = setup();
      await service.deleteMyWaveChatHistory({ waveId: 'wave' }, ctx as never);
      expect(purgeDb.findBatchForUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({ keepPolls: true }),
        expect.anything()
      );
      // Direct messages are chat: their polls go with them.
      waves.findWaveByIdForUpdate.mockResolvedValue({
        id: 'wave',
        description_drop_id: 'pin',
        visibility_group_id: null,
        is_direct_message: true
      });
      await service.deleteMyWaveChatHistory({ waveId: 'wave' }, ctx as never);
      expect(purgeDb.findBatchForUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({ keepPolls: false }),
        expect.anything()
      );
    } finally {
      if (original === undefined) delete process.env.FEATURE_WAVES_FROZEN;
      else process.env.FEATURE_WAVES_FROZEN = original;
    }
  });

  it('refuses an oversized legacy purge before mutation', async () => {
    const { service, ctx, purgeDb, deletion, notifier } = setup();
    purgeDb.findBatchForUpdate.mockResolvedValue(
      Array.from({ length: 101 }, (_, i) => ({
        id: `chat-${i}`,
        serial_no: i + 1
      }))
    );
    await expect(
      service.deleteMyWaveChatHistory({ waveId: 'wave' }, ctx as never)
    ).rejects.toThrow('update your app');
    expect(deletion.executeChatHistoryBatch).not.toHaveBeenCalled();
    expect(notifier.notifyAboutDropDeletes).not.toHaveBeenCalled();
  });

  it('completes a small legacy purge and runs post-commit work once', async () => {
    const { service, ctx, deletion, notifier } = setup();
    await expect(
      service.deleteMyWaveChatHistory({ waveId: 'wave' }, ctx as never)
    ).resolves.toEqual({
      deleted_drop_ids: ['chat'],
      preserved_pinned_drop_id: 'pin',
      has_more: false
    });
    expect(deletion.executeChatHistoryBatch).toHaveBeenCalledTimes(1);
    expect(notifier.notifyAboutDropDeletes).toHaveBeenCalledTimes(1);
    expect(
      waveScoreService.requestWaveScoreRefreshBestEffort
    ).toHaveBeenCalledTimes(1);
    expect(
      waveDropMetricsRefreshService.requestWaveDropMetricsRefreshBestEffort
    ).toHaveBeenCalledTimes(1);
    expect(invalidateWaveUnreadCacheForWave).toHaveBeenCalledTimes(1);
  });

  it('uses the latest pin and returns an empty final batch without post-commit work', async () => {
    const { service, ctx, purgeDb, waves, notifier, dropsDb } = setup();
    const plan = await service.prepareMyWaveChatHistoryPurge(
      { waveId: 'wave' },
      ctx as never
    );
    waves.findWaveByIdForUpdate.mockResolvedValue({
      id: 'wave',
      description_drop_id: 'new-pin',
      visibility_group_id: null
    });
    dropsDb.findDropById.mockResolvedValue({
      id: 'new-pin',
      author_id: 'other',
      drop_type: DropType.CHAT
    });
    purgeDb.findBatchForUpdate.mockResolvedValue([]);
    await expect(
      service.deleteMyWaveChatHistory(
        { waveId: 'wave', purgeToken: plan.purge_token },
        ctx as never
      )
    ).resolves.toEqual({
      deleted_drop_ids: [],
      preserved_pinned_drop_id: null,
      has_more: false
    });
    expect(purgeDb.findBatchForUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pinnedDropId: 'new-pin' }),
      expect.anything()
    );
    expect(notifier.notifyAboutDropDeletes).not.toHaveBeenCalled();
  });

  it('reports committed deletion even if a post-commit effect fails', async () => {
    const { service, ctx, notifier } = setup();
    notifier.notifyAboutDropDeletes.mockRejectedValue(new Error('offline'));
    await expect(
      service.deleteMyWaveChatHistory({ waveId: 'wave' }, ctx as never)
    ).resolves.toMatchObject({ deleted_drop_ids: ['chat'], has_more: false });
    expect(invalidateWaveUnreadCacheForWave).toHaveBeenCalledTimes(1);
  });

  it('does not notify when batch transaction fails', async () => {
    const { service, ctx, deletion, notifier } = setup();
    deletion.executeChatHistoryBatch.mockRejectedValue(new Error('rollback'));
    await expect(
      service.deleteMyWaveChatHistory({ waveId: 'wave' }, ctx as never)
    ).rejects.toThrow('rollback');
    expect(notifier.notifyAboutDropDeletes).not.toHaveBeenCalled();
    expect(invalidateWaveUnreadCacheForWave).not.toHaveBeenCalled();
  });

  it.each(['missing-profile', 'proxy', 'missing-wave', 'bad-token'])(
    'rejects %s safely',
    async (failure) => {
      const { service, ctx, waves, deletion } = setup();
      if (failure === 'missing-profile')
        ctx.authenticationContext.getActingAsId.mockReturnValue(null);
      if (failure === 'proxy')
        ctx.authenticationContext.isAuthenticatedAsProxy.mockReturnValue(true);
      if (failure === 'missing-wave')
        waves.findWaveByIdForUpdate.mockResolvedValue(null);
      await expect(
        service.deleteMyWaveChatHistory(
          {
            waveId: 'wave',
            ...(failure === 'bad-token' ? { purgeToken: 'bad' } : {})
          },
          ctx as never
        )
      ).rejects.toThrow();
      if (failure !== 'bad-token')
        await expect(
          service.prepareMyWaveChatHistoryPurge(
            { waveId: 'wave' },
            ctx as never
          )
        ).rejects.toThrow();
      expect(deletion.executeChatHistoryBatch).not.toHaveBeenCalled();
    }
  );
});

describe('DropCreationApiService.createDrop delivery hops (1.0)', () => {
  const originalLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;

  beforeEach(() => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'api';
    (sendIdentityPushNotifications as jest.Mock).mockResolvedValue(undefined);
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalLambda === undefined)
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = originalLambda;
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('emits one record with the commit and every post-commit hop', async () => {
    const stdout = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const service = new DropCreationApiService(
      {
        findDropByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'drop-1',
          wave_id: 'wave-1',
          wave: { id: 'wave-1' },
          serial_no: 7
        })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        ),
        // A real marker read, so no failure warning reaches stdout.
        findPreviousSerialNo: jest.fn().mockResolvedValue(6)
      } as never,
      {
        createDropApiToUseCaseModel: jest
          .fn()
          .mockReturnValue({ wave_id: 'wave-1', drop_type: DropType.CHAT })
      } as never,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({}),
        execute: jest.fn().mockResolvedValue({
          drop_id: 'drop-1',
          pending_push_notification_ids: []
        })
      } as never,
      {} as never,
      {
        notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined),
        notifyAboutIdentityNotificationsChanged: jest
          .fn()
          .mockResolvedValue(undefined)
      } as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never
    );

    await service.createDrop(
      {
        createDropRequest: { collaborator_ids: ['collaborator-1'] } as never,
        authorId: 'author-profile',
        representativeId: 'author-profile'
      },
      {
        timer: {
          start: jest.fn(),
          stop: jest.fn(),
          getTotalTimePassed: () => ({ toMillis: () => 12 })
        }
      } as never
    );

    const records = stdout.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((record) => record.event === 'WAVE_DROP_POST');
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record).toMatchObject({
      FrameType: 'DROP_POST',
      drop_id: 'drop-1',
      wave_id: 'wave-1'
    });
    for (const hop of [
      'drop_pre_commit_ms',
      'drop_commit_ms',
      'post_commit_wave_score_ms',
      'post_commit_unread_cache_ms',
      'post_commit_push_ms',
      'post_commit_fanout_ms',
      'post_commit_collaborators_ms',
      'post_commit_dm_unread_ms',
      'drop_post_commit_ms',
      'drop_tx_begin_ms',
      'drop_tx_body_ms',
      'drop_tx_commit_ms'
    ]) {
      expect(typeof record[hop]).toBe('number');
    }
    expect(record.drop_post_total_ms).toBeGreaterThanOrEqual(12);
  });

  it('bumps the unread cache before the fan-out and runs the wave-score request beside it', async () => {
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const events: string[] = [];
    let fanoutStarted!: () => void;
    const fanoutRunning = new Promise<void>((resolve) => {
      fanoutStarted = resolve;
    });
    (waveScoreService.requestWaveScoreRefreshBestEffort as jest.Mock)
      .mockReset()
      .mockImplementation(async () => {
        events.push('wave-score-start');
        // Finishes only once the fan-out has started: run one after the
        // other, the post would never complete.
        await fanoutRunning;
        events.push('wave-score-end');
      });
    (invalidateWaveUnreadCacheForWave as jest.Mock).mockImplementation(
      async () => {
        events.push('unread');
      }
    );
    const service = new DropCreationApiService(
      {
        findDropByIdOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'drop-1', wave_id: 'wave-1' })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        )
      } as never,
      {
        createDropApiToUseCaseModel: jest
          .fn()
          .mockReturnValue({ wave_id: 'wave-1', drop_type: DropType.CHAT })
      } as never,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({}),
        execute: jest.fn().mockResolvedValue({
          drop_id: 'drop-1',
          pending_push_notification_ids: []
        })
      } as never,
      {} as never,
      {
        notifyAboutDropUpdate: jest.fn(async () => {
          events.push('fanout-start');
          fanoutStarted();
          events.push('fanout-end');
        }),
        notifyAboutIdentityNotificationsChanged: jest
          .fn()
          .mockResolvedValue(undefined)
      } as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never
    );

    await service.createDrop(
      {
        createDropRequest: {} as never,
        authorId: 'author-profile',
        representativeId: 'author-profile'
      },
      {
        timer: {
          start: jest.fn(),
          stop: jest.fn(),
          getTotalTimePassed: () => ({ toMillis: () => 12 })
        }
      } as never
    );

    expect(events).toEqual([
      'unread',
      'wave-score-start',
      'fanout-start',
      'fanout-end',
      'wave-score-end'
    ]);
  });
});

describe('DropCreationApiService.createDrop reply after commit (1.1)', () => {
  const env = { ...process.env };

  function makeCreateService(enqueue: jest.Mock) {
    const wsListenersNotifier = {
      notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined),
      notifyAboutIdentityNotificationsChanged: jest
        .fn()
        .mockResolvedValue(undefined),
      findConnectedNotificationRecipients: jest.fn().mockResolvedValue([])
    };
    const service = new DropCreationApiService(
      {
        findDropByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'drop-1',
          wave_id: 'wave-1',
          wave: { id: 'wave-1' },
          serial_no: 7
        })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        ),
        // A real marker read, so no failure warning reaches stdout.
        findPreviousSerialNo: jest.fn().mockResolvedValue(6)
      } as never,
      {
        createDropApiToUseCaseModel: jest
          .fn()
          .mockReturnValue({ wave_id: 'wave-1', drop_type: DropType.CHAT })
      } as never,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({}),
        execute: jest.fn().mockResolvedValue({
          drop_id: 'drop-1',
          pending_push_notification_ids: [11, 12],
          dm_unread_recipient_ids: ['dm-reader']
        })
      } as never,
      {} as never,
      wsListenersNotifier as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never,
      undefined,
      undefined,
      // Staging (#2318): the client drop id store comes first.
      undefined,
      { enqueue } as never
    );
    return { service, wsListenersNotifier };
  }

  beforeEach(() => {
    process.env.WS_ASYNC_FANOUT = 'true';
    (sendIdentityPushNotifications as jest.Mock).mockResolvedValue(undefined);
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const create = (service: DropCreationApiService) =>
    service.createDrop(
      {
        createDropRequest: { collaborator_ids: ['collaborator-1'] } as never,
        authorId: 'author-1',
        representativeId: 'author-1'
      },
      { timer: undefined } as never
    );

  it('hands push, DM unread, collaborator and score work to the worker', async () => {
    const enqueue = jest.fn().mockResolvedValue([]);
    const { service, wsListenersNotifier } = makeCreateService(enqueue);

    await create(service);

    expect(enqueue).toHaveBeenCalledWith([
      expect.objectContaining({
        kind: 'drop_created_effects',
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        author_id: 'author-1',
        pending_push_notification_ids: [11, 12],
        dm_unread_recipient_ids: ['dm-reader'],
        collaborator_ids: ['collaborator-1']
      })
    ]);
    expect(wsListenersNotifier.notifyAboutDropUpdate).toHaveBeenCalledTimes(1);
    expect(invalidateWaveUnreadCacheForWave).toHaveBeenCalledWith('wave-1');
    expect(sendIdentityPushNotifications).not.toHaveBeenCalled();
    expect(
      waveScoreService.requestWaveScoreRefreshBestEffort
    ).not.toHaveBeenCalled();
    expect(
      wsListenersNotifier.notifyAboutIdentityNotificationsChanged
    ).not.toHaveBeenCalled();
  });

  it('runs the work inline when the queue does not accept it', async () => {
    const enqueue = jest.fn(async (jobs) => jobs);
    const { service, wsListenersNotifier } = makeCreateService(enqueue);

    await create(service);

    expect(sendIdentityPushNotifications).toHaveBeenCalledWith([11, 12]);
    expect(
      waveScoreService.requestWaveScoreRefreshBestEffort
    ).toHaveBeenCalledWith(['wave-1'], expect.anything(), expect.anything());
    expect(
      wsListenersNotifier.notifyAboutIdentityNotificationsChanged
    ).toHaveBeenCalledWith(['author-1', 'collaborator-1']);
    expect(
      wsListenersNotifier.findConnectedNotificationRecipients
    ).toHaveBeenCalledWith(['dm-reader']);
  });

  it('does not return before the hand-off is accepted', async () => {
    let accept!: () => void;
    const enqueue = jest.fn(
      () =>
        new Promise((resolve) => {
          accept = () => resolve([]);
        })
    );
    const { service } = makeCreateService(enqueue);
    let done = false;
    const post = create(service).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    accept();
    await post;
    expect(done).toBe(true);
  });
});

describe('DropCreationApiService.createDrop after-commit pipeline', () => {
  const env = { ...process.env };
  const defaultDropAfterCommitStagesForTest = () => ({
    readCommittedDrop: async ({ inTransactionDrop }: any) => inTransactionDrop,
    processOutbox: async () => undefined
  });

  beforeEach(() => {
    (sendIdentityPushNotifications as jest.Mock).mockResolvedValue(undefined);
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  function makeService(
    stages: object,
    order: string[],
    findPreviousSerialNo = jest.fn().mockResolvedValue(41)
  ) {
    return new DropCreationApiService(
      {
        findDropByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'drop-1',
          wave_id: 'wave-1',
          wave: { id: 'wave-1' },
          serial_no: 42,
          v: 'tx'
        })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) => {
          const result = await callback({});
          order.push('committed');
          return result;
        }),
        findPreviousSerialNo
      } as never,
      {
        createDropApiToUseCaseModel: jest
          .fn()
          .mockReturnValue({ wave_id: 'wave-1', drop_type: DropType.CHAT })
      } as never,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({}),
        execute: jest.fn().mockResolvedValue({
          drop_id: 'drop-1',
          pending_push_notification_ids: []
        })
      } as never,
      {} as never,
      {
        notifyAboutDropUpdate: jest.fn(async (drop) => {
          order.push(`deliver:${drop.v}`);
        })
      } as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never,
      undefined,
      undefined,
      // Staging (#2318): the client drop id store comes first.
      undefined,
      { enqueue: jest.fn().mockResolvedValue([]) } as never,
      stages as never
    );
  }

  const create = (service: DropCreationApiService) =>
    service.createDrop(
      {
        createDropRequest: {} as never,
        authorId: 'author-1',
        representativeId: 'author-1'
      },
      { timer: undefined } as never
    );

  it.each([false, true])(
    'reads the committed drop first, then delivers it and hands off the outbox (async=%s)',
    async (asyncFanout) => {
      if (asyncFanout) process.env.WS_ASYNC_FANOUT = 'true';
      else delete process.env.WS_ASYNC_FANOUT;
      const order: string[] = [];
      let finishOutbox!: () => void;
      const service = makeService(
        {
          readCommittedDrop: jest.fn(async ({ dropId, inTransactionDrop }) => {
            order.push(`read:${dropId}:${inTransactionDrop.v}`);
            return { ...inTransactionDrop, v: 'writer' };
          }),
          processOutbox: jest.fn(
            ({ dropId, waveId }) =>
              new Promise<void>((resolve) => {
                order.push(`outbox-start:${dropId}:${waveId}`);
                finishOutbox = () => {
                  order.push('outbox-done');
                  resolve();
                };
              })
          )
        },
        order
      );

      let returned: any = null;
      const post = create(service).then((drop) => {
        returned = drop;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Stage 3 started with delivery and the POST waits for it.
      expect(returned).toBeNull();
      finishOutbox();
      await post;

      expect(order).toEqual([
        'committed',
        'read:drop-1:tx',
        'outbox-start:drop-1:wave-1',
        'deliver:writer',
        'outbox-done'
      ]);
      expect(returned).toMatchObject({ id: 'drop-1', v: 'writer' });
    }
  );

  it.each([false, true])(
    'passes the gap marker read after commit to the drop frames (async=%s)',
    async (asyncFanout) => {
      if (asyncFanout) process.env.WS_ASYNC_FANOUT = 'true';
      else delete process.env.WS_ASYNC_FANOUT;
      const findPreviousSerialNo = jest.fn().mockResolvedValue(41);
      const service = makeService(
        defaultDropAfterCommitStagesForTest(),
        [],
        findPreviousSerialNo
      );
      await create(service);
      expect(findPreviousSerialNo).toHaveBeenCalledWith(
        { waveId: 'wave-1', serialNo: 42 },
        expect.anything()
      );
      const notifier = (service as any).wsListenersNotifier;
      expect(notifier.notifyAboutDropUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'drop-1' }),
        expect.anything(),
        { prevSerialNo: 41 }
      );
    }
  );

  it('passes null for the first drop of a wave', async () => {
    const service = makeService(
      defaultDropAfterCommitStagesForTest(),
      [],
      jest.fn().mockResolvedValue(null)
    );
    await create(service);
    expect(
      (service as any).wsListenersNotifier.notifyAboutDropUpdate
    ).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      prevSerialNo: null
    });
  });

  it('sends without a gap marker when its read fails, and still succeeds', async () => {
    const service = makeService(
      defaultDropAfterCommitStagesForTest(),
      [],
      jest.fn().mockRejectedValue(new Error('read failed'))
    );
    const warn = jest.fn();
    (service as any).logger = { warn, error: jest.fn() };
    await expect(create(service)).resolves.toMatchObject({ id: 'drop-1' });
    expect(
      (service as any).wsListenersNotifier.notifyAboutDropUpdate
    ).toHaveBeenCalledWith(expect.anything(), expect.anything(), {});
    expect(warn).toHaveBeenCalledWith(
      'Gap marker read failed for drop drop-1; sending without it',
      expect.any(Error)
    );
  });

  it('logs an outbox hand-off failure without failing the committed POST', async () => {
    const order: string[] = [];
    const service = makeService(
      {
        readCommittedDrop: async ({ inTransactionDrop }: any) =>
          inTransactionDrop,
        processOutbox: jest.fn().mockRejectedValue(new Error('queue down'))
      },
      order
    );
    const error = jest.fn();
    (service as any).logger = { error };

    await expect(create(service)).resolves.toMatchObject({ id: 'drop-1' });
    expect(error).toHaveBeenCalledWith(
      'Failed to hand off post-commit outbox work for drop drop-1',
      expect.any(Error)
    );
  });

  it('defaults to the in-transaction drop and no outbox', async () => {
    const { defaultDropAfterCommitStages } = jest.requireActual(
      '@/api/drops/drop-creation.api.service'
    );
    const drop = { id: 'drop-1' };
    await expect(
      defaultDropAfterCommitStages.readCommittedDrop(
        { dropId: 'drop-1', inTransactionDrop: drop },
        {}
      )
    ).resolves.toBe(drop);
    await expect(
      defaultDropAfterCommitStages.processOutbox(
        { dropId: 'drop-1', waveId: 'wave-1' },
        {}
      )
    ).resolves.toBeUndefined();
  });
});

describe('DropCreationApiService.createDrop media upload ids (R11-2)', () => {
  beforeEach(() => {
    (sendIdentityPushNotifications as jest.Mock).mockResolvedValue(undefined);
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('writes the media with the author’s own upload id, which links its layout hints', async () => {
    const url = 'https://media.example/drops/u/photo.jpg';
    jest.spyOn(dropMediaUploadsDb, 'findById').mockResolvedValue({
      id: 'upload-1',
      profile_id: 'author-profile',
      public_url: url,
      declared_mime_type: 'image/jpeg',
      status: DropMediaUploadStatus.READY,
      drop_id: null,
      wave_id: null
    } as never);
    const execute = jest.fn().mockResolvedValue({
      drop_id: 'drop-1',
      pending_push_notification_ids: []
    });
    const service = new DropCreationApiService(
      {
        findDropByIdOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'drop-1', wave_id: 'wave-1' })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        )
      } as never,
      dropsMappers,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication: jest.fn().mockResolvedValue({}),
        execute
      } as never,
      {} as never,
      {
        notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
      } as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never
    );

    await service.createDrop(
      {
        createDropRequest: {
          wave_id: 'wave-1',
          drop_type: 'CHAT',
          title: null,
          parts: [
            {
              content: 'photo',
              quoted_drop: null,
              media: [
                { url, mime_type: 'image/jpeg', media_upload_id: 'upload-1' }
              ]
            }
          ],
          referenced_nfts: [],
          mentioned_users: [],
          metadata: []
        } as never,
        authorId: 'author-profile',
        representativeId: 'author-profile'
      },
      { timer: undefined } as never
    );

    // Before R11-2 the API mapping dropped the id, so chat media never
    // linked to its upload's hints.
    expect(execute.mock.calls[0][0].parts[0].media).toEqual([
      { url, mime_type: 'image/jpeg', media_upload_id: 'upload-1' }
    ]);
  });
});

describe('DropCreationApiService.createDrop media upload ids on a replay (R11-2)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('returns the published drop when a retry resolves its ids as the first attempt did', async () => {
    const url = 'https://media.example/drops/u/photo.jpg';
    const request = {
      wave_id: 'wave-1',
      drop_type: 'CHAT',
      title: null,
      parts: [
        {
          content: 'photo',
          quoted_drop: null,
          media: [{ url, mime_type: 'image/jpeg', media_upload_id: 'upload-1' }]
        }
      ],
      referenced_nfts: [],
      mentioned_users: [],
      metadata: []
    };
    // What the first attempt published: the model with the upload id kept.
    const publishedModel = dropsMappers.createDropApiToUseCaseModel({
      request: request as never,
      authorId: 'author-profile'
    });
    publishedModel.parts[0].media[0] = {
      ...publishedModel.parts[0].media[0],
      media_upload_id: 'upload-1'
    };
    jest.spyOn(moderationReviewDb, 'savedRequest').mockResolvedValue({
      published_subject_id: 'drop-1',
      scope: {
        context_fingerprint: moderationFingerprint(
          sanitizeDropStructuredFields(publishedModel)
        )
      }
    } as never);
    // Since then the upload was attached to that drop, and its status moved.
    jest.spyOn(dropMediaUploadsDb, 'findById').mockResolvedValue({
      id: 'upload-1',
      profile_id: 'author-profile',
      public_url: url,
      declared_mime_type: 'image/jpeg',
      status: DropMediaUploadStatus.FAILED,
      drop_id: 'drop-1',
      wave_id: 'wave-1'
    } as never);
    const findDropByIdOrThrow = jest
      .fn()
      .mockResolvedValue({ id: 'drop-1', wave_id: 'wave-1' });
    const execute = jest.fn();
    const service = new DropCreationApiService(
      { findDropByIdOrThrow } as never,
      { executeNativeQueriesInTransaction: jest.fn() } as never,
      dropsMappers,
      {
        preResolveIdentityNomination: jest.fn(),
        preparePrePublication: jest.fn(),
        execute
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );

    await expect(
      service.createDrop(
        {
          createDropRequest: request as never,
          authorId: 'author-profile',
          representativeId: 'author-profile'
        },
        { timer: undefined, moderationRequestId: 'request-1' } as never
      )
    ).resolves.toEqual({ id: 'drop-1', wave_id: 'wave-1' });
    expect(findDropByIdOrThrow).toHaveBeenCalledWith(
      { dropId: 'drop-1' },
      expect.anything()
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('DropCreationApiService notify flag (history from the relays)', () => {
  beforeEach(() => {
    (sendIdentityPushNotifications as jest.Mock).mockResolvedValue(undefined);
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const chat = {
    wave_id: 'wave-1',
    drop_type: 'CHAT',
    title: null,
    parts: [{ content: 'gm', quoted_drop: null, media: [] }],
    referenced_nfts: [],
    mentioned_users: [],
    metadata: []
  };

  function aService() {
    const execute = jest.fn().mockResolvedValue({
      drop_id: 'drop-1',
      pending_push_notification_ids: []
    });
    const preparePrePublication = jest.fn().mockResolvedValue({});
    const service = new DropCreationApiService(
      {
        findDropByIdOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'drop-1', wave_id: 'wave-1' })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        ),
        findDropById: jest.fn().mockResolvedValue({
          id: 'drop-1',
          wave_id: 'wave-1',
          author_id: 'author-profile',
          drop_type: DropType.CHAT,
          reply_to_drop_id: null,
          is_additional_action_promised: null
        })
      } as never,
      dropsMappers,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication,
        execute
      } as never,
      {} as never,
      {
        notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
      } as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never
    );
    return { service, execute, preparePrePublication };
  }

  it.each([
    [false, false],
    [true, undefined],
    [undefined, undefined]
  ])(
    'creates with notify %s: the model carries notify %s',
    async (notify, expected) => {
      const { service, execute, preparePrePublication } = aService();
      await service.createDrop(
        {
          createDropRequest: chat as never,
          authorId: 'author-profile',
          representativeId: 'author-profile',
          ...(notify === undefined ? {} : { notify })
        },
        { timer: undefined } as never
      );
      const model = execute.mock.calls[0][0];
      expect(model.notify).toBe(expected);
      expect('notify' in model).toBe(notify === false);
      expect(preparePrePublication.mock.calls[0][0].notify).toBe(expected);
    }
  );

  it.each([false, true])('edits with notify %s', async (notify) => {
    const { service, execute } = aService();
    await service.updateDrop(
      {
        dropId: 'drop-1',
        request: {
          parts: chat.parts,
          title: null,
          referenced_nfts: [],
          mentioned_users: [],
          metadata: []
        } as never,
        authorId: 'author-profile',
        representativeId: 'author-profile',
        notify
      },
      { timer: undefined } as never
    );
    const model = execute.mock.calls[0][0];
    expect(model.drop_id).toBe('drop-1');
    expect(model.notify).toBe(notify ? undefined : false);
  });
});

describe('DropCreationApiService signed posts under their event id', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const request = {
    wave_id: 'wave-1',
    drop_type: 'CHAT',
    title: null,
    parts: [{ content: 'gm', quoted_drop: null, media: [] }],
    referenced_nfts: [],
    mentioned_users: [],
    metadata: []
  };

  it.each([
    ['the author', 'author-profile', { id: 'event-drop' }],
    ['another profile', 'other-profile', null]
  ])(
    "finds a drop on the writer only when it is %s's",
    async (_who, authorId, expected) => {
      const findDropByIdOrThrow = jest
        .fn()
        .mockResolvedValue({ id: 'event-drop' });
      const executeNativeQueriesInTransaction = jest.fn(
        async (callback: (connection: unknown) => unknown) =>
          callback({ tx: 1 })
      );
      const findDropById = jest.fn().mockResolvedValue({
        id: 'event-drop',
        author_id: 'author-profile'
      });
      const service = new DropCreationApiService(
        { findDropByIdOrThrow } as never,
        { executeNativeQueriesInTransaction, findDropById } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );

      await expect(
        service.findAuthorsDrop({ dropId: 'event-drop', authorId }, {})
      ).resolves.toEqual(expected);
      expect(findDropById).toHaveBeenCalledWith('event-drop', { tx: 1 });
      expect(executeNativeQueriesInTransaction).toHaveBeenCalledWith(
        expect.any(Function),
        { isolationLevel: 'READ COMMITTED' }
      );
      if (expected) {
        expect(findDropByIdOrThrow).toHaveBeenCalledWith(
          { dropId: 'event-drop', skipEligibilityCheck: true },
          expect.objectContaining({ connection: { tx: 1 } })
        );
      } else {
        expect(findDropByIdOrThrow).not.toHaveBeenCalled();
      }
    }
  );

  it('finds no drop when there is none', async () => {
    const service = new DropCreationApiService(
      { findDropByIdOrThrow: jest.fn() } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        ),
        findDropById: jest.fn().mockResolvedValue(null)
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    await expect(
      service.findAuthorsDrop(
        { dropId: 'missing', authorId: 'author-profile' },
        {}
      )
    ).resolves.toBeNull();
  });

  it('writes and moderates a new drop under the id it is given', async () => {
    jest
      .spyOn(waveScoreService, 'requestWaveScoreRefreshBestEffort')
      .mockResolvedValue(undefined);
    const execute = jest.fn().mockResolvedValue({
      drop_id: 'event-drop',
      pending_push_notification_ids: []
    });
    const preparePrePublication = jest.fn().mockResolvedValue({});
    const service = new DropCreationApiService(
      {
        findDropByIdOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'event-drop', wave_id: 'wave-1' })
      } as never,
      {
        executeNativeQueriesInTransaction: jest.fn(async (callback) =>
          callback({})
        )
      } as never,
      dropsMappers,
      {
        preResolveIdentityNomination: jest.fn().mockResolvedValue(null),
        preparePrePublication,
        execute
      } as never,
      {} as never,
      {
        notifyAboutDropUpdate: jest.fn().mockResolvedValue(undefined)
      } as never,
      { findByDropId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { createPollForDrop: jest.fn().mockResolvedValue(undefined) } as never
    );

    await service.createDrop(
      {
        createDropRequest: request as never,
        authorId: 'author-profile',
        representativeId: 'author-profile',
        newDropId: 'event-drop'
      },
      { timer: undefined } as never
    );

    expect(preparePrePublication.mock.calls[0][0].new_drop_id).toBe(
      'event-drop'
    );
    expect(execute.mock.calls[0][0].new_drop_id).toBe('event-drop');
  });

  it('returns the published drop to a resend after review signed anew (another event, another id)', async () => {
    // The first send was held for review and published under its event's id.
    const firstModel = {
      ...dropsMappers.createDropApiToUseCaseModel({
        request: request as never,
        authorId: 'author-profile'
      }),
      new_drop_id: 'first-event-drop'
    };
    jest.spyOn(moderationReviewDb, 'savedRequest').mockResolvedValue({
      published_subject_id: 'first-event-drop',
      scope: { context_fingerprint: dropModerationFingerprint(firstModel) }
    } as never);
    const findDropByIdOrThrow = jest
      .fn()
      .mockResolvedValue({ id: 'first-event-drop', wave_id: 'wave-1' });
    const execute = jest.fn();
    const service = new DropCreationApiService(
      { findDropByIdOrThrow } as never,
      { executeNativeQueriesInTransaction: jest.fn() } as never,
      dropsMappers,
      {
        preResolveIdentityNomination: jest.fn(),
        preparePrePublication: jest.fn(),
        execute
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );

    await expect(
      service.createDrop(
        {
          createDropRequest: request as never,
          authorId: 'author-profile',
          representativeId: 'author-profile',
          newDropId: 'second-event-drop'
        },
        { timer: undefined, moderationRequestId: 'request-1' } as never
      )
    ).resolves.toEqual({ id: 'first-event-drop', wave_id: 'wave-1' });
    expect(findDropByIdOrThrow).toHaveBeenCalledWith(
      { dropId: 'first-event-drop' },
      expect.anything()
    );
    expect(execute).not.toHaveBeenCalled();
  });
});
