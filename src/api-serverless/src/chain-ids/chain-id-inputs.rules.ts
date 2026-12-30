/**
 * Where the API takes the id of a 6529 chain object, so that
 * `chainIdInputs()` can accept its chain id there too.
 *
 * - `wave`, `identity`, `group`, `competition`: the object of that kind.
 * - `drop`: a drop id. A chain id names an entry (a competition submission),
 *   whose 6529.io id is its drop id.
 * - `entry`: a v3 competition entry id (`competition_entries.id`), inside
 *   the competition named by the same path.
 */
export type ChainIdInputKind =
  | 'wave'
  | 'identity'
  | 'drop'
  | 'entry'
  | 'group'
  | 'competition';

export type ChainIdSlots = Readonly<Record<string, ChainIdInputKind>>;

/**
 * One place, or one family of places, that takes chain object ids.
 *
 * - `path`: relative to the API router (no `/api`). A segment is a literal
 *   (any letter case), `{kind}` (a slot of that kind) or `*` (any one
 *   segment). A trailing `/**` matches any further segments.
 * - `query`: query parameter name -> kind. A value can be a comma-separated
 *   list, or the parameter can repeat.
 * - `body`: JSON body field path -> kind. `.` steps into an object, `[]`
 *   into each item of an array: `parts[].quoted_drop.drop_id`,
 *   `wave_ids[]`.
 *
 * The rules of every matching entry apply together.
 */
export interface ChainIdInputRule {
  readonly path: string;
  readonly query?: ChainIdSlots;
  readonly body?: ChainIdSlots;
}

/** The ids a new drop or an entry's drop takes (ApiCreateDropRequest). */
const DROP_CREATE_BODY: ChainIdSlots = {
  wave_id: 'wave',
  'reply_to.drop_id': 'drop',
  'parts[].quoted_drop.drop_id': 'drop',
  'mentioned_users[].mentioned_profile_id': 'identity',
  'mentioned_waves[].wave_id': 'wave',
  'collaborator_ids[]': 'identity'
};

/** The ids a drop edit takes (ApiUpdateDropRequest). */
const DROP_EDIT_BODY: ChainIdSlots = {
  'parts[].quoted_drop.drop_id': 'drop',
  'mentioned_users[].mentioned_profile_id': 'identity',
  'mentioned_waves[].wave_id': 'wave'
};

/** `prefix` + each field of `slots`. */
function under(prefix: string, slots: ChainIdSlots): ChainIdSlots {
  return Object.fromEntries(
    Object.entries(slots).map(([field, kind]) => [`${prefix}.${field}`, kind])
  );
}

/** A group's REP and NIC filters name an identity (ApiCreateGroup). */
const GROUP_FILTER_BODY: ChainIdSlots = {
  'rep.user_identity': 'identity',
  'cic.user_identity': 'identity'
};

/** The groups of a legacy wave create or edit (ApiCreateNewWave, ApiUpdateWaveRequest). */
const LEGACY_WAVE_BODY: ChainIdSlots = {
  'voting.scope.group_id': 'group',
  'voting.creditor_id': 'identity',
  'visibility.scope.group_id': 'group',
  'participation.scope.group_id': 'group',
  'chat.scope.group_id': 'group',
  'wave.admin_group.group_id': 'group'
};

/** The groups of a v3 wave create or edit. */
const V3_WAVE_BODY: ChainIdSlots = {
  'visibility.scope.group_id': 'group',
  'chat.scope.group_id': 'group',
  'admin_group.group_id': 'group'
};

/** A v3 competition's config (create and edit). */
const COMPETITION_CONFIG_BODY: ChainIdSlots = {
  'config.participation.scope.group_id': 'group',
  'config.voting.scope.group_id': 'group',
  'config.voting.creditor_id': 'identity'
};

const WAVE_RULES: readonly ChainIdInputRule[] = [
  {
    path: '/waves',
    query: { author: 'identity', group_id: 'group' },
    body: {
      parent_wave_id: 'wave',
      ...under('description_drop', DROP_EDIT_BODY),
      ...LEGACY_WAVE_BODY
    }
  },
  { path: '/waves/{wave}/**' },
  { path: '/waves/{wave}', body: LEGACY_WAVE_BODY },
  { path: '/waves/{wave}/drops', query: { drop_id: 'drop' } },
  { path: '/waves/{wave}/logs', query: { drop_id: 'drop' } },
  { path: '/waves/{wave}/voters', query: { drop_id: 'drop' } },
  { path: '/waves/{wave}/pinned-drop', body: { drop_id: 'drop' } },
  { path: '/waves/{wave}/rep/rating', query: { from_identity: 'identity' } },
  {
    path: '/waves/{wave}/curations/**',
    body: { group_id: 'group', ...under('criteria.group', GROUP_FILTER_BODY) }
  },
  {
    path: '/v2/waves',
    query: { author: 'identity', identity: 'identity', group_id: 'group' }
  },
  { path: '/v2/waves/{wave}/**' },
  {
    path: '/v2/waves/{wave}/competition-drops',
    query: { author_id: 'identity' }
  },
  { path: '/v2/waves/{wave}/search', query: { author_id: 'identity' } },
  {
    path: '/v2/waves/mention-search',
    query: { visibility_group_id: 'group' }
  },
  { path: '/v2/waves/profile-activity/{identity}' },
  {
    path: '/v2/waves/pinned',
    body: { 'wave_ids[]': 'wave', 'previous_wave_ids[]': 'wave' }
  },
  {
    path: '/v3/waves',
    body: {
      parent_wave_id: 'wave',
      ...under('description_drop', DROP_EDIT_BODY),
      ...V3_WAVE_BODY
    }
  },
  { path: '/v3/waves/{wave}/**' },
  { path: '/v3/waves/{wave}', body: V3_WAVE_BODY },
  { path: '/v3/waves/{wave}/drops/{drop}/**' },
  { path: '/og-metadata/waves/{wave}' },
  { path: '/notifications/wave-subscription/{wave}' },
  { path: '/notifications/wave/{wave}/**' },
  { path: '/wave-group-validation', body: waveGroupValidationBody() }
];

function waveGroupValidationBody(): ChainIdSlots {
  return Object.fromEntries(
    ['visibility', 'participation', 'voting', 'chat', 'admin'].map((use) => [
      `${use}_group_id`,
      'group' as const
    ])
  );
}

/** v3 competitions: the decision's chain id, its entries' chain ids. */
const COMPETITION_RULES: readonly ChainIdInputRule[] = [
  { path: '/v3/waves/{wave}/competitions', body: COMPETITION_CONFIG_BODY },
  { path: '/v3/waves/{wave}/competitions/{competition}/**' },
  {
    path: '/v3/waves/{wave}/competitions/{competition}',
    body: COMPETITION_CONFIG_BODY
  },
  {
    path: '/v3/waves/{wave}/competitions/{competition}/entries',
    query: { submitter: 'identity' },
    body: under('drop', DROP_CREATE_BODY)
  },
  {
    path: '/v3/waves/{wave}/competitions/{competition}/entries/{entry}/**'
  },
  // The entry edit of PR 2703, which only 1a-staging has so far: this rule
  // belongs to that PR and goes to main with it.
  {
    path: '/v3/waves/{wave}/competitions/{competition}/entries/{entry}/content',
    body: under('drop', DROP_CREATE_BODY)
  },
  {
    path: '/v3/waves/{wave}/competitions/{competition}/credits/me',
    query: { entry_id: 'entry' }
  },
  {
    path: '/v3/waves/{wave}/competitions/{competition}/voters',
    query: { entry_id: 'entry' }
  },
  {
    path: '/v3/waves/{wave}/competitions/{competition}/entry-contexts',
    query: { entry_ids: 'entry' }
  }
];

const DROP_RULES: readonly ChainIdInputRule[] = [
  {
    path: '/drops',
    query: {
      wave_id: 'wave',
      author: 'identity',
      group_id: 'group',
      ids: 'drop'
    },
    body: DROP_CREATE_BODY
  },
  { path: '/drops/signed-events', query: { drop_ids: 'drop' } },
  { path: '/drops/{drop}/**' },
  { path: '/drops/{drop}', body: DROP_EDIT_BODY },
  {
    path: '/drops/{drop}/collaborations',
    body: { 'collaborator_ids[]': 'identity' }
  },
  { path: '/v2/drops', query: { parent_drop_id: 'drop', ids: 'drop' } },
  { path: '/v2/drops/search', query: { author_id: 'identity' } },
  { path: '/v2/drops/{drop}/**' },
  {
    path: '/v2/boosted-drops',
    query: { wave_id: 'wave', author: 'identity', booster: 'identity' }
  },
  { path: '/drop-ids', query: { wave_id: 'wave' } },
  { path: '/light-drops', query: { wave_id: 'wave' } },
  { path: '/drops-bookmarked', query: { wave_id: 'wave' } },
  { path: '/drops-bookmarked/status', query: { drop_id: 'drop' } },
  { path: '/og-metadata/drops/{drop}' },
  { path: '/content-moderation/drops/{drop}/**' }
];

const IDENTITY_RULES: readonly ChainIdInputRule[] = [
  { path: '/identities', query: { wave_id: 'wave', group_id: 'group' } },
  { path: '/identities/{identity}/**' },
  { path: '/profiles/{identity}/**' },
  { path: '/profiles/{identity}/cic/rating/{identity}' },
  {
    path: '/profiles/{identity}/rep/ratings/received',
    query: { rater: 'identity' }
  },
  {
    path: '/profiles/{identity}/rep/rating',
    query: { from_identity: 'identity' }
  },
  { path: '/profiles/{identity}/wave', body: { wave_id: 'wave' } },
  { path: '/og-metadata/profiles/{identity}' },
  { path: '/cms/profile/{identity}/**' },
  { path: '/profile-cms/{identity}/primary' },
  { path: '/profile-cms/profiles/{identity}/**' },
  { path: '/profile-cms/packages', body: { profile_id: 'identity' } },
  { path: '/collected-stats/{identity}' },
  { path: '/tdh-editions/identity/{identity}' },
  { path: '/tdh/consolidation/{identity}' },
  { path: '/xtdh/stats/{identity}' },
  { path: '/xtdh/collections', query: { identity: 'identity' } },
  { path: '/xtdh/tokens', query: { identity: 'identity' } },
  { path: '/waves-overview/favourites-of-identity/{identity}' },
  { path: '/e2ee/profiles/{identity}/devices' },
  { path: '/e2ee/profiles/{identity}/pq' },
  { path: '/content-moderation/profiles/{identity}/**' },
  { path: '/content-moderation/checks/profile/{identity}' },
  { path: '/content-moderation/checks', query: { profile_id: 'identity' } },
  {
    path: '/profile-logs',
    query: { profile: 'identity', target: 'identity', group_id: 'group' }
  },
  {
    path: '/ratings/credit',
    query: { rater: 'identity', rater_representative: 'identity' }
  },
  { path: '/proxies', body: { target_id: 'identity' } },
  {
    path: '/mention-aliases/**',
    body: { 'member_profile_ids[]': 'identity' }
  },
  { path: '/identity-subscriptions/incoming/identity/{identity}' },
  { path: '/identity-subscriptions/incoming/wave/{wave}' },
  { path: '/identity-subscriptions/incoming/drop/{drop}' },
  {
    path: '/push-notifications/register',
    body: { profile_id: 'identity' }
  },
  {
    path: '/push-notifications/installations/revoke',
    body: { profile_id: 'identity' }
  }
];

const GROUP_RULES: readonly ChainIdInputRule[] = [
  {
    path: '/groups',
    query: { author_identity: 'identity' },
    body: under('group', GROUP_FILTER_BODY)
  },
  { path: '/groups/{group}/**' },
  {
    path: '/groups/preview-members',
    body: under('group', GROUP_FILTER_BODY)
  },
  { path: '/community-members/top', query: { group_id: 'group' } },
  {
    path: '/profile-preferences',
    body: { direct_message_group_id: 'group' }
  }
];

/** The acting or subject profile of artwork documentation, collect and market requests. */
const PROFILE_TOOL_RULES: readonly ChainIdInputRule[] = [
  {
    path: '/artwork-documentation/programs/*/contexts',
    query: { profile_id: 'identity' }
  },
  {
    path: '/artwork-documentation/works',
    body: { profile_id: 'identity', source_drop_id: 'drop' }
  },
  {
    path: '/artwork-documentation/works/*/contexts',
    body: { profile_id: 'identity' }
  },
  {
    path: '/artwork-documentation/contexts/*/grants',
    body: { subject_profile_id: 'identity' }
  },
  {
    path: '/artwork-documentation/contexts/*/profile-upgrades/**',
    body: { profile_id: 'identity' }
  },
  {
    path: '/artwork-documentation/contexts/*/source-links',
    body: { drop_id: 'drop' }
  },
  { path: '/collect/analyses', body: { profile_id: 'identity' } },
  { path: '/collect/offer-analyses', body: { profile_id: 'identity' } },
  { path: '/collect/plans', body: { 'goal.profile_id': 'identity' } },
  { path: '/collect/rules', body: { profile_id: 'identity' } },
  {
    path: '/collect/rules/*/prepare',
    body: { 'trade.profile_id': 'identity' }
  },
  { path: '/collect/tdh-daily-plans', body: { profile_id: 'identity' } },
  { path: '/collect/tdh-ranking', body: { profile_id: 'identity' } },
  { path: '/collect/tdh-scenarios', body: { profile_id: 'identity' } },
  { path: '/collect/tdh-target-plans', body: { profile_id: 'identity' } },
  { path: '/market/operations', body: { profile_id: 'identity' } }
];

/** Every place the API takes a chain object's id, by path family. */
export const CHAIN_ID_INPUT_RULES: readonly ChainIdInputRule[] = [
  ...WAVE_RULES,
  ...COMPETITION_RULES,
  ...DROP_RULES,
  ...IDENTITY_RULES,
  ...GROUP_RULES,
  ...PROFILE_TOOL_RULES
];
