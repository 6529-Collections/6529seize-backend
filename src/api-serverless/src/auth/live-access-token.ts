import { UnauthorisedException } from '@/exceptions';
import { authDb } from './auth.db';
import { assertSessionRoleStillGranted } from './auth-session-v2';
import { toWalletAuthSignatureFormat } from './access-token-session';
import {
  type AccessTokenClaims,
  getVerifiedAccessTokenClaimsOrNull
} from './access-token-wallet';

export async function hasLiveAccessSession(
  claims: AccessTokenClaims
): Promise<boolean> {
  if (!claims.sessionId || !claims.clientType) return false;
  const session = await authDb.getActiveAccessSession(claims.sessionId);
  if (
    !session ||
    session.address.toLowerCase() !== claims.wallet ||
    session.client_type !== claims.clientType ||
    session.role !== (claims.role ?? null) ||
    toWalletAuthSignatureFormat(session.signature_format) !==
      (claims.binding ?? null)
  )
    return false;
  if (session.role !== null) {
    if (!session.role) return false;
    try {
      await assertSessionRoleStillGranted(claims.wallet, session.role);
    } catch (error) {
      if (error instanceof UnauthorisedException) return false;
      throw error;
    }
  }
  return claims.exp > Date.now() / 1000;
}

export async function getLiveAccessWalletOrNull(
  authorization: unknown,
  resolveJwtSecret: () => string
): Promise<string | null> {
  const claims = getVerifiedAccessTokenClaimsOrNull(
    authorization,
    resolveJwtSecret
  );
  return claims && (await hasLiveAccessSession(claims)) ? claims.wallet : null;
}
