import type { UserGroupsService } from '@/api/community-members/user-groups.service';
import type { IdentityFetcher } from '@/api/identities/identity.fetcher';
import type { IdentitySubscriptionsDb } from '@/api/identity-subscriptions/identity-subscriptions.db';
import { ApiWaveOverviewMapper } from '@/api/waves/api-wave-overview.mapper';
import type { DirectMessageWaveDisplayService } from '@/api/waves/direct-message-wave-display.service';
import type { WavesApiDb } from '@/api/waves/waves.api.db';
import type { DropsDb } from '@/drops/drops.db';

/**
 * A real ApiWaveOverviewMapper over empty stubbed reads, for unit tests of
 * the responses that embed wave overviews. The waves in `staying` stay on
 * 6529.io and every other wave moves; `chainIds` gives waves their chain
 * ids. Returns the mapper and the stays_on_site and chain id lookups.
 */
export function waveOverviewMapperWithScope({
  staying = [],
  chainIds = {}
}: {
  readonly staying?: readonly string[];
  readonly chainIds?: Readonly<Record<string, string>>;
} = {}) {
  const staysForDisplay = jest.fn(
    async (waveIds: string[]) =>
      new Map(waveIds.map((id) => [id, staying.includes(id)]))
  );
  const toChainIds = jest.fn(
    async (_kind: string, waveIds: string[]) =>
      new Map(
        waveIds.flatMap((id): [string, string][] =>
          chainIds[id] ? [[id, chainIds[id]]] : []
        )
      )
  );
  const wavesApiDb = {
    findVisibleParentWavesByChildWaveIds: jest.fn().mockResolvedValue({}),
    findWavesMetricsByWaveIds: jest.fn().mockResolvedValue({}),
    findWaveIdsWithVisibleSubwaves: jest.fn().mockResolvedValue(new Set()),
    findWaveIdsWithCompetitions: jest.fn().mockResolvedValue(new Set()),
    whichOfWavesArePinnedByGivenProfile: jest.fn().mockResolvedValue(new Set()),
    findWaveReaderMetricsByWaveIds: jest.fn().mockResolvedValue({}),
    findIdentityUnreadDropsSummaryByWaveId: jest.fn().mockResolvedValue({}),
    findWaveChatDropCooldownsByWaveIds: jest.fn().mockResolvedValue({}),
    findFollowedSubwaveOverviewContextsByParentWaveId: jest
      .fn()
      .mockResolvedValue({})
  };
  const dropsDb = {
    getDropPartOnes: jest.fn().mockResolvedValue({}),
    getDropPartOneMedia: jest.fn().mockResolvedValue({})
  };
  const identitySubscriptionsDb = {
    findIdentitySubscriptionActionsOfTargets: jest.fn().mockResolvedValue({})
  };
  const userGroupsService = {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
  };
  const directMessageWaveDisplayService = {
    resolveWaveDisplayByWaveIdForContext: jest.fn().mockResolvedValue({})
  };
  const identityFetcher = {
    getOverviewsByIds: jest.fn().mockResolvedValue({})
  };
  const mapper = new ApiWaveOverviewMapper(
    wavesApiDb as unknown as WavesApiDb,
    dropsDb as unknown as DropsDb,
    identitySubscriptionsDb as unknown as IdentitySubscriptionsDb,
    userGroupsService as unknown as UserGroupsService,
    directMessageWaveDisplayService as unknown as DirectMessageWaveDisplayService,
    identityFetcher as unknown as IdentityFetcher,
    { staysForDisplay },
    { toChainIds }
  );
  return { mapper, staysForDisplay, toChainIds };
}
