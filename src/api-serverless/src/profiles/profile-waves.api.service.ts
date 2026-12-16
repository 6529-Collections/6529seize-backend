import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { RequestContext } from '@/request.context';
import { IdentityFrozenException } from '@/identity-freeze/identity-freeze';
import {
  guardProfileWaveChange,
  isNativeProfileCuration,
  isNativeWaveId
} from './native-profile-curation';
import { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { ApiProfileWave } from '@/api/generated/models/ApiProfileWave';
import { ApiSetProfileWaveRequest } from '@/api/generated/models/ApiSetProfileWaveRequest';
import {
  ProfileWaveConflictException,
  profileWavesDb
} from '@/profiles/profile-waves.db';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { curationsDb } from '@/api/curations/curations.db';

function rethrowPreferenceError(error: unknown): never {
  // MySQL rolls the whole transaction back when simultaneous changes to
  // the target curation and the previous selection deadlock.
  if (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && error.code === 'ER_LOCK_DEADLOCK') ||
      ('errno' in error && error.errno === 1213))
  ) {
    throw new ProfileWaveConflictException();
  }
  throw error;
}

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
    return await profileWavesDb
      .executeNativeQueriesInTransaction(async (connection) => {
        const native = guardProfileWaveChange(connection);
        if (native && !isNativeProfileCuration(request)) {
          throw new IdentityFrozenException();
        }
        if (
          native &&
          (request.expected_profile_wave_id === undefined ||
            request.expected_profile_curation_id === undefined)
        ) {
          throw new BadRequestException(
            'Include expected_profile_wave_id and expected_profile_curation_id, using null for absent values.'
          );
        }
        const txCtx = { ...ctx, connection };
        const profileId = await this.assertCanManageProfileWave(
          identityKey,
          txCtx
        );
        const wave = native
          ? await wavesApiDb.findWaveByIdForUpdate(request.wave_id, txCtx)
          : await wavesApiDb.findWaveById(request.wave_id, connection);
        if (!wave) {
          throw new NotFoundException(`Wave ${request.wave_id} not found`);
        }
        if (wave.is_direct_message) {
          throw new ForbiddenException(
            `Direct message waves cannot be profile waves`
          );
        }
        if (wave.visibility_group_id !== null) {
          throw new ForbiddenException(`Profile wave must be public`);
        }
        if (wave.created_by !== profileId) {
          throw new ForbiddenException(
            `You can only select a wave you created as your profile wave`
          );
        }
        const profileCurationId = request.profile_curation_id ?? null;
        if (profileCurationId !== null) {
          const key = { id: profileCurationId, wave_id: wave.id };
          const curation = native
            ? await curationsDb.lockWaveCurationById(key, txCtx)
            : await curationsDb.findWaveCurationById(key, connection);
          if (!curation) {
            throw new NotFoundException(
              `Curation ${profileCurationId} not found`
            );
          }
        }
        if (
          native &&
          !(await this.needsPreferenceChange(profileId, request, txCtx))
        ) {
          return await this.getIdentityOrThrow(identityKey, txCtx);
        }
        await profileWavesDb.setProfileWave(
          {
            profileId,
            waveId: wave.id,
            ...(native && request.expected_profile_wave_id === null
              ? { insertOnly: true }
              : {}),
            profileCurationId
          },
          txCtx
        );
        return await this.getIdentityOrThrow(identityKey, txCtx);
      })
      .catch(rethrowPreferenceError);
  }

  private async needsPreferenceChange(
    profileId: string,
    request: ApiSetProfileWaveRequest,
    ctx: RequestContext
  ): Promise<boolean> {
    // Compare the effective choice shown by GET, including its fallback
    // curation. Only replace a preference the owner explicitly confirmed.
    const selected = await profileWavesDb.findEffectiveProfileWaveByProfileId(
      profileId,
      ctx,
      true
    );
    if (
      selected?.profile_wave_id === request.wave_id &&
      selected.profile_curation_id === request.profile_curation_id
    ) {
      return false;
    }
    if (
      (selected?.profile_wave_id ?? null) !==
        request.expected_profile_wave_id ||
      (selected?.profile_curation_id ?? null) !==
        request.expected_profile_curation_id
    ) {
      throw new ProfileWaveConflictException();
    }
    return true;
  }

  public async clearProfileWave(
    identityKey: string,
    ctx: RequestContext
  ): Promise<ApiIdentity> {
    return await profileWavesDb
      .executeNativeQueriesInTransaction(async (connection) => {
        const native = guardProfileWaveChange(connection);
        const txCtx = { ...ctx, connection };
        const profileId = await this.assertCanManageProfileWave(
          identityKey,
          txCtx
        );
        if (native) {
          const selected = await profileWavesDb.findByProfileId(
            profileId,
            connection,
            true
          );
          // The curation may have been deleted since it was selected.
          if (!selected)
            return await this.getIdentityOrThrow(identityKey, txCtx);
          if (!isNativeWaveId(selected.wave_id)) {
            throw new IdentityFrozenException();
          }
        }
        await profileWavesDb.deleteByProfileId(profileId, txCtx);
        return await this.getIdentityOrThrow(identityKey, txCtx);
      })
      .catch(rethrowPreferenceError);
  }

  private async assertCanManageProfileWave(
    identityKey: string,
    ctx: RequestContext
  ): Promise<string> {
    const authenticationContext = ctx.authenticationContext;
    if (!authenticationContext?.isUserFullyAuthenticated()) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxies cannot change profile waves`);
    }
    const actingProfileId = authenticationContext.getActingAsId();
    if (!actingProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const targetProfileId =
      await identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey },
        ctx
      );
    if (targetProfileId !== actingProfileId) {
      throw new ForbiddenException(`You can only change your own profile wave`);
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
