import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import { ApiWaveMentionSearchResult } from '@/api/generated/models/ApiWaveMentionSearchResult';
import {
  getGroupsUserIsEligibleForReadContext,
  getWaveReadContextProfileId
} from '@/api/waves/wave-access.helpers';
import { wavesApiDb, WavesApiDb } from '@/api/waves/waves.api.db';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import {
  identitiesDb,
  IdentitiesDb,
  WaveMentionSearchCandidate
} from '@/identities/identities.db';
import {
  identityChainIdOf,
  identityChainIds,
  IdentityChainIds,
  IdentityChainIdsById
} from '@/identities/identity-chain-ids';
import { getLevelFromScore } from '@/profiles/profile-level';
import { RequestContext } from '@/request.context';

function toMentionSearchResult(
  candidate: WaveMentionSearchCandidate,
  chainIds: IdentityChainIdsById
): ApiWaveMentionSearchResult {
  return {
    id: candidate.id,
    chain_id: identityChainIdOf(chainIds, candidate.id),
    handle: candidate.handle,
    display: candidate.display,
    pfp: candidate.pfp,
    level: getLevelFromScore(candidate.level_raw)
  };
}

export class WaveMentionSearchApiService {
  constructor(
    private readonly identitiesDb: IdentitiesDb,
    private readonly wavesApiDb: WavesApiDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly identityChainIds: Pick<
      IdentityChainIds,
      'findByProfileIds'
    >
  ) {}

  public async search(
    {
      waveId,
      handle,
      limit
    }: {
      readonly waveId: string;
      readonly handle: string;
      readonly limit: number;
    },
    ctx: RequestContext
  ): Promise<ApiWaveMentionSearchResult[]> {
    const eligibleGroupIds = await getGroupsUserIsEligibleForReadContext(
      this.userGroupsService,
      ctx
    );
    const wave = await this.wavesApiDb
      .findWavesByIds([waveId], eligibleGroupIds, ctx.connection)
      .then((waves) => waves.at(0) ?? null);
    if (!wave) {
      throw new NotFoundException(`Wave ${waveId} not found`);
    }

    const eligibility = wave.visibility_group_id
      ? await this.userGroupsService.getSqlAndParamsByGroupId(
          wave.visibility_group_id,
          ctx
        )
      : null;
    if (wave.visibility_group_id && !eligibility) {
      return [];
    }

    const candidates = await this.identitiesDb.searchWaveMentionCandidates(
      {
        handle,
        limit,
        excludedProfileId: getWaveReadContextProfileId(
          ctx.authenticationContext
        )
      },
      eligibility,
      ctx
    );
    return this.toMentionSearchResults(candidates, ctx);
  }

  public async searchDraft(
    {
      visibilityGroupId,
      handle,
      limit
    }: {
      readonly visibilityGroupId: string | null;
      readonly handle: string;
      readonly limit: number;
    },
    ctx: RequestContext
  ): Promise<ApiWaveMentionSearchResult[]> {
    const actingProfileId = ctx.authenticationContext?.getActingAsId() ?? null;
    if (!actingProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }

    const eligibility = visibilityGroupId
      ? await this.userGroupsService.getSqlAndParamsByGroupId(
          visibilityGroupId,
          ctx
        )
      : null;
    if (visibilityGroupId && !eligibility) {
      return [];
    }

    const candidates = await this.identitiesDb.searchWaveMentionCandidates(
      {
        handle,
        limit,
        excludedProfileId: actingProfileId
      },
      eligibility,
      ctx
    );
    return this.toMentionSearchResults(candidates, ctx);
  }

  private async toMentionSearchResults(
    candidates: WaveMentionSearchCandidate[],
    ctx: RequestContext
  ): Promise<ApiWaveMentionSearchResult[]> {
    const chainIds = await this.identityChainIds.findByProfileIds(
      candidates.map((candidate) => candidate.id),
      ctx
    );
    return candidates.map((candidate) =>
      toMentionSearchResult(candidate, chainIds)
    );
  }
}

export const waveMentionSearchApiService = new WaveMentionSearchApiService(
  identitiesDb,
  wavesApiDb,
  userGroupsService,
  identityChainIds
);
