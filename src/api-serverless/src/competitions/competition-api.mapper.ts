import { ApiCompetition } from '@/api/generated/models/ApiCompetition';
import { ApiCompetitionCapability } from '@/api/generated/models/ApiCompetitionCapability';
import { ApiCompetitionComputedPhase } from '@/api/generated/models/ApiCompetitionComputedPhase';
import { ApiCompetitionLifecycle } from '@/api/generated/models/ApiCompetitionLifecycle';
import { ApiCompetitionType } from '@/api/generated/models/ApiCompetitionType';
import { ApiCompetitionParticipationConfigRequiredMediaEnum } from '@/api/generated/models/ApiCompetitionParticipationConfig';
import { ApiCompetitionEntry } from '@/api/generated/models/ApiCompetitionEntry';
import { ApiCompetitionEntryPage } from '@/api/generated/models/ApiCompetitionEntryPage';
import { ApiCompetitionLeaderboardPage } from '@/api/generated/models/ApiCompetitionLeaderboardPage';
import { findChainIdsOfEntryDropIds } from '@/api/drops/drop-entry-chain-ids';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { memeCardDropMappingsDb } from '@/minting-claims/meme-card-drop-mappings.db';
import { PublicCompetition } from '@/competitions/competition.service';
import {
  CompetitionEntry,
  CompetitionLeaderboardEntry,
  CompetitionPage
} from '@/competitions/competition.types';
import { RequestContext } from '@/request.context';
import { NotFoundException } from '@/exceptions';
import { enums } from '@/enums';
import {
  anonymousCompetitionAuthor,
  competitionAnonymityService
} from '@/competitions/competition-anonymity';

import { wavesScopeService } from '@/waves-scope/waves-scope.service';
import { mainStageTraitRules } from './main-stage-traits';

/**
 * Maps decisions with stays_on_site: each one's wave's value (true when the
 * wave, and with it the decision, stays on 6529.io).
 */
export async function toApiCompetitions(
  competitions: readonly PublicCompetition[],
  ctx: RequestContext
): Promise<ApiCompetition[]> {
  const stays = await wavesScopeService.staysForDisplay(
    competitions.map((competition) => competition.wave_id),
    ctx
  );
  return competitions.map((competition) =>
    toApiCompetition(competition, stays.get(competition.wave_id) ?? false)
  );
}

/** toApiCompetitions for one decision. */
export async function toApiCompetitionInScope(
  competition: PublicCompetition,
  ctx: RequestContext
): Promise<ApiCompetition> {
  return (await toApiCompetitions([competition], ctx))[0];
}

export function toApiCompetition(
  competition: PublicCompetition,
  staysOnSite: boolean
): ApiCompetition {
  const { presentation, ...details } = competition;
  const traitRules = mainStageTraitRules(competition.capabilities);
  return {
    ...details,
    chain_id: competition.chain_id ?? null,
    stays_on_site: staysOnSite,
    type: enums.resolveOrThrow(ApiCompetitionType, competition.type),
    lifecycle: enums.resolveOrThrow(
      ApiCompetitionLifecycle,
      competition.lifecycle
    ),
    computed_phase: enums.resolveOrThrow(
      ApiCompetitionComputedPhase,
      competition.computed_phase
    ),
    participation: {
      ...competition.participation,
      required_metadata: [...competition.participation.required_metadata],
      required_media: competition.participation.required_media.map((media) =>
        enums.resolveOrThrow(
          ApiCompetitionParticipationConfigRequiredMediaEnum,
          media
        )
      )
    },
    voting: {
      ...competition.voting,
      credit_nfts: [...competition.voting.credit_nfts]
    },
    outcome_config: [...competition.outcome_config],
    capabilities: competition.capabilities.map((capability) =>
      enums.resolveOrThrow(ApiCompetitionCapability, capability)
    ),
    ...(presentation ? { presentation: [...presentation] } : {}),
    ...(traitRules ? { main_stage_trait_rules: traitRules } : {})
  };
}

export async function toApiEntry(
  entry: CompetitionEntry,
  ctx: RequestContext
): Promise<ApiCompetitionEntry> {
  const submitters = await identityFetcher.getOverviewsByIds(
    [entry.submitter_id],
    ctx
  );
  const submitter = submitters[entry.submitter_id];
  if (!submitter) {
    throw new NotFoundException(`Entry submitter not found`);
  }
  const { submitter_id: _submitterId, ...data } = entry;
  const [hiddenDropIds, chainIds] = await Promise.all([
    competitionAnonymityService.hiddenDropIds([entry.drop_id], ctx),
    findChainIdsOfEntryDropIds([entry.drop_id], ctx)
  ]);
  const memeCardIds = await memeCardDropMappingsDb.findMemeCardIdsByEntryIds(
    entry.competition_id,
    [entry.id],
    ctx
  );
  return {
    ...data,
    chain_id: entryChainId(entry.drop_id, chainIds, hiddenDropIds),
    submitter: hiddenDropIds.has(entry.drop_id)
      ? anonymousCompetitionAuthor(submitter, entry.drop_id)
      : submitter,
    meme_card_id: memeCardIds[entry.id] ?? null
  } as unknown as ApiCompetitionEntry;
}

/**
 * An entry's chain id, or null while it has none or while its author is
 * hidden: the entry on the chain names its author.
 */
function entryChainId(
  dropId: string,
  chainIds: ReadonlyMap<string, string>,
  hiddenDropIds: ReadonlySet<string>
): string | null {
  return hiddenDropIds.has(dropId) ? null : (chainIds.get(dropId) ?? null);
}

export async function toApiEntryPage(
  page: CompetitionPage<CompetitionEntry>,
  ctx: RequestContext
): Promise<ApiCompetitionEntryPage> {
  const profileIds = Array.from(
    new Set(page.data.map((it) => it.submitter_id))
  );
  const submitters = await identityFetcher.getOverviewsByIds(profileIds, ctx);
  const dropIds = page.data.map((entry) => entry.drop_id);
  const [hiddenDropIds, chainIds] = await Promise.all([
    competitionAnonymityService.hiddenDropIds(dropIds, ctx),
    findChainIdsOfEntryDropIds(dropIds, ctx)
  ]);
  const memeCardIds = page.data.length
    ? await memeCardDropMappingsDb.findMemeCardIdsByEntryIds(
        page.data[0].competition_id,
        page.data.map((entry) => entry.id),
        ctx
      )
    : {};
  return {
    ...page,
    data: page.data.map((entry) => {
      const submitter = submitters[entry.submitter_id];
      if (!submitter) throw new NotFoundException(`Entry submitter not found`);
      const { submitter_id: _submitterId, ...data } = entry;
      return {
        ...data,
        chain_id: entryChainId(entry.drop_id, chainIds, hiddenDropIds),
        submitter: hiddenDropIds.has(entry.drop_id)
          ? anonymousCompetitionAuthor(submitter, entry.drop_id)
          : submitter,
        meme_card_id: memeCardIds[entry.id] ?? null
      } as unknown as ApiCompetitionEntry;
    })
  };
}

/** A leaderboard page with each entry's chain id, in one query. */
export async function toApiLeaderboardPage(
  page: CompetitionPage<CompetitionLeaderboardEntry>,
  ctx: RequestContext
): Promise<ApiCompetitionLeaderboardPage> {
  const dropIds = page.data.map((entry) => entry.drop_id);
  const chainIds = await findChainIdsOfEntryDropIds(dropIds, ctx);
  // Only entries on the chain can give their author away.
  const hiddenDropIds = chainIds.size
    ? await competitionAnonymityService.hiddenDropIds(
        dropIds.filter((dropId) => chainIds.has(dropId)),
        ctx
      )
    : new Set<string>();
  return {
    ...page,
    data: page.data.map((entry) => ({
      ...entry,
      chain_id: entryChainId(entry.drop_id, chainIds, hiddenDropIds)
    }))
  } as unknown as ApiCompetitionLeaderboardPage;
}
