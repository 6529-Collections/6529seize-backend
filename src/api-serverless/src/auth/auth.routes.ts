import { Request, Response } from 'express';
import { ApiResponse } from '../api-response';
import * as Joi from 'joi';
import { ethers } from 'ethers';
import { getJwtSecret } from './auth';
import { asyncRouter } from '../async.router';
import { getValidatedByJoiOrThrow } from '../validation';
import {
  BadRequestException,
  UnauthorisedException
} from '../../../exceptions';
import { ApiSessionLoginRequest } from '../generated/models/ApiSessionLoginRequest';
import { ApiSessionLogoutNativeRequest } from '../generated/models/ApiSessionLogoutNativeRequest';
import { ApiSessionLogoutWebRequest } from '../generated/models/ApiSessionLogoutWebRequest';
import { ApiSessionRefreshNativeRequest } from '../generated/models/ApiSessionRefreshNativeRequest';
import { ApiSessionRefreshWebRequest } from '../generated/models/ApiSessionRefreshWebRequest';
import { CreateWalletAuthSession201Response } from '../generated/models/CreateWalletAuthSession201Response';
import { LogoutWalletAuthSessionRequest } from '../generated/models/LogoutWalletAuthSessionRequest';
import { RefreshWalletAuthSessionRequest } from '../generated/models/RefreshWalletAuthSessionRequest';
import { Timer } from '../../../time';
import {
  createNativeSession,
  createWebSession,
  logoutNativeSession,
  logoutWebSession,
  refreshNativeSession,
  refreshWebSessionForAddress
} from './auth-session-v2';
import {
  consumeStructuredWalletSignatureNonce,
  isStructuredWalletSignatureMessage,
  parseStructuredWalletSignatureMessage,
  verifyStructuredWalletSignature
} from '../wallet-signatures/structured-wallet-signatures';
import {
  consumeSiweWalletAuthNonce,
  resolveSiweWalletAuthApiAudience,
  type VerifiedSessionChallenge,
  type VerifiedSiweWebAuth,
  verifySessionChallengeToken,
  verifySiweWebAuthSignature
} from '../wallet-signatures/siwe-wallet-auth';
import type {
  ParsedStructuredWalletSignatureMessage,
  StructuredWalletSignatureSessionType
} from '../wallet-signatures/structured-wallet-signatures';
import type { WalletAuthClientType } from '@/entities/IWalletAuthSession';
import { toRecordedRequestOrigin } from '../web-app-origins';
import { Logger } from '@/logging';
import { ApiDeviceGrant } from '@/api/generated/models/ApiDeviceGrant';
import { deviceGrantsService } from '@/api/device-signing/device-grants.service';
import type { GrantRegistrationRequest } from '@/api/device-signing/grant-origins';
import {
  assertWebAuthCredentialOriginAllowed,
  getAuthWalletChainId,
  getNormalizedRequestOrigin,
  getUserAgent,
  isDesktopSessionOriginAllowed,
  normalizeDomain,
  type RefreshTokenSessionClientType,
  resolveAuthenticatedRole
} from '@/api/auth/auth-request-helpers';

/*
 * The three session routes stay hand-wired: they set or clear the session
 * cookies. The other seven auth routes are served by the generated router
 * (legacy-auth.handlers.ts, session-nonce.handler.ts,
 * connection-share.handlers.ts).
 */

const router = asyncRouter();
const logger = Logger.get('AUTH_ROUTES');

router.post(
  '/session-login',
  async function (
    req: Request<any, any, ApiSessionLoginRequest, any, any>,
    res: Response<ApiResponse<CreateWalletAuthSession201Response>>
  ) {
    const timer = Timer.getFromRequest(req);
    const loginRequest = getValidatedByJoiOrThrow(
      req.body,
      SessionLoginRequestSchema
    );
    const challenge = verifySessionChallengeForLogin(
      req,
      loginRequest.server_signature
    );
    if (challenge.format === 'siwe') {
      await loginWithSiweSessionChallenge({
        req,
        res,
        loginRequest,
        message: challenge.message,
        signedClientOrigin: challenge.clientOrigin,
        timer
      });
      return;
    }
    await loginWithLegacySessionChallenge({
      req,
      res,
      loginRequest,
      message: challenge.message,
      timer
    });
  }
);

function verifySessionChallengeForLogin(
  req: Request<any, any, any, any, any>,
  token: string
): VerifiedSessionChallenge {
  try {
    return verifySessionChallengeToken({
      token,
      expectedApiAudience: resolveSiweWalletAuthApiAudience(req.headers.host),
      jwtSecret: getJwtSecret()
    });
  } catch {
    throw new UnauthorisedException('Authentication failed');
  }
}

interface SessionLoginFlowParams {
  readonly req: Request<any, any, ApiSessionLoginRequest, any, any>;
  readonly res: Response<ApiResponse<CreateWalletAuthSession201Response>>;
  readonly loginRequest: ApiSessionLoginRequest;
  readonly message: string;
  readonly timer: Timer;
}

interface SiweSessionLoginFlowParams extends SessionLoginFlowParams {
  readonly signedClientOrigin: string;
}

async function loginWithSiweSessionChallenge({
  req,
  res,
  loginRequest,
  message,
  signedClientOrigin,
  timer
}: SiweSessionLoginFlowParams): Promise<void> {
  if (loginRequest.client_type !== 'web') {
    throw new BadRequestException(
      'SIWE wallet auth challenges require a web session'
    );
  }
  assertSessionOriginMatchesRequest(req, signedClientOrigin);
  const verified = await verifySiweWebAuthSignature({
    message,
    signature: loginRequest.client_signature,
    expectedAddress: loginRequest.client_address,
    expectedChainId: getAuthWalletChainId(),
    expectedClientOrigin: signedClientOrigin,
    domainScope: { apiHost: req.headers.host }
  });
  if (!verified) {
    throw new UnauthorisedException('Invalid client signature');
  }
  const chosenRole = await resolveAuthenticatedRole(
    verified.address,
    loginRequest.role ?? null,
    timer
  );
  if (!(await consumeSiweWalletAuthNonce(verified))) {
    throw new UnauthorisedException(
      'Invalid or consumed wallet auth challenge'
    );
  }
  const created = await createWebSession({
    address: verified.address,
    role: chosenRole,
    userAgent: getUserAgent(req),
    signatureDomain: verified.domain,
    clientOrigin: signedClientOrigin,
    apiHost: req.headers.host,
    signatureFormat: 'siwe'
  });
  const deviceGrant = await storeVerifiedDeviceGrant({
    verified,
    message,
    walletSignature: loginRequest.client_signature,
    deviceLabel: loginRequest.device_label,
    timer,
    registration: {
      apiHost: req.headers.host,
      requestOrigin: signedClientOrigin,
      session: {
        clientType: 'web',
        binding: 'siwe',
        sessionId: created.sessionId
      }
    }
  });
  res.setHeader('Set-Cookie', created.setCookie);
  res
    .status(201)
    .send(
      deviceGrant
        ? { ...created.response, device_grant: deviceGrant }
        : created.response
    );
}

/**
 * Stores the device grant carried by a verified SIWE login. A failure is
 * logged and never fails the login; the session is simply returned without
 * a grant.
 */
async function storeVerifiedDeviceGrant({
  verified,
  message,
  walletSignature,
  deviceLabel,
  timer,
  registration
}: {
  readonly verified: VerifiedSiweWebAuth;
  readonly message: string;
  readonly walletSignature: string;
  readonly deviceLabel: string | undefined;
  readonly timer: Timer;
  readonly registration: GrantRegistrationRequest;
}): Promise<ApiDeviceGrant | null> {
  if (!verified.deviceGrant) {
    return null;
  }
  try {
    return await deviceGrantsService.storeLoginGrant(
      {
        terms: verified.deviceGrant,
        message,
        walletSignature,
        wallet: verified.address,
        domain: verified.domain,
        chainId: verified.chainId,
        issuedAt: verified.issuedAt,
        deviceLabel,
        ...(verified.mlsDeviceGrant
          ? { encryptedDmDeviceKey: verified.mlsDeviceGrant.deviceKey }
          : {}),
        registration
      },
      { timer }
    );
  } catch (error) {
    logger.error(
      `Failed to store device grant for wallet ${verified.address}`,
      error
    );
    return null;
  }
}

async function loginWithLegacySessionChallenge({
  req,
  res,
  loginRequest,
  message,
  timer
}: SessionLoginFlowParams): Promise<void> {
  const parsedMessage = assertSessionLoginSignatureType(
    message,
    loginRequest.client_type
  );
  assertLegacySessionOriginAllowed(
    req,
    loginRequest.client_type,
    parsedMessage
  );
  const signingAddress = await verifyLegacySessionWalletSignature({
    message,
    signature: loginRequest.client_signature,
    expectedAddress: loginRequest.client_address,
    parsedMessage,
    apiHost: req.headers.host
  });
  const chosenRole = await resolveAuthenticatedRole(
    signingAddress,
    loginRequest.role ?? null,
    timer
  );
  if (!(await consumeStructuredWalletSignatureNonce(parsedMessage))) {
    throw new UnauthorisedException(
      'Invalid or consumed wallet auth challenge'
    );
  }

  if (isRefreshTokenSessionClientType(loginRequest.client_type)) {
    const created = await createNativeSession({
      address: signingAddress,
      role: chosenRole,
      userAgent: getUserAgent(req),
      clientType: loginRequest.client_type,
      origin: {
        signatureFormat: 'structured',
        signatureDomain: parsedMessage.domain,
        clientOrigin: parsedMessage.clientOrigin ?? null,
        requestOrigin: toRecordedRequestOrigin(req.headers.origin)
      }
    });
    res.status(201).send(created.response);
    return;
  }

  if (!parsedMessage.clientOrigin) {
    throw new BadRequestException(
      'Wallet auth web sessions require a client origin'
    );
  }
  const created = await createWebSession({
    address: signingAddress,
    role: chosenRole,
    userAgent: getUserAgent(req),
    signatureDomain: parsedMessage.domain,
    clientOrigin: parsedMessage.clientOrigin,
    apiHost: req.headers.host,
    signatureFormat: 'structured'
  });
  res.setHeader('Set-Cookie', created.setCookie);
  res.status(201).send(created.response);
}

function assertLegacySessionOriginAllowed(
  req: Request<any, any, any, any, any>,
  clientType: WalletAuthClientType,
  parsedMessage: ParsedStructuredWalletSignatureMessage
): void {
  if (clientType === 'desktop') {
    assertDesktopSessionOriginAllowed(req, parsedMessage);
    return;
  }
  if (clientType !== 'web') {
    return;
  }
  if (!parsedMessage.clientOrigin) {
    throw new BadRequestException(
      'Wallet auth web sessions require a client origin'
    );
  }
  assertWebAuthCredentialOriginAllowed(
    parsedMessage.clientOrigin,
    req.headers.host
  );
  assertSessionOriginMatchesRequest(req, parsedMessage.clientOrigin);
}

async function verifyLegacySessionWalletSignature({
  message,
  signature,
  expectedAddress,
  parsedMessage,
  apiHost
}: {
  readonly message: string;
  readonly signature: string;
  readonly expectedAddress: string;
  readonly parsedMessage: ParsedStructuredWalletSignatureMessage;
  readonly apiHost: unknown;
}): Promise<string> {
  if (!ethers.isAddress(expectedAddress)) {
    throw new BadRequestException('Invalid client address');
  }
  const signingAddress = await verifyStructuredWalletSignature({
    message,
    signature,
    expectedAddress,
    expectedChainId: getAuthWalletChainId(),
    expectedAction: 'login',
    expectedKind: 'authentication',
    requireAllowedDomain: parsedMessage.sessionType === 'first_party_web',
    domainScope: { apiHost },
    consumeNonce: false
  });
  if (!signingAddress) {
    throw new UnauthorisedException('Invalid client signature');
  }
  return signingAddress;
}

router.post(
  '/session-refresh',
  async function (
    req: Request<
      any,
      any,
      RefreshWalletAuthSessionRequest | undefined,
      any,
      any
    >,
    res: Response<ApiResponse<CreateWalletAuthSession201Response>>
  ) {
    const body = req.body ?? {};
    const clientType = getSessionClientType(body);
    if (isRefreshTokenSessionClientType(clientType)) {
      const refreshRequest = getValidatedByJoiOrThrow(
        body,
        SessionRefreshNativeRequestSchema
      );
      const refreshed = await refreshNativeSession({
        address: refreshRequest.client_address,
        nativeRefreshToken: refreshRequest.native_refresh_token,
        refreshRequestId: refreshRequest.refresh_request_id,
        clientType
      });
      if (!refreshed) {
        throw new UnauthorisedException('Invalid session');
      }
      res.status(201).send(refreshed.response);
      return;
    }
    const refreshRequest = getValidatedByJoiOrThrow(
      { ...body, client_type: 'web' },
      SessionRefreshWebRequestSchema
    );
    assertWebSessionRequestOriginAllowed(req);
    const requestOrigin = getNormalizedRequestOrigin(req);
    const refreshed = await refreshWebSessionForAddress({
      cookieHeader: req.headers.cookie,
      address: refreshRequest.client_address ?? null,
      requestOrigin,
      apiHost: req.headers.host
    });
    if (!refreshed) {
      throw new UnauthorisedException('Invalid session');
    }
    res.setHeader('Set-Cookie', refreshed.setCookie);
    res.status(201).send(refreshed.response);
  }
);

router.post(
  '/session-logout',
  async function (
    req: Request<
      any,
      any,
      LogoutWalletAuthSessionRequest | undefined,
      any,
      any
    >,
    res: Response<void>
  ) {
    const body = req.body ?? {};
    const clientType = getSessionClientType(body);
    if (isRefreshTokenSessionClientType(clientType)) {
      const logoutRequest = getValidatedByJoiOrThrow(
        body,
        SessionLogoutNativeRequestSchema
      );
      await logoutNativeSession({
        address: logoutRequest.client_address,
        nativeRefreshToken: logoutRequest.native_refresh_token,
        allSessions: logoutRequest.all_sessions ?? false,
        clientType
      });
      res.status(204).send();
      return;
    }
    const logoutRequest = getValidatedByJoiOrThrow(
      { ...body, client_type: 'web' },
      SessionLogoutWebRequestSchema
    );
    assertWebSessionRequestOriginAllowed(req);
    const setCookie = await logoutWebSession({
      cookieHeader: req.headers.cookie,
      address: logoutRequest.client_address ?? null,
      allSessions: logoutRequest.all_sessions ?? false,
      requestOrigin: getNormalizedRequestOrigin(req),
      apiHost: req.headers.host
    });
    res.setHeader('Set-Cookie', setCookie);
    res.status(204).send();
  }
);

function getSessionClientType(body: {
  readonly client_type?: unknown;
}): WalletAuthClientType {
  if (body.client_type == null) {
    return 'web';
  }
  if (
    body.client_type === 'web' ||
    body.client_type === 'native' ||
    body.client_type === 'desktop'
  ) {
    return body.client_type;
  }
  throw new BadRequestException('client_type must be web, native, or desktop');
}

function isRefreshTokenSessionClientType(
  clientType: WalletAuthClientType
): clientType is RefreshTokenSessionClientType {
  return clientType === 'native' || clientType === 'desktop';
}

function assertSessionLoginSignatureType(
  nonce: string,
  clientType: WalletAuthClientType
): ParsedStructuredWalletSignatureMessage {
  const expectedSessionType = getStructuredSessionTypeForClientType(clientType);
  if (!isStructuredWalletSignatureMessage(nonce)) {
    throw new BadRequestException(
      'Wallet auth sessions require a structured signature'
    );
  }
  const parsedMessage = parseStructuredWalletSignatureMessage(nonce);
  if (parsedMessage?.sessionType !== expectedSessionType) {
    throw new BadRequestException(
      `Wallet auth ${clientType} sessions require a ${expectedSessionType} structured signature`
    );
  }
  return parsedMessage;
}

function getStructuredSessionTypeForClientType(
  clientType: WalletAuthClientType
): StructuredWalletSignatureSessionType {
  if (clientType === 'web') {
    return 'first_party_web';
  }
  return clientType;
}

function assertDesktopSessionOriginAllowed(
  req: Request<any, any, any, any, any>,
  parsedMessage: ParsedStructuredWalletSignatureMessage
): void {
  const signedClientOrigin = parsedMessage.clientOrigin;
  if (
    !signedClientOrigin ||
    !isDesktopSessionOriginAllowed(signedClientOrigin)
  ) {
    throw new BadRequestException(
      'Wallet auth desktop sessions require a localhost Origin'
    );
  }

  const expectedDomain = normalizeDomain(signedClientOrigin);
  if (!expectedDomain || parsedMessage.domain !== expectedDomain) {
    throw new BadRequestException(
      'Wallet auth desktop session domain does not match the signed Origin'
    );
  }

  const requestOrigin = getNormalizedRequestOrigin(req);
  if (requestOrigin && requestOrigin !== signedClientOrigin) {
    throw new BadRequestException(
      'Wallet auth desktop session Origin does not match the signed challenge'
    );
  }
}

function assertSessionOriginMatchesRequest(
  req: Request<any, any, any, any, any>,
  signedClientOrigin: string
): void {
  const requestOrigin = getNormalizedRequestOrigin(req);
  assertWebAuthCredentialOriginAllowed(requestOrigin, req.headers.host);
  if (!requestOrigin || requestOrigin !== signedClientOrigin) {
    throw new BadRequestException(
      'Wallet auth web session Origin does not match the signed challenge'
    );
  }
}

function assertWebSessionRequestOriginAllowed(
  req: Request<any, any, any, any, any>
): void {
  assertWebAuthCredentialOriginAllowed(
    getNormalizedRequestOrigin(req),
    req.headers.host
  );
}

const ClientTypeSchema = Joi.string().valid('web', 'native', 'desktop');

const SessionLoginRequestSchema: Joi.ObjectSchema<ApiSessionLoginRequest> =
  Joi.object<ApiSessionLoginRequest>({
    client_type: ClientTypeSchema.required(),
    server_signature: Joi.string().required(),
    client_signature: Joi.string().required(),
    role: Joi.string().optional().allow(null).default(null),
    client_address: Joi.string().required(),
    wallet_kind_hint: Joi.string()
      .valid('eoa', 'contract', 'unknown')
      .optional()
      .allow(null),
    signature_version: Joi.number().integer().valid(1, 2).optional().default(2),
    device_label: Joi.string().max(64).allow('').optional()
  }).unknown(false);

const SessionRefreshWebRequestSchema: Joi.ObjectSchema<ApiSessionRefreshWebRequest> =
  Joi.object<ApiSessionRefreshWebRequest>({
    client_type: Joi.string().valid('web').required(),
    client_address: Joi.string().optional().allow(null)
  }).unknown(false);

const SessionRefreshNativeRequestSchema: Joi.ObjectSchema<ApiSessionRefreshNativeRequest> =
  Joi.object<ApiSessionRefreshNativeRequest>({
    client_type: Joi.string().valid('native', 'desktop').required(),
    client_address: Joi.string().required(),
    native_refresh_token: Joi.string().hex().length(128).required(),
    refresh_request_id: Joi.string().guid({ version: 'uuidv4' }).optional()
  }).unknown(false);

const SessionLogoutWebRequestSchema: Joi.ObjectSchema<ApiSessionLogoutWebRequest> =
  Joi.object<ApiSessionLogoutWebRequest>({
    client_type: Joi.string().valid('web').required(),
    client_address: Joi.string().optional().allow(null),
    all_sessions: Joi.boolean().optional().default(false)
  }).unknown(false);

const SessionLogoutNativeRequestSchema: Joi.ObjectSchema<ApiSessionLogoutNativeRequest> =
  Joi.object<ApiSessionLogoutNativeRequest>({
    client_type: Joi.string().valid('native', 'desktop').required(),
    client_address: Joi.string().required(),
    native_refresh_token: Joi.string().hex().length(128).required(),
    all_sessions: Joi.boolean().optional().default(false)
  }).unknown(false);

export default router;
