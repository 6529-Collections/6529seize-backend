import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { withCollaborationCredit } from '@/meme-collaborations/meme-collaboration-credit';
import { upsertAutomaticAirdropsForPhase } from '@/api/distributions/api.distributions.service';
import {
  competitionEventRepository,
  CompetitionEventRepository,
  NativeClaimContext
} from '@/competitions/competition-event.repository';
import {
  DISTRIBUTION_PHASE_AIRDROP_TEAM,
  DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
  DISTRIBUTION_PHASE_AIRDROP_ARTIST
} from '@/airdrop-phases';
import { MEMES_CONTRACT, TEAM_TABLE } from '@/constants';
import { dropsDb, DropsDb } from '@/drops/drops.db';
import type { DropMetadataEntity } from '@/entities/IDrop';
import { buildMintingClaimRowFromDrop } from '@/minting-claims/minting-claim-from-drop.builder';
import {
  MintingClaimsDb,
  mintingClaimsDb
} from '@/minting-claims/minting-claims.db';
import {
  computeImageDetails,
  computeAnimationDetailsVideo,
  animationDetailsHtml,
  computeAnimationDetailsGlb
} from '@/minting-claims/media-inspector';
import type { MintingClaimAnimationDetails } from '@/entities/IMintingClaim';
import type { MintingClaimRowInput } from '@/minting-claims/minting-claim-from-drop.builder';
import { getMintTimelineDetails } from '@/memes-calendar';
import { Logger } from '@/logging';
import { getMaxMemeId } from '@/nftsLoop/db.nfts';
import {
  getMintingClaimSeasonWindow,
  isSeasonInMintingClaimCreationWindow
} from '@/minting-claims/minting-claim-season';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { ethers } from 'ethers';
import { env } from '@/env';
import {
  assertValidComputedMediaDetails,
  getImageDetailIssues,
  getAnimationDetailIssues
} from '@/minting-claims/media-details-validation';
import {
  memeCardDropMappingsDb,
  MemeCardDropMappingsDb
} from '@/minting-claims/meme-card-drop-mappings.db';

import {
  airdropPolicyForMint,
  NETWORK_MUSEUM_AIRDROP_POLICY,
  resolveNetworkMuseumAllocation
} from './memes-airdrop-policy';

async function resolveAnimationDetails(
  animationUrl: string,
  animationKind: MintingClaimRowInput['animation_kind']
): Promise<MintingClaimAnimationDetails> {
  if (animationKind === 'html') {
    return animationDetailsHtml();
  }
  if (animationKind === 'glb') {
    return await computeAnimationDetailsGlb(animationUrl);
  }
  return await computeAnimationDetailsVideo(animationUrl);
}

function parseAirdropConfigFromMetadatas(
  metadatas: DropMetadataEntity[]
): Array<{ address: string; count: number }> {
  const row = metadatas.find((m) => m.data_key === 'airdrop_config');
  if (!row?.data_value) return [];
  try {
    const arr = JSON.parse(row.data_value) as Array<{
      id?: string;
      address?: string;
      count?: number;
    }>;
    if (!Array.isArray(arr)) return [];
    const out: Array<{ address: string; count: number }> = [];
    for (const item of arr) {
      const address = item?.address?.trim();
      const count =
        typeof item?.count === 'number' ? item.count : Number(item?.count);
      if (
        !address ||
        !ethers.isAddress(address) ||
        !Number.isInteger(count) ||
        count <= 0
      )
        continue;
      out.push({ address, count });
    }
    return out;
  } catch {
    return [];
  }
}

type TeamWalletRow = {
  wallet: string;
  collection: string;
};

const TEAM_COLLECTION_MAIN = '6529Team';
const TEAM_COLLECTION_FUNDS = '6529Funds';

async function fetchTeamWalletRows(): Promise<TeamWalletRow[]> {
  const rows = await sqlExecutor.execute<TeamWalletRow>(
    `SELECT wallet, collection FROM ${TEAM_TABLE}`
  );
  return rows
    .map((r) => ({
      wallet: r.wallet?.trim() ?? '',
      collection: r.collection?.trim() ?? ''
    }))
    .filter((r) => r.wallet && ethers.isAddress(r.wallet));
}

function buildTeamAirdrops(rows: TeamWalletRow[]): Array<{
  address: string;
  count: number;
}> {
  const walletCountMap = new Map<string, number>();
  for (const row of rows) {
    if (
      row.collection !== TEAM_COLLECTION_MAIN &&
      row.collection !== TEAM_COLLECTION_FUNDS
    ) {
      continue;
    }
    const key = row.wallet.toLowerCase();
    walletCountMap.set(key, (walletCountMap.get(key) ?? 0) + 1);
  }
  return Array.from(walletCountMap.entries()).map(([address, count]) => ({
    address,
    count
  }));
}

export class MintingClaimsService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly dropsDb: DropsDb,
    private readonly mintingClaimsDb: MintingClaimsDb,
    private readonly memeCardDropMappingsDb: MemeCardDropMappingsDb,
    private readonly getMainStageWaveId: () => string | null,
    private readonly competitionEvents: Pick<
      CompetitionEventRepository,
      'assertNativeClaim' | 'recordNativeClaim'
    > = competitionEventRepository
  ) {}

  async createClaimForDropIfMissing(
    dropId: string,
    competition?: NativeClaimContext
  ): Promise<void> {
    await this.mintingClaimsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        if (competition) {
          await this.competitionEvents.assertNativeClaim(competition, dropId, {
            connection
          });
          await this.competitionEvents.recordNativeClaim(competition, dropId, {
            connection
          });
        }
        await this.assertDropExistsOrThrow(dropId, connection);
        const exists = await this.mintingClaimsDb.existsByDropId(
          MEMES_CONTRACT,
          dropId,
          connection
        );
        if (exists) {
          this.logger.info(
            `Skipping claim build for drop_id=${dropId} because it already exists`
          );
          return;
        }
        await this.createClaimForDrop(dropId, { connection });
      }
    );
  }

  private async assertDropExistsOrThrow(
    dropId: string,
    connection: RequestContext['connection']
  ): Promise<void> {
    const drop = await this.dropsDb.findDropById(dropId, connection);
    if (drop == null) {
      throw new Error(
        `Cannot build claim: drop not found for drop_id=${dropId}`
      );
    }
  }

  async createClaimForDrop(dropId: string, ctx: RequestContext): Promise<void> {
    const nextClaimId = await this.resolveNextClaimId(ctx);
    const policy = airdropPolicyForMint(nextClaimId);
    const [mediasByDrop, metadatas] = await Promise.all([
      this.dropsDb.getDropMedia([dropId], ctx.connection),
      this.dropsDb.findMetadataByDropIds([dropId], ctx.connection)
    ]);
    const medias = mediasByDrop[dropId] ?? [];
    const seasonId = await this.resolveSeasonForClaimBuild(nextClaimId, ctx);
    const row = buildMintingClaimRowFromDrop(
      dropId,
      MEMES_CONTRACT,
      nextClaimId,
      medias,
      metadatas,
      seasonId
    );
    const collaboration = await memeCollaborationsDb.context(dropId, ctx);
    if (collaboration && !collaboration.credit)
      throw new Error(
        'Managed collaboration has no mint-selection credit snapshot'
      );
    if (collaboration?.credit) {
      row.attributes = withCollaborationCredit(
        row.attributes,
        collaboration.credit
      );
      if (collaboration.credit.collab)
        Object.assign(row, collaboration.artwork);
    }
    const enriched = await this.enrichRowWithComputedDetails(row);
    // The unique (contract, claim_id) insert must succeed before the ENS call.
    // Resolution failure rolls back the claim along with its allocations.
    await this.mintingClaimsDb.createMintingClaim([enriched], ctx);
    const museum =
      policy === NETWORK_MUSEUM_AIRDROP_POLICY
        ? await resolveNetworkMuseumAllocation()
        : null;
    await this.saveMemeCardMappingIfMainStageWinner(dropId, nextClaimId, ctx);

    const airdropConfigEntries = parseAirdropConfigFromMetadatas(metadatas);

    const artistWalletCountMap = new Map<string, number>();
    for (const { address, count } of airdropConfigEntries) {
      const key = address.toLowerCase();
      artistWalletCountMap.set(
        key,
        (artistWalletCountMap.get(key) ?? 0) + count
      );
    }
    const artistAirdrops = Array.from(artistWalletCountMap.entries()).map(
      ([address, count]) => ({
        address,
        count
      })
    );

    await upsertAutomaticAirdropsForPhase(
      MEMES_CONTRACT,
      nextClaimId,
      DISTRIBUTION_PHASE_AIRDROP_ARTIST,
      artistAirdrops,
      ctx.connection,
      true
    );
    await upsertAutomaticAirdropsForPhase(
      MEMES_CONTRACT,
      nextClaimId,
      museum
        ? DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
        : DISTRIBUTION_PHASE_AIRDROP_TEAM,
      museum ? [museum] : buildTeamAirdrops(await fetchTeamWalletRows()),
      ctx.connection,
      true
    );
  }

  private async resolveSeasonForClaimBuild(
    claimId: number,
    ctx: RequestContext
  ): Promise<number> {
    const maxSeasonId = await this.mintingClaimsDb.getMaxSeasonId(ctx);
    const { currentSeason, nextSeason } =
      getMintingClaimSeasonWindow(maxSeasonId);
    try {
      const season = getMintTimelineDetails(claimId).seasonNumber;
      if (isSeasonInMintingClaimCreationWindow(season, maxSeasonId)) {
        this.logger.info(
          `Using meme-calendar season=${season} for claim_id=${claimId}`
        );
        return season;
      }
      this.logger.warn(
        `Invalid season from meme-calendar for claim_id=${claimId}, value=${season}; expected ${currentSeason} or ${nextSeason}, falling back to current season`
      );
    } catch (error) {
      this.logger.warn(
        `Failed to resolve season from meme-calendar for claim_id=${claimId}; falling back to current season`,
        { error }
      );
    }
    return currentSeason;
  }

  /**
   * The claim id a build for this drop writes: the drop's existing claim, or
   * the next one. Read under the mint log's lock, which every claim build
   * holds, so it equals the id the build then takes.
   */
  async claimIdForDrop(dropId: string, ctx: RequestContext): Promise<number> {
    const existing = await this.mintingClaimsDb.findClaimIdByDropId(
      MEMES_CONTRACT,
      dropId,
      ctx.connection
    );
    return existing ?? this.resolveNextClaimId(ctx);
  }

  private async resolveNextClaimId(ctx: RequestContext): Promise<number> {
    const maxClaimId = await this.mintingClaimsDb.getMaxClaimId(
      MEMES_CONTRACT,
      ctx
    );
    if (maxClaimId !== null) {
      return maxClaimId + 1;
    }

    const maxMemeId = await getMaxMemeId(false, {
      wrappedConnection: ctx.connection
    });
    return maxMemeId + 1;
  }

  private async saveMemeCardMappingIfMainStageWinner(
    dropId: string,
    memeCardId: number,
    ctx: RequestContext
  ): Promise<void> {
    const mainStageWaveId = this.getMainStageWaveId();
    if (
      !(await this.memeCardDropMappingsDb.isMainStageWinnerDrop(
        dropId,
        mainStageWaveId,
        ctx
      ))
    ) {
      return;
    }
    await this.memeCardDropMappingsDb.setMemeCardIdForDrop(
      dropId,
      memeCardId,
      mainStageWaveId,
      ctx
    );
  }

  private async enrichRowWithComputedDetails(
    row: MintingClaimRowInput
  ): Promise<MintingClaimRowInput> {
    let image_details = row.image_details;
    if (row.image_url) {
      image_details = await computeImageDetails(row.image_url);
      assertValidComputedMediaDetails(getImageDetailIssues(image_details));
    }
    let animation_details = row.animation_details;
    if (row.animation_url) {
      animation_details = await resolveAnimationDetails(
        row.animation_url,
        row.animation_kind
      );
      assertValidComputedMediaDetails(
        getAnimationDetailIssues(animation_details)
      );
    }
    return {
      ...row,
      image_details,
      animation_details
    };
  }
}

export const mintingClaimsService = new MintingClaimsService(
  dropsDb,
  mintingClaimsDb,
  memeCardDropMappingsDb,
  () => env.getStringOrNull('MAIN_STAGE_WAVE_ID')
);
