import { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import * as Joi from 'joi';
import { ethers } from 'ethers';
import { WALLET_REGEX } from '@/constants';
import { getJwtSecret } from '@/api/auth/auth';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  BadRequestException,
  CustomApiCompliantException,
  UnauthorisedException
} from '@/exceptions';
import { ApiLoginRequest } from '@/api/generated/models/ApiLoginRequest';
import { ApiRedeemRefreshTokenRequest } from '@/api/generated/models/ApiRedeemRefreshTokenRequest';
import {
  GetAuthTokenRequest,
  GetAuthTokenResponse,
  GetNonceRequest,
  GetNonceResponse,
  RedeemRefreshTokenRequest,
  RedeemRefreshTokenResponse
} from '@/api/generated/routes/operations';
import { assertLegacyRefreshEnabled } from '@/api/auth/auth-legacy-refresh';
import { Timer } from '@/time';
import { authDb } from '@/api/auth/auth.db';
import {
  assertSessionRoleStillGranted,
  issueAccessToken
} from '@/api/auth/auth-session-v2';
import {
  consumeLegacyTextChallengeNonce,
  ETHEREUM_MAINNET_CHAIN_ID,
  isStructuredSignaturesRequired,
  isStructuredWalletSignatureMessage,
  parseStructuredWalletSignatureMessage,
  verifyStructuredWalletSignature,
  verifyWalletMessageSignature
} from '@/api/wallet-signatures/structured-wallet-signatures';
import {
  getStringFormChallengeStatus,
  isLegacyTextLoginDisabled,
  type LegacyLoginChallenge,
  legacyLoginFormatOf,
  signLegacyTextChallenge,
  verifyLegacyLoginChallengeToken
} from '@/api/auth/legacy-text-challenge';
import {
  setLegacyLoginFormat,
  setLegacyLoginFormClosed
} from '@/api/auth/legacy-auth-metrics';
import { legacyLoginAccessTokenSession } from '@/api/auth/access-token-session';
import {
  getAuthWalletChainId,
  resolveAuthenticatedRole
} from '@/api/auth/auth-request-helpers';

/*
 * The legacy sign-in: GET /auth/nonce, POST /auth/login and
 * POST /auth/redeem-refresh-token, served by the generated router. Their
 * bodies moved here unchanged from auth.routes.ts; each returns what the
 * route sent, and the generated route sends it with the documented status.
 * The legacy-use metric middleware runs before them as it did.
 */

interface NonceQueryRequest {
  signer_address: string;
  short_nonce: boolean;
}

export function handleGetNonce(req: GetNonceRequest): GetNonceResponse {
  if (isLegacyTextLoginDisabled()) {
    throw new CustomApiCompliantException(
      410,
      'Plain-text sign-in is disabled; use /auth/session-nonce'
    );
  }
  const nonceRequest = getValidatedByJoiOrThrow(
    req.query,
    NonceQueryRequestSchema
  );
  const shortNonce = nonceRequest.short_nonce;
  const signerAddress = nonceRequest.signer_address.toLowerCase();
  if (!signerAddress || !ethers.isAddress(signerAddress)) {
    throw new UnauthorisedException(`Invalid signer address ${signerAddress}`);
  }
  const nonce = shortNonce
    ? randomUUID()
    : `
Are you ready to Seize The Memes of Production?

Please sign to confirm ownership of this address to allow use of the social features of 6529.io.

The signature does not generate a blockchain transaction, cost gas, or give any token approvals. 

Your use of the site is subject to the TOS (https://www.6529.io/tos) and Privacy (https://6529.io/privacy) policies.

Wallet Address That You Are Verifying
${signerAddress}

Nonce (Unique Identifier)
${randomUUID()}`;
  const serverSignature = signLegacyTextChallenge(nonce, getJwtSecret());
  return {
    nonce,
    server_signature: serverSignature
  };
}

export async function handleGetAuthToken(
  req: GetAuthTokenRequest
): Promise<GetAuthTokenResponse> {
  const timer = Timer.getFromRequest(req);
  const res = responseOf(req);
  const loginRequest = getValidatedByJoiOrThrow(req.body, LoginRequestSchema);
  const { server_signature, client_signature, role, client_address } =
    loginRequest;
  try {
    const challenge = verifyServerSignature(server_signature, res);
    const signingAddress = await verifyClientSignature(
      challenge,
      client_signature,
      client_address ?? null,
      res
    );
    const chosenRole = await resolveAuthenticatedRole(
      signingAddress,
      role ?? null,
      timer
    );
    const accessToken = issueAccessToken(
      signingAddress,
      chosenRole,
      legacyLoginAccessTokenSession(challenge.message)
    ).token;
    const refreshToken = await authDb.retrieveOrGenerateRefreshToken(
      signingAddress,
      chosenRole
    );
    return {
      token: accessToken,
      refresh_token: refreshToken
    };
  } catch (err: any) {
    throw new UnauthorisedException(`Authentication failed: ${err.message}`);
  }
}

export async function handleRedeemRefreshToken(
  req: RedeemRefreshTokenRequest
): Promise<RedeemRefreshTokenResponse> {
  assertLegacyRefreshEnabled();
  const body = getValidatedByJoiOrThrow(
    req.body,
    RedeemRefreshTokenRequestSchema
  );
  const tokenAddress = body.address?.toLowerCase();
  const refreshToken = body.token;
  const role = body.role ?? null;
  const redeemedAddress = await authDb.redeemRefreshToken(
    tokenAddress,
    refreshToken
  );
  if (!redeemedAddress) {
    throw new BadRequestException('Invalid refresh token');
  }
  const refreshRole = await resolveLegacyRefreshRole({
    redeemedAddress: redeemedAddress.address,
    storedRole: redeemedAddress.role,
    requestedRole: role,
    refreshToken,
    timer: Timer.getFromRequest(req)
  });
  const accessToken = issueAccessToken(
    redeemedAddress.address,
    refreshRole
  ).token;
  return {
    address: redeemedAddress.address,
    token: accessToken
  };
}

/** The Express response: the legacy-use metric reads the login format from it. */
function responseOf(req: Request<any, any, any, any, any>): Response<any> {
  if (!req.res) {
    throw new Error('Express request without its response');
  }
  return req.res;
}

async function resolveLegacyRefreshRole({
  redeemedAddress,
  storedRole,
  requestedRole,
  refreshToken,
  timer
}: {
  readonly redeemedAddress: string;
  readonly storedRole: string | null;
  readonly requestedRole: string | null;
  readonly refreshToken: string;
  readonly timer: Timer;
}): Promise<string | null> {
  if (storedRole) {
    await assertSessionRoleStillGranted(redeemedAddress, storedRole);
    if (requestedRole) {
      if (requestedRole === storedRole) {
        return storedRole;
      }
      const resolvedRequestedRole = await resolveAuthenticatedRole(
        redeemedAddress,
        requestedRole,
        timer
      );
      if (resolvedRequestedRole !== storedRole) {
        throw new BadRequestException(
          'Refresh token role does not match requested role'
        );
      }
    }
    return storedRole;
  }

  if (!requestedRole) {
    return null;
  }

  const resolvedRole = await resolveAuthenticatedRole(
    redeemedAddress,
    requestedRole,
    timer
  );
  if (!resolvedRole) {
    return null;
  }
  const bound = await authDb.bindUnboundRefreshTokenRole(
    redeemedAddress,
    refreshToken,
    resolvedRole
  );
  if (!bound) {
    throw new BadRequestException('Refresh token role could not be bound');
  }
  return resolvedRole;
}

function verifyServerSignature(
  serverSignature: string,
  res: Response<any>
): LegacyLoginChallenge {
  const challenge = verifyLegacyLoginChallengeToken(
    serverSignature,
    getJwtSecret()
  );
  setLegacyLoginFormat(res, legacyLoginFormatOf(challenge));
  return challenge;
}

/**
 * Refuses a plain-text challenge that can no longer sign in. Runs before the
 * wallet signature is verified, so a refused challenge never costs a
 * signature check (an on-chain lookup for contract wallets).
 */
async function assertTextLoginChallengeAccepted(
  challenge: LegacyLoginChallenge,
  res: Response<any>
): Promise<void> {
  if (isLegacyTextLoginDisabled()) {
    throw new Error(
      'Plain-text sign-in is disabled; use /auth/session-nonce and /auth/session-login'
    );
  }
  if (challenge.form !== 'string') {
    return;
  }
  const status = await getStringFormChallengeStatus();
  if (status === 'accepted') {
    return;
  }
  if (status === 'closed') {
    setLegacyLoginFormClosed(res);
  }
  throw new Error('Sign-in challenge expired');
}

async function verifyClientSignature(
  challenge: LegacyLoginChallenge,
  clientSignature: string,
  clientAddress: string | null,
  res: Response<any>
): Promise<string> {
  const nonce = challenge.message;
  clientAddress = clientAddress?.toLowerCase() ?? null;
  if (isStructuredWalletSignatureMessage(nonce)) {
    if (!clientAddress) {
      throw new BadRequestException(
        `client_address is mandatory in structured signatures`
      );
    }
    const parsedMessage = parseStructuredWalletSignatureMessage(nonce);
    if (!parsedMessage) {
      throw new Error('Invalid structured signature message');
    }
    const signingAddress = await verifyStructuredWalletSignature({
      message: nonce,
      signature: clientSignature,
      expectedAddress: clientAddress,
      expectedChainId: getAuthWalletChainId(),
      expectedAction: 'login',
      expectedKind: 'authentication',
      requireAllowedDomain: parsedMessage.sessionType === 'first_party_web'
    });
    if (!signingAddress) {
      throw new Error('Invalid client signature');
    }
    return signingAddress;
  }

  await assertTextLoginChallengeAccepted(challenge, res);
  if (isStructuredSignaturesRequired()) {
    throw new Error('Structured wallet signature required');
  }

  const signingAddress = await verifyWalletMessageSignature({
    message: nonce,
    signature: clientSignature,
    expectedAddress: clientAddress,
    chainId: ETHEREUM_MAINNET_CHAIN_ID
  });
  if (!signingAddress) {
    throw new Error('Invalid client signature');
  }
  // Each plain-text challenge signs in once, like structured messages above.
  if (!(await consumeLegacyTextChallengeNonce(nonce, challenge.expiresAtMs))) {
    throw new Error('Invalid or consumed wallet auth challenge');
  }
  return signingAddress;
}

const REFRESH_TOKEN_REQUIRED_MESSAGE = 'Refresh token is required';

export const RedeemRefreshTokenRequestSchema: Joi.ObjectSchema<ApiRedeemRefreshTokenRequest> =
  Joi.object<ApiRedeemRefreshTokenRequest>({
    token: Joi.string().hex().max(256).required().messages({
      'any.required': REFRESH_TOKEN_REQUIRED_MESSAGE,
      'string.empty': REFRESH_TOKEN_REQUIRED_MESSAGE
    }),
    address: Joi.string().pattern(WALLET_REGEX).allow('', null).optional(),
    role: Joi.string().max(100).allow('', null).optional()
  })
    .unknown(true)
    .required();

const LoginRequestSchema: Joi.ObjectSchema<ApiLoginRequest> =
  Joi.object<ApiLoginRequest>({
    server_signature: Joi.string().required(),
    client_signature: Joi.string().required(),
    role: Joi.string().optional(),
    client_address: Joi.string().optional().allow(null).default(null),
    is_safe_wallet: Joi.boolean().optional().default(false)
  });

const NonceQueryRequestSchema: Joi.ObjectSchema<NonceQueryRequest> =
  Joi.object<NonceQueryRequest>({
    signer_address: Joi.string().required(),
    short_nonce: Joi.boolean()
      .truthy('true')
      .falsy('false')
      .optional()
      .default(false)
  }).unknown(false);
