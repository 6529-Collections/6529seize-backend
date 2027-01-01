import { appFeatures } from '@/app-features';
import { beforeCommit } from '@/db/after-commit';
import {
  assertIdentityNotFrozenAtCommit,
  IdentityFrozenException,
  isIdentityOnChain
} from '@/identity-freeze/identity-freeze';
import type { RequestContext } from '@/request.context';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';

/** Only the site's display preference reopens after both moves. */
export function nativeProfileCurationsOpen(): boolean {
  return (
    !appFeatures.isIdentityFrozen() &&
    !appFeatures.isWavesFrozen() &&
    isIdentityOnChain() &&
    isWavesSwitchedOn()
  );
}

/** Imported Waves keep their local IDs. Native Waves use 32-byte chain IDs. */
export function isNativeWaveId(id: unknown): boolean {
  return typeof id === 'string' && /^0x[0-9a-f]{64}$/.test(id);
}

export function isNativeProfileCuration(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    'wave_id' in body &&
    isNativeWaveId(body.wave_id) &&
    'profile_curation_id' in body &&
    typeof body.profile_curation_id === 'string' &&
    body.profile_curation_id.trim().length > 0
  );
}

/** Keep the original check for every transaction begun before the move. */
export function guardProfileWaveChange(
  connection: RequestContext['connection']
): boolean {
  if (!nativeProfileCurationsOpen()) {
    assertIdentityNotFrozenAtCommit(connection);
    return false;
  }
  beforeCommit(connection, 'native-profile-curation', () => {
    if (!nativeProfileCurationsOpen()) throw new IdentityFrozenException();
  });
  return true;
}
