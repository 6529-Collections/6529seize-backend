import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import type { ApiWaveRepContributorsPage } from '@/api/generated/models/ApiWaveRepContributorsPage';
import { displayOnly, integer, word } from '@/api/waves/wave-completed-display';
import { toChainIdsForOutput } from '@/chain-ids/chain-id-output';
import type { ApiWaveRepOverview } from '@/api/generated/models/ApiWaveRepOverview';
import type { RequestContext } from '@/request.context';

interface Rating {
  readonly waveId: string;
  readonly rater: string;
  readonly category: { id: string; name: string } | null;
  readonly value: number;
}

// Mirror the site's signed sums and distinct contributor semantics. Never
// synthesize a profile from a provisional principal or modify eligibility.
function aggregate(rows: Rating[], wave: string) {
  const sums = new Map<string, number>();
  const seen = new Set<string>();
  let positive = 0,
    negative = 0;
  for (const row of rows) {
    const key = row.rater + '/' + (row.category?.id ?? '');
    if (
      !word(row.rater) ||
      row.waveId !== wave ||
      seen.has(key) ||
      integer(row.value) === null ||
      typeof row.value !== 'number'
    )
      throw new Error('Invalid Wave REP');
    seen.add(key);
    if (!row.value) continue;
    const v = (sums.get(row.rater) ?? 0) + row.value;
    if (!Number.isSafeInteger(v)) throw new Error('Invalid contribution');
    sums.set(row.rater, v);
    if (row.value > 0) positive += row.value;
    else negative += row.value;
  }
  if (!Number.isSafeInteger(positive) || !Number.isSafeInteger(negative))
    throw new Error('Invalid Wave REP sum');
  return { sums, positive, negative };
}

async function ids(
  waveId: string,
  profileId: string | null,
  ctx: RequestContext
) {
  const [waves, people] = await Promise.all([
    toChainIdsForOutput('wave', [waveId], ctx),
    profileId ? toChainIdsForOutput('identity', [profileId], ctx) : null
  ]);
  return {
    wave: waves.get(waveId),
    viewer: profileId ? people?.get(profileId) : undefined
  };
}

/** Use the same ordering and authorized profile projection as the site's Wave REP query. */
async function contributors(
  sums: Map<string, number>,
  page: number,
  size: number,
  ctx: RequestContext
): Promise<ApiWaveRepContributorsPage> {
  const principals = Array.from(sums.keys());
  const profiles = await chainIdResolver.toSiteIds('identity', principals, ctx);
  const unique = new Set<string>();
  const order = principals.map((principal) => {
    const id = profiles.get(principal);
    if (!id || unique.has(id))
      throw new Error('Unresolved Wave REP contributor');
    unique.add(id);
    return { id, principal, contribution: sums.get(principal)! };
  });
  order.sort(
    (a, b) => b.contribution - a.contribution || a.id.localeCompare(b.id)
  );
  const offset = (page - 1) * size;
  const part = order.slice(offset, offset + size);
  if (!part.length) return { data: [], page, next: false };
  const mapped = await identityFetcher.getOverviewsByIds(
    part.map((x) => x.id),
    ctx
  );
  const data = part.map(({ id, principal, contribution }) => {
    const profile = mapped[id];
    if (
      profile?.chain_id !== principal ||
      profile.id !== id ||
      profile.is_anonymous
    )
      throw new Error('Unverified Wave REP contributor');
    return { profile, contribution };
  });
  return { data, page, next: order.length > offset + size };
}
export function displayRepOverview(
  overview: ApiWaveRepOverview,
  waveId: string,
  profileId: string | null,
  ctx: RequestContext,
  pageSize: number
): Promise<ApiWaveRepOverview> {
  return displayOnly(overview, async (r) => {
    const { wave, viewer } = await ids(waveId, profileId, ctx);
    if (!word(wave) || (profileId !== null && !word(viewer))) return overview;
    const rows = await r.list<Rating>(
      '/v1/waves/' + wave + '/rep/ratings',
      500
    );
    const { sums, positive, negative } = aggregate(rows, wave);
    const current = await contributors(
      sums,
      overview.contributors.page,
      pageSize,
      ctx
    );
    return {
      ...overview,
      contributors: current,
      positive_rep: positive,
      negative_rep: negative,
      total_rep: positive + negative,
      contributor_count: sums.size,
      authenticated_user_contribution:
        viewer && overview.authenticated_user_contribution !== null
          ? (sums.get(viewer) ?? 0)
          : overview.authenticated_user_contribution
    };
  });
}

export function displayRepRating(
  rating: number,
  waveId: string,
  profileId: string,
  category: string | null,
  ctx: RequestContext
): Promise<number> {
  return displayOnly(rating, async (r) => {
    const { wave, viewer } = await ids(waveId, profileId, ctx);
    if (!word(wave) || !word(viewer)) return rating;
    const rows = await r.list<Rating>(
      '/v1/waves/' + wave + '/rep/ratings',
      500
    );
    const { sums } = aggregate(rows, wave);
    if (!category) return sums.get(viewer) ?? 0;
    const match = rows.find(
      (row) => row.rater === viewer && row.category?.name === category
    );
    return match?.value ?? 0;
  });
}
