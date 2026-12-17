import type { Request, Response } from 'express';
import {
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { returnCSVResult } from '@/api/api-helpers';
import { fetchDistributionPhaseAirdrops } from '@/api/distributions/api.distributions.db';
import type {
  GetDistributionArtistAirdropsRequest,
  GetDistributionArtistAirdropsResponse,
  GetDistributionTeamAirdropsRequest,
  GetDistributionTeamAirdropsResponse
} from '@/api/generated/routes/operations';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { ForbiddenException } from '@/exceptions';
import { numbers } from '@/numbers';

/**
 * The Subscription Admin check and card id parse of the airdrop routes: 403
 * for anyone else, then 400 `{ success: false, error }` for an id that is
 * not a number (sent here, so the caller gets null and stops).
 */
export function validateSubscriptionAdminAndParams(
  req: Request<any, any, any, any>,
  res: Response
): { contract: string; cardId: number } | null {
  const authenticated = authenticateSubscriptionsAdmin(req);
  if (!authenticated) {
    throw new ForbiddenException(
      'Only Subscription Admins can perform this action'
    );
  }

  const contract = req.params.contract;
  const cardId = numbers.parseIntOrNull(req.params.id);

  if (cardId === null) {
    res.status(400).send({
      success: false,
      error: 'Invalid id parameter'
    });
    return null;
  }

  return { contract, cardId };
}

async function downloadAutomaticAirdropsForPhase(
  req: Request<any, any, any, any>,
  res: Response,
  phase:
    | typeof DISTRIBUTION_PHASE_AIRDROP_ARTIST
    | typeof DISTRIBUTION_PHASE_AIRDROP_TEAM,
  filenamePrefix: string
): Promise<void> {
  const params = validateSubscriptionAdminAndParams(req, res);
  if (!params) {
    return;
  }
  const { contract, cardId } = params;

  const airdrops = await fetchDistributionPhaseAirdrops(
    contract,
    cardId,
    phase
  );
  const sortedAirdrops = [...airdrops].sort(
    (a, b) => b.amount - a.amount || a.wallet.localeCompare(b.wallet)
  );

  res.vary('Accept');

  const acceptHeader = req.get('accept')?.toLowerCase() ?? '';
  if (acceptHeader.includes('text/csv')) {
    await returnCSVResult(
      `${filenamePrefix}_${cardId}`,
      sortedAirdrops.map((airdrop) => ({
        address: airdrop.wallet,
        count: airdrop.amount
      })),
      res
    );
    return;
  }

  res.json(sortedAirdrops);
}

export async function handleGetDistributionArtistAirdrops(
  req: GetDistributionArtistAirdropsRequest,
  res: Response<GetDistributionArtistAirdropsResponse>
): Promise<void> {
  await downloadAutomaticAirdropsForPhase(
    req as unknown as Request<any, any, any, any>,
    res,
    DISTRIBUTION_PHASE_AIRDROP_ARTIST,
    'artist_airdrops'
  );
}

export async function handleGetDistributionTeamAirdrops(
  req: GetDistributionTeamAirdropsRequest,
  res: Response<GetDistributionTeamAirdropsResponse>
): Promise<void> {
  await downloadAutomaticAirdropsForPhase(
    req as unknown as Request<any, any, any, any>,
    res,
    DISTRIBUTION_PHASE_AIRDROP_TEAM,
    'team_airdrops'
  );
}
