import { Request } from 'express';
import { randomUUID } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import * as Joi from 'joi';
import { ethers } from 'ethers';
import { getJwtSecret } from '@/api/auth/auth';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException, UnauthorisedException } from '@/exceptions';
import {
  GetWalletAuthSessionNonceRequest,
  GetWalletAuthSessionNonceResponse
} from '@/api/generated/routes/operations';
import { Timer } from '@/time';
import {
  buildStructuredWalletSignatureMessage,
  getDefaultStructuredWalletSignatureAudience,
  getStructuredWalletSignatureAudienceForHost,
  isStructuredSignatureDomainAllowed,
  type StructuredWalletSignatureSessionType
} from '@/api/wallet-signatures/structured-wallet-signatures';
import {
  createSiweWebAuthChallenge,
  resolveSiweWalletAuthApiAudience,
  signSiweWebAuthChallenge,
  type SiweDeviceGrantRequest
} from '@/api/wallet-signatures/siwe-wallet-auth';
import type { WalletAuthClientType } from '@/entities/IWalletAuthSession';
import {
  DEVICE_GRANT_KEY_TYPE,
  parseDeviceScopesParam
} from '@/api/device-signing/device-grant-message';
import { MlsDeviceGrantRequest } from '@/api/device-signing/combined-device-grant';
import {
  decodeE2eeSuiteSet,
  E2EE_V1_GRANT_SUITE,
  e2eeAcceptedSuites,
  isE2eeV1GrantAccepted
} from '@/e2ee/e2ee-suite-policy';
import { isE2eeEnabled } from '@/e2ee/e2ee-flag';
import { identitiesDb } from '@/identities/identities.db';
import {
  assertWebAuthCredentialOriginAllowed,
  getAuthWalletChainId,
  getNormalizedRequestOrigin,
  isDesktopSessionOriginAllowed,
  normalizeDomain
} from '@/api/auth/auth-request-helpers';

/*
 * GET /auth/session-nonce, served by the generated router. The body moved
 * here unchanged from auth.routes.ts; it returns what the route sent.
 */

interface SessionNonceQueryRequest {
  signer_address: string;
  client_type: WalletAuthClientType;
  chain_id: number;
  device_key?: string;
  device_key_type?: typeof DEVICE_GRANT_KEY_TYPE;
  device_scopes?: string;
  // Combined grant: also grant this MLS device key for encrypted messages,
  // for a suite set (v2, "78" or "78.79") or one suite (v1, 0x004F only).
  mls_device_key?: string;
  mls_ciphersuite?: number;
  mls_ciphersuites?: string;
}

interface ResolvedSessionNonceContext {
  readonly domain: string;
  readonly clientOrigin: string | null;
  readonly sessionType: StructuredWalletSignatureSessionType;
}

export async function handleGetWalletAuthSessionNonce(
  req: GetWalletAuthSessionNonceRequest
): Promise<GetWalletAuthSessionNonceResponse> {
  const nonceRequest = getValidatedByJoiOrThrow(
    req.query,
    SessionNonceQueryRequestSchema
  );
  const signerAddress = nonceRequest.signer_address.toLowerCase();
  if (!signerAddress || !ethers.isAddress(signerAddress)) {
    throw new UnauthorisedException(`Invalid signer address ${signerAddress}`);
  }
  const deviceGrant = await resolveRequestedDeviceGrant(
    nonceRequest,
    signerAddress,
    Timer.getFromRequest(req)
  );
  const nonceContext = resolveSessionNonceContext(req, nonceRequest);
  const authWalletChainId = getAuthWalletChainId();
  if (nonceRequest.client_type === 'web') {
    const apiAudience = resolveSiweWalletAuthApiAudience(req.headers.host);
    if (!apiAudience || !nonceContext.clientOrigin) {
      throw new BadRequestException(
        'Wallet auth web sessions require an allowed API Host'
      );
    }
    const challenge = createSiweWebAuthChallenge({
      address: signerAddress,
      clientOrigin: nonceContext.clientOrigin,
      chainId: authWalletChainId,
      deviceGrant
    });
    const serverSignature = signSiweWebAuthChallenge({
      challenge,
      apiAudience,
      jwtSecret: getJwtSecret()
    });
    return {
      signable_message: challenge.message,
      server_signature: serverSignature
    };
  }

  const audience =
    getStructuredWalletSignatureAudienceForHost(req.headers.host) ??
    getDefaultStructuredWalletSignatureAudience();
  const signableMessage = buildStructuredWalletSignatureMessage({
    kind: 'authentication',
    audience,
    domain: nonceContext.domain,
    clientOrigin: nonceContext.clientOrigin,
    sessionType: nonceContext.sessionType,
    wallet: signerAddress,
    chainId: authWalletChainId,
    nonce: randomUUID(),
    action: 'login',
    // Native text is signed outside a browser sign-in; say so to the signer.
    purpose:
      nonceContext.sessionType === 'native'
        ? 'Sign this message to authenticate with 6529. 6529.io never asks for this message in a web browser, only the 6529 Mobile app and API clients do.'
        : 'Sign this message to authenticate with 6529.'
  });
  const serverSignature = jwt.sign(signableMessage, getJwtSecret());
  return {
    signable_message: signableMessage,
    server_signature: serverSignature
  };
}

async function resolveRequestedDeviceGrant(
  nonceRequest: SessionNonceQueryRequest,
  signerAddress: string,
  timer: Timer
): Promise<SiweDeviceGrantRequest | null> {
  const hasDeviceParams =
    nonceRequest.device_key !== undefined ||
    nonceRequest.device_key_type !== undefined ||
    nonceRequest.device_scopes !== undefined;
  if (!hasDeviceParams) {
    return null;
  }
  if (nonceRequest.client_type !== 'web') {
    throw new BadRequestException(
      'Device grants are only available for web sessions'
    );
  }
  const scopes = parseDeviceScopesParam(nonceRequest.device_scopes);
  if (!nonceRequest.device_key || !scopes) {
    throw new BadRequestException('Invalid device grant request');
  }
  return {
    deviceKey: nonceRequest.device_key,
    scopes,
    mlsDevice: await resolveRequestedMlsDevice(
      nonceRequest,
      signerAddress,
      timer
    )
  };
}

/**
 * The MLS half of a combined grant request. A server with encrypted
 * messages off, or that does not accept the requested ciphersuite, issues
 * the signing grant alone; the client then enrolls encrypted messages with
 * its own grant prompt.
 * So does a wallet without a profile: an MLS device can only join a
 * profile, so the key would be thrown away and granted again after the
 * profile is created.
 */
async function resolveRequestedMlsDevice(
  nonceRequest: SessionNonceQueryRequest,
  signerAddress: string,
  timer: Timer
): Promise<MlsDeviceGrantRequest | null> {
  const deviceKey = nonceRequest.mls_device_key;
  if (deviceKey === undefined) {
    return null;
  }
  if (deviceKey === nonceRequest.device_key) {
    throw new BadRequestException(
      'The MLS device key must differ from the signing device key'
    );
  }
  const suites = requestedMlsSuites(nonceRequest);
  if (!isE2eeEnabled() || suites === null) {
    return null;
  }
  const signerProfileId = await identitiesDb.getProfileIdByWallet(
    signerAddress,
    timer
  );
  if (!signerProfileId) {
    return null;
  }
  return { deviceKey, ...suites };
}

/**
 * The suites a combined grant may name for this request, or null to issue
 * the signing grant alone: a v2 set (`mls_ciphersuites`) that is canonical
 * and names an accepted suite, or the v1 suite 0x004F while v1 grants are
 * honoured (D172).
 */
function requestedMlsSuites(
  nonceRequest: SessionNonceQueryRequest
):
  | { readonly ciphersuites: readonly number[] }
  | { readonly ciphersuite: number }
  | null {
  if (nonceRequest.mls_ciphersuites !== undefined) {
    const suites = decodeE2eeSuiteSet(nonceRequest.mls_ciphersuites);
    // Accepted now: after the window, 0x004F no longer counts (D172).
    const accepted = e2eeAcceptedSuites(Date.now());
    return suites?.some((suite) => accepted.includes(suite))
      ? { ciphersuites: suites }
      : null;
  }
  const ciphersuite = nonceRequest.mls_ciphersuite;
  return ciphersuite === E2EE_V1_GRANT_SUITE &&
    isE2eeV1GrantAccepted(Date.now())
    ? { ciphersuite }
    : null;
}

function resolveSessionNonceContext(
  req: Request<any, any, any, any, any>,
  nonceRequest: SessionNonceQueryRequest
): ResolvedSessionNonceContext {
  if (nonceRequest.client_type === 'native') {
    return {
      domain: nonceRequest.client_type,
      clientOrigin: null,
      sessionType: nonceRequest.client_type
    };
  }
  if (nonceRequest.client_type === 'desktop') {
    const requestOrigin = getNormalizedRequestOrigin(req);
    if (!isDesktopSessionOriginAllowed(requestOrigin)) {
      throw new BadRequestException(
        'Wallet auth desktop sessions require a localhost Origin'
      );
    }
    const domain = normalizeDomain(requestOrigin);
    if (!domain) {
      throw new BadRequestException(
        'Wallet auth desktop sessions require a valid localhost Origin'
      );
    }
    return {
      domain,
      clientOrigin: requestOrigin,
      sessionType: 'desktop'
    };
  }

  const requestOrigin = getNormalizedRequestOrigin(req);
  if (!requestOrigin) {
    throw new BadRequestException(
      'Wallet auth web sessions require an Origin header'
    );
  }
  const domain = normalizeDomain(requestOrigin);
  if (!domain) {
    throw new BadRequestException(
      'Wallet auth web sessions require a valid Origin header'
    );
  }
  if (
    !isStructuredSignatureDomainAllowed(domain, { apiHost: req.headers.host })
  ) {
    throw new BadRequestException(
      'Wallet auth web sessions require a first-party Origin'
    );
  }
  assertWebAuthCredentialOriginAllowed(requestOrigin, req.headers.host);
  return {
    domain,
    clientOrigin: requestOrigin,
    sessionType: 'first_party_web'
  };
}

const SessionNonceQueryRequestSchema: Joi.ObjectSchema<SessionNonceQueryRequest> =
  Joi.object<SessionNonceQueryRequest>({
    signer_address: Joi.string().required(),
    client_type: Joi.string()
      .valid('web', 'native', 'desktop')
      .optional()
      .default('web'),
    chain_id: Joi.number().integer().min(1).optional().default(1),
    device_key: Joi.string()
      .pattern(/^0x[0-9a-f]{64}$/)
      .optional(),
    device_key_type: Joi.string().valid(DEVICE_GRANT_KEY_TYPE).optional(),
    device_scopes: Joi.string().max(64).optional(),
    mls_device_key: Joi.string()
      .pattern(/^0x[0-9a-f]{64}$/)
      .optional(),
    mls_ciphersuite: Joi.number().integer().min(1).max(0xffff).optional(),
    mls_ciphersuites: Joi.string()
      .pattern(/^\d{1,5}(\.\d{1,5}){0,3}$/)
      .optional()
  })
    .with('device_key', 'device_key_type')
    .with('device_key_type', 'device_key')
    .with('device_scopes', 'device_key')
    .with('mls_device_key', 'device_key')
    .with('mls_ciphersuite', 'mls_device_key')
    .with('mls_ciphersuites', 'mls_device_key')
    .oxor('mls_ciphersuite', 'mls_ciphersuites')
    .custom((value: SessionNonceQueryRequest, helpers) =>
      value.mls_device_key === undefined ||
      value.mls_ciphersuite !== undefined ||
      value.mls_ciphersuites !== undefined
        ? value
        : helpers.error('any.invalid')
    )
    .messages({
      'any.invalid': 'mls_device_key needs mls_ciphersuites or mls_ciphersuite'
    })
    .unknown(false);
