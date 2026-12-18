import { ethers } from 'ethers';
import type { Request, Response } from 'express';
import {
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { returnCSVResult } from '@/api/api-helpers';
import { fetchDistributionPhaseAirdrops } from '@/api/distributions/api.distributions.db';
import {
  insertAutomaticAirdropsForPhase,
  replaceMemesTeamAirdrops
} from '@/api/distributions/api.distributions.service';
import { invalidateDistributionOverviewCache } from '@/api/distributions/distribution-overview-cache';
import type {
  GetDistributionArtistAirdropsRequest,
  GetDistributionArtistAirdropsResponse,
  GetDistributionTeamAirdropsRequest,
  GetDistributionTeamAirdropsResponse,
  UploadDistributionArtistAirdropsRequest,
  UploadDistributionArtistAirdropsResponse,
  UploadDistributionTeamAirdropsRequest,
  UploadDistributionTeamAirdropsResponse
} from '@/api/generated/routes/operations';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { ForbiddenException } from '@/exceptions';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { isMemesContract } from '@/minting-claims/external-url';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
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

interface AirdropEntry {
  address: string;
  count: number;
}

class CsvParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvParseError';
  }
}

function parseAirdropCsv(csvData: string): AirdropEntry[] {
  const airdrops: AirdropEntry[] = [];
  const lines = csvData.trim().split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parts = line.split(',');
    const lineNum = i + 1;

    if (parts.length !== 2) {
      throw new CsvParseError(
        `Invalid CSV format at line ${lineNum}: expected 2 columns, got ${parts.length}`
      );
    }

    const address = parts[0]?.trim();
    const countStr = parts[1]?.trim();
    const count = numbers.parseIntOrNull(countStr);

    if (!address) {
      throw new CsvParseError(
        `Invalid CSV format at line ${lineNum}: address is empty`
      );
    }

    if (!ethers.isAddress(address)) {
      throw new CsvParseError(
        `Invalid CSV format at line ${lineNum}: "${address}" is not a valid Ethereum address`
      );
    }

    if (count === null) {
      throw new CsvParseError(
        `Invalid CSV format at line ${lineNum}: count "${countStr}" is not a valid number`
      );
    }

    if (count <= 0) {
      throw new CsvParseError(
        `Invalid CSV format at line ${lineNum}: count must be greater than 0, got ${count}`
      );
    }

    airdrops.push({ address, count });
  }

  if (airdrops.length === 0) {
    throw new CsvParseError('No valid airdrop entries found in CSV');
  }

  return airdrops;
}

async function uploadAutomaticAirdropsForPhase(
  req: Request<any, any, any, any>,
  res: Response,
  phase:
    | typeof DISTRIBUTION_PHASE_AIRDROP_ARTIST
    | typeof DISTRIBUTION_PHASE_AIRDROP_TEAM,
  uploadLabel: string
): Promise<void> {
  const params = validateSubscriptionAdminAndParams(req, res);
  if (!params) {
    return;
  }
  const { contract, cardId } = params;

  const { csv: csvData } = req.body;
  if (!csvData || typeof csvData !== 'string') {
    res.status(400).send({
      success: false,
      error: 'CSV data is required in request body'
    });
    return;
  }

  let airdrops: AirdropEntry[];
  try {
    airdrops = parseAirdropCsv(csvData);
  } catch (e) {
    if (e instanceof CsvParseError) {
      res.status(400).send({
        success: false,
        error: e.message
      });
      return;
    }
    throw e;
  }

  const spec = adminWriteSpec({
    req,
    kind: 'dist.airdrops',
    route:
      phase === DISTRIBUTION_PHASE_AIRDROP_ARTIST
        ? MINT_ADMIN_ROUTES.distArtistAirdrops
        : MINT_ADMIN_ROUTES.distTeamAirdrops,
    card: mintCard(contract, cardId),
    authority: MINT_AUTHORITY.distributionAdmins,
    body: req.body
  });
  try {
    if (
      phase === DISTRIBUTION_PHASE_AIRDROP_TEAM &&
      isMemesContract(contract)
    ) {
      await loggedPreparationWrite({
        spec,
        contract,
        claim: cardId,
        allowPending: true,
        write: (ctx) =>
          replaceMemesTeamAirdrops(contract, cardId, airdrops, ctx)
      });
    } else {
      await mintLogRecorder.write(spec, () =>
        insertAutomaticAirdropsForPhase(contract, cardId, phase, airdrops)
      );
    }
  } catch (error) {
    if (!(error instanceof LaunchSafetyError)) throw error;
    res.status(409).json({ success: false, error: error.message });
    return;
  }

  await invalidateDistributionOverviewCache(contract, cardId);

  res.json({
    success: true,
    message: `Successfully uploaded ${uploadLabel}`
  });
}

/** `POST /distributions/:contract/:id/artist-airdrops`, as the hand-wired route had it. */
export async function handleUploadDistributionArtistAirdrops(
  req: UploadDistributionArtistAirdropsRequest,
  res: Response<UploadDistributionArtistAirdropsResponse>
): Promise<void> {
  await uploadAutomaticAirdropsForPhase(
    req as unknown as Request<any, any, any, any>,
    res,
    DISTRIBUTION_PHASE_AIRDROP_ARTIST,
    'artist airdrops'
  );
}

/** `POST /distributions/:contract/:id/team-airdrops`, as the hand-wired route had it. */
export async function handleUploadDistributionTeamAirdrops(
  req: UploadDistributionTeamAirdropsRequest,
  res: Response<UploadDistributionTeamAirdropsResponse>
): Promise<void> {
  await uploadAutomaticAirdropsForPhase(
    req as unknown as Request<any, any, any, any>,
    res,
    DISTRIBUTION_PHASE_AIRDROP_TEAM,
    'team airdrops'
  );
}
