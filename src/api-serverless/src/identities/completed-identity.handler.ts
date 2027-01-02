import type {
  GetCompletedIdentityRequest,
  GetCompletedIdentityResponse
} from '@/api/generated/routes/operations';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { PROFILE_HANDLE_REGEX, TESTNET_HANDLE_PATTERN } from '@/constants';
import { DbPoolName } from '@/db-query.options';
import {
  NotFoundException,
  TemporarilyUnavailableException
} from '@/exceptions';
import { identitiesDb } from '@/identities/identities.db';
import { isRatingInteger } from '@/identity-chain-mirror/completed-ratings';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';

const hash = /^0x(?!0{64}$)[0-9a-f]{64}$/;

function lookupKind(key: string) {
  if (hash.test(key)) return 'principal';
  if (/^0x(?!0{40}$)[0-9a-f]{40}$/.test(key)) return 'wallet';
  if (PROFILE_HANDLE_REGEX.test(key) || TESTNET_HANDLE_PATTERN.test(key))
    return 'handle';
  return null;
}

function validHeight(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

// No profile resolver or identity cache: those also supply authorization.
// Discard the projection as soon as a site binding takes precedence.
async function completedIdentity(rawKey: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(rawKey)) return null;
  const key = rawKey.toLowerCase();
  const kind = lookupKind(key);
  if (!kind || !isIdentityOnChain()) return null;
  const state = await identityChainMirrorDb.mirrorChainState();
  const network = expectedChainNetwork() ?? state?.chainId;
  if (
    !network ||
    !hash.test(network) ||
    (state?.chainId && state.chainId !== network)
  ) {
    throw new Error('Missing or inconsistent Network');
  }
  const answer = await identityReadsGatewayClient.getCompletedIdentityRead(
    kind,
    key,
    network
  );
  if (!answer) return null;
  const { data, read } = answer;
  if (
    data.status !== 'active' ||
    !['person', 'shared'].includes(data.kind) ||
    data.mergedInto !== null ||
    data.legacyId !== null
  )
    return null;
  const principal = data.principalId.toLowerCase();
  const level = data.level === null ? null : data.level.level;
  if (
    !hash.test(principal) ||
    !hash.test(read.root.toLowerCase()) ||
    !validHeight(data.createdHeight) ||
    data.createdHeight > read.height ||
    !validHeight(read.finalizedHeight) ||
    !validHeight(read.height) ||
    !isRatingInteger(data.rep?.total) ||
    !isRatingInteger(data.nic?.total) ||
    (level !== null && !validHeight(level))
  )
    throw new Error('Incomplete Network identity');

  const [mapped, alias] = await Promise.all([
    identityChainMirrorDb.profileIdOfPrincipal(principal, undefined, {
      forcePool: DbPoolName.WRITE
    }),
    kind === 'principal'
      ? null
      : identitiesDb.getProfileIdByIdentityKeyFast({ identityKey: key }, {})
  ]);
  if (mapped || alias) return null;
  return {
    chain_id: principal,
    network,
    height: read.height,
    root: read.root.toLowerCase(),
    finalized_height: read.finalizedHeight,
    created_height: data.createdHeight,
    rep: Number(data.rep.total),
    cic: Number(data.nic.total),
    level
  };
}

export async function handleGetCompletedIdentity(
  req: GetCompletedIdentityRequest
): Promise<GetCompletedIdentityResponse> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  let result;
  try {
    result = await completedIdentity(req.params.identity_key);
  } catch {
    throw new TemporarilyUnavailableException('Network identity unavailable', {
      code: 'COMPLETED_IDENTITY_UNAVAILABLE',
      retryAfterSeconds: 5
    });
  }
  if (!result) throw new NotFoundException('Identity unavailable');
  req.res?.setHeader('X-6529-Display', 'completed');
  return result;
}
