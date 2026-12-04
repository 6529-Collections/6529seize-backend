import { ForbiddenException, NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import { assertIdentityNotFrozenAtCommit } from '@/identity-freeze/identity-freeze';
import { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { ApiProfileWave } from '@/api/generated/models/ApiProfileWave';
import { ApiSetProfileWaveRequest } from '@/api/generated/models/ApiSetProfileWaveRequest';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { curationsDb } from '@/api/curations/curations.db';

export class ProfileWavesApiService {
  public async getProfileWave(
    identityKey: string,
    ctx: RequestContext
  ): Promise<ApiProfileWave> {
    const profileId = await identityFetcher.getProfileIdByIdentityKeyOrThrow(
      { identityKey },
      ctx
    );
    const profileWave =
      await profileWavesDb.findEffectiveProfileWaveByProfileId(profileId, ctx);
    return {
      profile_wave_id: profileWave?.profile_wave_id ?? null,
      profile_curation_id: profileWave?.profile_curation_id ?? null
    };
  }

  public async setProfileWave(
    identityKey: string,
    request: ApiSetProfileWaveRequest,
    ctx: RequestContext
  ): Promise<ApiIdentity> {
    return await profileWavesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        assertIdentityNotFrozenAtCommit(connection);
        const txCtx = { ...ctx, connection };
        const profileId = await this.assertCanManageProfileWave(
          identityKey,
          txCtx
        );
        const wave = await wavesApiDb.findWaveById(request.wave_id, connection);
        if (!wave) {
          throw new NotFoundException(`Wave ${request.wave_id} not found`);
        }
        if (wave.is_direct_message) {
          throw new ForbiddenException(
            `Direct message waves cannot be identity waves`
          );
        }
        if (wave.visibility_group_id !== null) {
          throw new ForbiddenException(`Identity wave must be public`);
        }
        if (wave.created_by !== profileId) {
          throw new ForbiddenException(
            `You can only select a wave you created as your identity wave`
          );
        }
        const profileCurationId = request.profile_curation_id ?? null;
        if (profileCurationId !== null) {
          const curation = await curationsDb.findWaveCurationById(
            { id: profileCurationId, wave_id: wave.id },
            connection
          );
          if (!curation) {
            throw new NotFoundException(
              `Curation ${profileCurationId} not found`
            );
          }
        }
        await profileWavesDb.setProfileWave(
          {
            profileId,
            waveId: wave.id,
            profileCurationId
          },
          txCtx
        );
        return await this.getIdentityOrThrow(identityKey, txCtx);
      }
    );
  }

  public async clearProfileWave(
    identityKey: string,
    ctx: RequestContext
  ): Promise<ApiIdentity> {
    return await profileWavesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        assertIdentityNotFrozenAtCommit(connection);
        const txCtx = { ...ctx, connection };
        const profileId = await this.assertCanManageProfileWave(
          identityKey,
          txCtx
        );
        await profileWavesDb.deleteByProfileId(profileId, txCtx);
        return await this.getIdentityOrThrow(identityKey, txCtx);
      }
    );
  }

  private async assertCanManageProfileWave(
    identityKey: string,
    ctx: RequestContext
  ): Promise<string> {
    const authenticationContext = ctx.authenticationContext;
    if (!authenticationContext?.isUserFullyAuthenticated()) {
      throw new ForbiddenException(`Please create an identity first`);
    }
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxies cannot change identity waves`);
    }
    const actingProfileId = authenticationContext.getActingAsId();
    if (!actingProfileId) {
      throw new ForbiddenException(`Please create an identity first`);
    }
    const targetProfileId =
      await identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey },
        ctx
      );
    if (targetProfileId !== actingProfileId) {
      throw new ForbiddenException(
        `You can only change your own identity wave`
      );
    }
    return actingProfileId;
  }

  private async getIdentityOrThrow(
    identityKey: string,
    ctx: RequestContext
  ): Promise<ApiIdentity> {
    const identity =
      await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey },
        ctx
      );
    if (!identity) {
      throw new NotFoundException(`Identity ${identityKey} not found`);
    }
    return identity;
  }
}

export const profileWavesApiService = new ProfileWavesApiService();
