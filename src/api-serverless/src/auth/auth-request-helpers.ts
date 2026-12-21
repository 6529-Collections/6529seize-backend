import { Request } from 'express';
import { env } from '@/env';
import { isWebAuthCredentialOriginAllowed } from '@/api/api-constants';
import { BadRequestException } from '@/exceptions';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { Timer } from '@/time';
import { ETHEREUM_MAINNET_CHAIN_ID } from '@/api/wallet-signatures/structured-wallet-signatures';
import { normalizeWebAppOrigin } from '@/api/web-app-origins';
import type { WalletAuthClientType } from '@/entities/IWalletAuthSession';

/*
 * Request helpers shared by the hand-wired session routes (auth.routes.ts)
 * and the generated auth handlers. Moved here unchanged from auth.routes.ts:
 * a generated handler cannot import a routes module.
 */

export type RefreshTokenSessionClientType = Exclude<
  WalletAuthClientType,
  'web'
>;

export async function resolveAuthenticatedRole(
  signingAddress: string,
  role: string | null,
  timer: Timer
): Promise<string | null> {
  const signingProfile = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: signingAddress },
    { timer }
  );
  let chosenRole = role;
  if (signingProfile == null) {
    if (role) {
      throw new BadRequestException(
        `You need to create a profile before you can choose a role`
      );
    }
  } else if (!role) {
    chosenRole = signingProfile;
  } else {
    const roleId = await identityFetcher.getProfileIdByIdentityKey(
      { identityKey: role },
      {}
    );
    if (!roleId) {
      throw new BadRequestException(`Role ${role} not found`);
    }
    const hasActiveAction =
      await profileProxyApiService.hasAnyActiveProxyAction({
        granted_to_profile_id: signingProfile,
        granted_by_profile_id: roleId
      });
    if (!hasActiveAction) {
      throw new BadRequestException(
        `Profile ${role} hasn't granted you any active proxy actions, so you can't authenticate as this role.`
      );
    }
    chosenRole = roleId;
  }
  return chosenRole ?? null;
}

export function getAuthWalletChainId(): number {
  const chainId =
    env.getIntOrNull('AUTH_WALLET_CHAIN_ID') ?? ETHEREUM_MAINNET_CHAIN_ID;
  if (!Number.isInteger(chainId) || chainId < 1) {
    throw new Error('AUTH_WALLET_CHAIN_ID must be a positive integer');
  }
  return chainId;
}

export function getUserAgent(
  req: Request<any, any, any, any, any>
): string | null {
  const value = req.headers['user-agent'];
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.find((it) => it.trim().length > 0) ?? null;
  }
  return null;
}

function getRequestOrigin(
  req: Request<any, any, any, any, any>
): string | null {
  const value = req.headers.origin;
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.find((it) => it.trim().length > 0) ?? null;
  }
  return null;
}

export function getNormalizedRequestOrigin(
  req: Request<any, any, any, any, any>
): string | null {
  return normalizeWebAppOrigin(getRequestOrigin(req));
}

export function normalizeDomain(
  value: string | null | undefined
): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).host;
  } catch {
    return null;
  }
}

export function isDesktopSessionOriginAllowed(
  origin: string | null | undefined
): boolean {
  const normalizedOrigin = normalizeWebAppOrigin(origin);
  if (!normalizedOrigin) {
    return false;
  }

  try {
    const url = new URL(normalizedOrigin);
    return (
      url.protocol === 'http:' &&
      !!url.port &&
      (url.hostname === 'localhost' ||
        url.hostname === '127.0.0.1' ||
        url.hostname === '::1' ||
        url.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function assertWebAuthCredentialOriginAllowed(
  origin: string | null | undefined,
  apiHostHeader: unknown
): void {
  if (!origin || !isWebAuthCredentialOriginAllowed(origin, apiHostHeader)) {
    throw new BadRequestException(
      'Wallet auth web session Origin is not allowed'
    );
  }
}
