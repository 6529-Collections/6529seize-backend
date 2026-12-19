import { Request } from 'express';
import * as Joi from 'joi';
import { getAuthenticatedWalletOrNull } from '@/api/auth/auth';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  BadRequestException,
  CustomApiCompliantException,
  UnauthorisedException
} from '@/exceptions';
import { ApiCreateConnectionShareRequest } from '@/api/generated/models/ApiCreateConnectionShareRequest';
import { ApiCreateLegacyDesktopConnectionShareRequest } from '@/api/generated/models/ApiCreateLegacyDesktopConnectionShareRequest';
import { ApiRedeemConnectionShareRequest } from '@/api/generated/models/ApiRedeemConnectionShareRequest';
import {
  CreateLegacyDesktopConnectionShareRequest,
  CreateLegacyDesktopConnectionShareResponse,
  CreateWalletConnectionShareRequest,
  CreateWalletConnectionShareResponse,
  RedeemWalletConnectionShareRequest,
  RedeemWalletConnectionShareResponse
} from '@/api/generated/routes/operations';
import { assertLegacyRefreshEnabled } from '@/api/auth/auth-legacy-refresh';
import { authDb } from '@/api/auth/auth.db';
import {
  createConnectionShare,
  hasActiveNativeSessionForAddressAndRole,
  hasActiveWebSessionForAddressAndRole,
  isAuthConnectionSharingEnabled,
  redeemConnectionShare
} from '@/api/auth/auth-session-v2';
import {
  isConnectionShareRedeemLimited,
  recordConnectionShareRedeem,
  recordFailedConnectionShareRedeem
} from '@/api/auth/connection-share-redeem-guard';
import { getIp } from '@/api/policies/policies';
import {
  getNormalizedRequestOrigin,
  getUserAgent,
  type RefreshTokenSessionClientType
} from '@/api/auth/auth-request-helpers';

/*
 * The connection share routes, served by the generated router:
 * POST /auth/connection-share, /auth/connection-share/legacy-desktop and
 * /auth/connection-share/redeem. Their bodies moved here unchanged from
 * auth.routes.ts; each returns what the route sent, and the generated route
 * sends it with the documented 201. Login (passport) and the legacy-use
 * metric run before them as they did.
 */

interface ConnectionShareAuthProof {
  readonly role?: string | null;
  readonly client_type?: RefreshTokenSessionClientType;
  readonly client_address?: string;
  readonly native_refresh_token?: string;
}

export async function handleCreateWalletConnectionShare(
  req: CreateWalletConnectionShareRequest
): Promise<CreateWalletConnectionShareResponse> {
  assertConnectionSharingEnabled();
  const shareRequest = getValidatedByJoiOrThrow(
    req.body,
    CreateConnectionShareRequestSchema
  );
  const { authenticatedWallet, authRole } =
    await getAuthenticatedConnectionShareContext(req, shareRequest);
  const created = await createConnectionShare({
    address: authenticatedWallet,
    role: authRole,
    encryptedDeviceSetup: shareRequest.encrypted_device_setup ?? null,
    targetClientType: shareRequest.target_client_type
  });
  return created;
}

export async function handleCreateLegacyDesktopConnectionShare(
  req: CreateLegacyDesktopConnectionShareRequest
): Promise<CreateLegacyDesktopConnectionShareResponse> {
  assertConnectionSharingEnabled();
  assertLegacyRefreshEnabled();
  const legacyShareRequest = getValidatedByJoiOrThrow(
    req.body ?? {},
    CreateLegacyDesktopConnectionShareRequestSchema
  );
  const { authenticatedWallet, authRole } =
    await getAuthenticatedConnectionShareContext(req, legacyShareRequest);
  const refreshToken = await authDb.retrieveOrGenerateRefreshToken(
    authenticatedWallet,
    authRole
  );
  const queryParams = new URLSearchParams({
    token: refreshToken,
    address: authenticatedWallet
  });
  if (authRole) {
    queryParams.set('role', authRole);
  }
  return {
    refresh_token: refreshToken,
    address: authenticatedWallet,
    role: authRole,
    deep_link_path: `/accept-connection-sharing?${queryParams.toString()}`
  };
}

export async function handleRedeemWalletConnectionShare(
  req: RedeemWalletConnectionShareRequest
): Promise<RedeemWalletConnectionShareResponse> {
  assertConnectionSharingEnabled();
  const redeemRequest = getValidatedByJoiOrThrow(
    req.body,
    RedeemConnectionShareRequestSchema
  );
  const target = redeemRequest.target_client_type;
  const sourceIp = getIp(req);
  if (await isConnectionShareRedeemLimited(sourceIp)) {
    recordConnectionShareRedeem({
      target,
      outcome: 'limited',
      withDeviceSetup: false
    });
    throw new CustomApiCompliantException(
      429,
      'Too many invalid connection share codes; try again later'
    );
  }
  const redeemed = await redeemConnectionShare({
    connectionShareCode: redeemRequest.connection_share_code,
    targetClientType: redeemRequest.target_client_type,
    userAgent: getUserAgent(req)
  });
  if (!redeemed) {
    await recordFailedConnectionShareRedeem(sourceIp);
    recordConnectionShareRedeem({
      target,
      outcome: 'refused',
      withDeviceSetup: false
    });
    throw new UnauthorisedException('Invalid connection share code');
  }
  recordConnectionShareRedeem({
    target,
    outcome: 'ok',
    withDeviceSetup: redeemed.response.encrypted_device_setup != null
  });
  return redeemed.response;
}

function assertConnectionSharingEnabled(): void {
  if (!isAuthConnectionSharingEnabled()) {
    throw new BadRequestException('Wallet auth connection sharing is disabled');
  }
}

async function getAuthenticatedConnectionShareContext(
  req: Request<any, any, any, any, any>,
  shareRequest: ConnectionShareAuthProof
): Promise<{
  readonly authenticatedWallet: string;
  readonly authRole: string | null;
}> {
  const authenticatedWallet = getAuthenticatedWalletOrNull(req)?.toLowerCase();
  if (!authenticatedWallet) {
    throw new UnauthorisedException('Authentication required');
  }
  const authRole = ((req.user as any)?.role ?? null) as string | null;
  if (shareRequest.role !== undefined && shareRequest.role !== authRole) {
    throw new BadRequestException(
      'Share role must match authenticated session role'
    );
  }

  if (shareRequest.client_type) {
    if (
      !shareRequest.client_address ||
      !shareRequest.native_refresh_token ||
      shareRequest.client_address.toLowerCase() !== authenticatedWallet
    ) {
      throw new BadRequestException(
        'Share source session must match authenticated wallet'
      );
    }

    const hasActiveMatchingNativeSession =
      await hasActiveNativeSessionForAddressAndRole({
        address: authenticatedWallet,
        role: authRole,
        nativeRefreshToken: shareRequest.native_refresh_token,
        clientType: shareRequest.client_type
      });
    if (!hasActiveMatchingNativeSession) {
      throw new UnauthorisedException(
        'Connection sharing requires an active session-v2 refresh-token session'
      );
    }
    return { authenticatedWallet, authRole };
  }

  const hasActiveMatchingWebSession =
    await hasActiveWebSessionForAddressAndRole({
      cookieHeader: req.headers.cookie,
      address: authenticatedWallet,
      role: authRole,
      requestOrigin: getNormalizedRequestOrigin(req)
    });
  if (!hasActiveMatchingWebSession) {
    throw new UnauthorisedException(
      'Connection sharing requires an active session-v2 web session'
    );
  }
  return { authenticatedWallet, authRole };
}

const CreateConnectionShareRequestSchema: Joi.ObjectSchema<ApiCreateConnectionShareRequest> =
  Joi.object<ApiCreateConnectionShareRequest>({
    target_client_type: Joi.string().valid('native', 'desktop').required(),
    role: Joi.string().optional().allow(null),
    encrypted_device_setup: Joi.string()
      .max(32768)
      .pattern(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/)
      .optional(),
    client_type: Joi.string().valid('native', 'desktop').optional(),
    client_address: Joi.string().optional(),
    native_refresh_token: Joi.string().hex().length(128).optional()
  })
    .and('client_type', 'client_address', 'native_refresh_token')
    .unknown(false);

const CreateLegacyDesktopConnectionShareRequestSchema: Joi.ObjectSchema<ApiCreateLegacyDesktopConnectionShareRequest> =
  Joi.object<ApiCreateLegacyDesktopConnectionShareRequest>({
    role: Joi.string().optional().allow(null),
    client_type: Joi.string().valid('native', 'desktop').optional(),
    client_address: Joi.string().optional(),
    native_refresh_token: Joi.string().hex().length(128).optional()
  })
    .and('client_type', 'client_address', 'native_refresh_token')
    .unknown(false);

const RedeemConnectionShareRequestSchema: Joi.ObjectSchema<ApiRedeemConnectionShareRequest> =
  Joi.object<ApiRedeemConnectionShareRequest>({
    connection_share_code: Joi.string().hex().length(64).required(),
    target_client_type: Joi.string().valid('native', 'desktop').required()
  }).unknown(false);
