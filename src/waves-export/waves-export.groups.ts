import { WavesExportUsageError } from './waves-export.errors';

/**
 * Which groups the 6529 chain can't evaluate, so the waves import takes them
 * as their members at the freeze (the import's fallback for such a group).
 * The same rule as the waves snapshot tooling's groups.py `criteria_reasons`,
 * over the API group object (`ApiGroupFull.group`); the export writes the
 * members of exactly these groups, as the public exporter reads them from
 * /community-members/top.
 */

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function isSet(filter: Json, ...keys: string[]): boolean {
  return keys.some((key) => filter[key] !== null && filter[key] !== undefined);
}

/**
 * Legacy snapshot classification only. The export checks eligibility
 * before classification, including when --both-metric is supplied.
 */
export interface GroupCriteriaOptions {
  readonly bothMetric: boolean;
}

/** The API may preserve BIGINT values as decimal strings. */
function validBound(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)) {
    return Number.isSafeInteger(Number(value));
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function transferableTdh(value: unknown): boolean {
  if (value == null) return true;
  const tdh = asObject(value);
  if (tdh !== value || !validBound(tdh.min) || !validBound(tdh.max)) {
    return false;
  }
  if (!isSet(tdh, 'min', 'max')) {
    const strategy = tdh.inclusion_strategy;
    return (
      strategy === undefined ||
      strategy === 'TDH' ||
      strategy === 'BOTH' ||
      strategy === 'XTDH'
    );
  }
  // ApiGroupTdhFilter requires a strategy. The backend resolves it before
  // export. A classifier default cannot prove which score a bound uses.
  return (
    tdh.inclusion_strategy === 'TDH' &&
    (tdh.min == null || tdh.max == null || Number(tdh.min) <= Number(tdh.max))
  );
}

/** A retired condition must not turn into a frozen list or a live TDH clause. */
export function assertGroupCanMove(group: unknown): void {
  const definition = asObject(group);
  const mode = definition.is_beneficiary_of_grant_match_mode;
  if (
    !Object.keys(definition).length ||
    definition.is_beneficiary_of_grant_id != null ||
    definition.is_beneficiary_of_grant != null ||
    (mode != null && mode !== 'ANY_TOKEN') ||
    !transferableTdh(definition.tdh)
  ) {
    throw new WavesExportUsageError(
      'A group has retired or unverified eligibility criteria. Review the group before migration and use a fresh export directory.'
    );
  }
}

/** Why the chain can't evaluate this group's criteria (empty: it can). */
export function groupCriteriaReasons(
  group: unknown,
  { bothMetric }: GroupCriteriaOptions = { bothMetric: false }
): string[] {
  const d = asObject(group);
  const why: string[] = [];
  const tdh = asObject(d.tdh);
  const strategy =
    typeof tdh.inclusion_strategy === 'string' && tdh.inclusion_strategy
      ? tdh.inclusion_strategy
      : 'TDH';
  if (
    isSet(tdh, 'min', 'max') &&
    strategy !== 'TDH' &&
    !(strategy === 'BOTH' && bothMetric)
  ) {
    why.push(`tdh strategy ${strategy}`);
  }
  const rep = asObject(d.rep);
  if (isSet(rep, 'min', 'max') || rep.user_identity || rep.category) {
    if ((rep.direction || 'RECEIVED') !== 'RECEIVED') {
      why.push('rep sent');
    }
    if (rep.user_identity && !rep.category) {
      why.push('rep user without category');
    }
  }
  const cic = asObject(d.cic);
  if (isSet(cic, 'min', 'max') || cic.user_identity) {
    if ((cic.direction || 'RECEIVED') !== 'RECEIVED') {
      why.push('nic sent');
    }
    if (cic.user_identity) {
      why.push('nic user');
    }
  }
  if (Array.isArray(d.owns_nfts) ? d.owns_nfts.length > 0 : !!d.owns_nfts) {
    why.push('nft ownership');
  }
  if (d.is_beneficiary_of_grant_id) {
    why.push('xtdh beneficiary');
  }
  return why;
}

/** The raters a group's REP and NIC criteria name (a handle or an id). */
export function groupRaterKeys(group: unknown): string[] {
  const d = asObject(group);
  return ['rep', 'cic']
    .map((key) => asObject(d[key]).user_identity)
    .filter((value): value is string => typeof value === 'string' && !!value);
}
