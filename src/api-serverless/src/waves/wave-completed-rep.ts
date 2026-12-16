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

export function displayRepOverview(
  overview: ApiWaveRepOverview,
  waveId: string,
  profileId: string | null,
  ctx: RequestContext
): Promise<ApiWaveRepOverview> {
  return displayOnly(overview, async (r) => {
    const { wave, viewer } = await ids(waveId, profileId, ctx);
    if (!word(wave)) return overview;
    const rows = await r.list<Rating>(
      '/v1/waves/' + wave + '/rep/ratings',
      500
    );
    const { sums, positive, negative } = aggregate(rows, wave);
    const data = overview.contributors.data.map((item) => {
      const key = item.profile.chain_id;
      return key ? { ...item, contribution: sums.get(key) ?? 0 } : item;
    });
    return {
      ...overview,
      contributors: { ...overview.contributors, data },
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
