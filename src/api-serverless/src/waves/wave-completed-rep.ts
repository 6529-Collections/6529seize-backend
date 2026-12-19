import type { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import type { ApiWaveRepCategoriesPage } from '@/api/generated/models/ApiWaveRepCategoriesPage';
import { REP_CATEGORY_PATTERN } from '@/entities/IAbusivenessDetectionResult';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import type { ApiWaveRepContributorsPage } from '@/api/generated/models/ApiWaveRepContributorsPage';
import { displayOnly, integer, word } from '@/api/waves/wave-completed-display';
import { toChainIdsForOutput } from '@/chain-ids/chain-id-output';
import type { ApiWaveRepOverview } from '@/api/generated/models/ApiWaveRepOverview';
import type { RequestContext } from '@/request.context';

const noCategory = '0x' + '0'.repeat(64);

function ratingsPath(wave: string) {
  return '/v1/waves/' + wave + '/rep/ratings';
}

interface Rating {
  readonly waveId: string;
  readonly rater: string;
  readonly category: { id: string; name: string | null } | null;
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
    const key = row.rater + '/' + (row.category?.id ?? noCategory);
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

async function siteIds(principals: string[], ctx: RequestContext) {
  const ids = await chainIdResolver.toSiteIds('identity', principals, ctx);
  const unique = new Set<string>();
  for (const principal of principals) {
    const id = ids.get(principal);
    if (!id || unique.has(id))
      throw new Error('Unresolved Wave REP contributor');
    unique.add(id);
  }
  return ids;
}

function ranked(sums: Map<string, number>, ids: ReadonlyMap<string, string>) {
  return Array.from(sums, ([principal, contribution]) => ({
    id: ids.get(principal)!,
    principal,
    contribution
  })).sort(
    (a, b) => b.contribution - a.contribution || a.id.localeCompare(b.id)
  );
}

async function profilesFor(
  rows: ReturnType<typeof ranked>,
  ctx: RequestContext
) {
  const ids = Array.from(new Set(rows.map((row) => row.id)));
  const mapped: Record<string, ApiProfileMin> = ids.length
    ? await identityFetcher.getOverviewsByIds(ids, ctx)
    : {};
  return ({ id, principal, contribution }: (typeof rows)[number]) => {
    const profile = mapped[id];
    if (
      profile?.chain_id !== principal ||
      profile.id !== id ||
      profile.is_anonymous
    )
      throw new Error('Unverified Wave REP contributor');
    return { profile, contribution };
  };
}

async function contributors(
  sums: Map<string, number>,
  page: number,
  size: number,
  ctx: RequestContext
): Promise<ApiWaveRepContributorsPage> {
  const order = ranked(sums, await siteIds(Array.from(sums.keys()), ctx));
  const offset = (page - 1) * size;
  const part = order.slice(offset, offset + size);
  const data = part.map(await profilesFor(part, ctx));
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
    const rows = await r.list<Rating>(ratingsPath(wave), 500);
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
    const rows = await r.list<Rating>(ratingsPath(wave), 500);
    const { sums } = aggregate(rows, wave);
    if (!category) return sums.get(viewer) ?? 0;
    const match = rows.find(
      (row) => row.rater === viewer && row.category?.name === category
    );
    return match?.value ?? 0;
  });
}

// Mirror the name-based site lookup. A collision between different chain
// IDs cannot safely be broken by their label; retain the entire site page.
const categoryOrder = new Intl.Collator('en', { sensitivity: 'base' });

function categoryName(category: Rating['category']) {
  if (category === null) return '';
  const { id, name } = category;
  if (id === noCategory && name === null) return '';
  if (
    !word(id) ||
    id === noCategory ||
    typeof name !== 'string' ||
    name.trim() !== name ||
    !REP_CATEGORY_PATTERN.test(name)
  )
    throw new Error('Unresolved Wave REP category');
  return name;
}

function breakdown(rows: Rating[], wave: string) {
  const { sums } = aggregate(rows, wave);
  const names = new Map<string, string>();
  const groups = new Map<
    string,
    { id: string; total: number; ratings: Map<string, number> }
  >();
  for (const row of rows) {
    const name = categoryName(row.category);
    const id = row.category?.id ?? noCategory;
    const group = groups.get(name) ?? {
      id,
      total: 0,
      ratings: new Map<string, number>()
    };
    if (group.id !== id || (names.get(id) ?? name) !== name)
      throw new Error('Ambiguous Wave REP category');
    names.set(id, name);
    groups.set(name, group);
    if (!row.value) continue;
    group.total += row.value;
    if (!Number.isSafeInteger(group.total) || group.ratings.has(row.rater))
      throw new Error('Invalid Wave REP category total');
    group.ratings.set(row.rater, row.value);
  }
  const ordered = Array.from(groups.keys()).sort(categoryOrder.compare);
  if (
    ordered.some(
      (name, i) => i > 0 && !categoryOrder.compare(ordered[i - 1], name)
    )
  )
    throw new Error('Ambiguous Wave REP label');
  const categories = Array.from(groups, ([category, group]) => ({
    category,
    ...group
  }))
    .filter((group) => group.ratings.size)
    .sort(
      (a, b) =>
        b.total - a.total || categoryOrder.compare(a.category, b.category)
    );
  return { categories, principals: Array.from(sums.keys()) };
}

export function displayRepCategories(
  fallback: ApiWaveRepCategoriesPage,
  waveId: string,
  ctx: RequestContext,
  query: { page_size: number; top_contributors_limit: number }
): Promise<ApiWaveRepCategoriesPage> {
  return displayOnly(fallback, async (r) => {
    const profile = ctx.authenticationContext?.getActingAsId() ?? null;
    const { wave, viewer } = await ids(waveId, profile, ctx);
    if (!word(wave) || (profile !== null && !word(viewer))) return fallback;
    const rows = await r.list<Rating>(ratingsPath(wave), 500);
    const { categories, principals } = breakdown(rows, wave);
    const mapped = await siteIds(principals, ctx);
    if (viewer && mapped.has(viewer) && mapped.get(viewer) !== profile)
      throw new Error('Inconsistent Wave REP viewer');
    const page = fallback.page;
    const offset = (page - 1) * query.page_size;
    const end = offset + query.page_size;
    const part = categories.slice(offset, end).map((group) => ({
      ...group,
      top: ranked(group.ratings, mapped).slice(0, query.top_contributors_limit)
    }));
    const profileFor = await profilesFor(
      part.flatMap((group) => group.top),
      ctx
    );
    return {
      page,
      next: categories.length > end,
      data: part.map(({ category, total, ratings, top }) => ({
        category,
        total_rep: total,
        contributor_count: ratings.size,
        authenticated_user_contribution: viewer
          ? (ratings.get(viewer) ?? 0)
          : null,
        top_contributors: top.map(profileFor)
      }))
    };
  });
}

export function displayRepCategoryContributors(
  fallback: ApiWaveRepContributorsPage,
  ctx: RequestContext,
  params: { id: string; category: string; page_size: number }
): Promise<ApiWaveRepContributorsPage> {
  return displayOnly(fallback, async (r) => {
    const { wave } = await ids(params.id, null, ctx);
    if (!word(wave)) return fallback;
    const rows = await r.list<Rating>(ratingsPath(wave), 500);
    const { categories } = breakdown(rows, wave);
    const group = categories.find(
      (g) => !categoryOrder.compare(g.category, params.category)
    );
    if (!group) return { page: fallback.page, next: false, data: [] };
    return contributors(group.ratings, fallback.page, params.page_size, ctx);
  });
}
