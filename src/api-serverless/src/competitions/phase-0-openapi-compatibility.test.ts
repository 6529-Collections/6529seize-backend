import * as fs from 'node:fs';
import * as path from 'node:path';

const yaml = require('js-yaml') as {
  load(value: string): Record<string, unknown>;
};

type JsonObject = Record<string, any>;

// GET /drops/{dropId} was retired with these on 4 December 2026 and restored
// on 17 December because outside clients still call it; it is checked
// against its baseline contract again.
const RETIRED_DROP_GETS = new Map([
  ['/boosted-drops/', '/v2/boosted-drops'],
  ['/curated-profile-wave-drops', '/v2/curated-profile-wave-drops'],
  ['/drops/{dropId}/boosts', '/v2/drops/{id}/boosts']
]);

// xTDH is retired (December 2026). These four reads, which the web app no
// longer calls, stay in the spec, deprecated, and answer only 423
// XTDH_DISABLED. Their response schemas stay in the spec. The other xTDH
// reads are still served and still checked against their baseline contract.
const DISABLED_XTDH_GETS = new Set([
  '/xtdh/stats',
  '/xtdh/grants/{id}/tokens',
  '/xtdh/tokens/{contract}/{token}/contributors',
  '/xtdh/grantees'
]);

const SERVED_XTDH_GETS = [
  '/xtdh/stats/{identity}',
  '/xtdh/grants',
  '/xtdh/grants/{id}',
  '/xtdh/collections',
  '/xtdh/tokens'
];

const ACCEPTED_ADDITIVE_ENUM_EXTENSIONS: Readonly<Record<string, string[]>> = {
  // Native lifecycle causes are returned only when v2 clients explicitly set
  // include_competitions=true; default v1/v2 pages and unread counts stay legacy.
  // Collaboration and returned-credit notifications deliberately extend both inbox versions.
  'schema ApiNotificationCause.enum': [
    'SUBSCRIPTION_COVERAGE',
    // Explicit artist opt-in extends both inbox versions; existing causes stay unchanged.
    'ARTIST_ARTWORK_SUBMITTED',
    'COMPETITION_LIFECYCLE',
    'MEME_COLLABORATION',
    'VOTING_CREDITS_RETURNED',
    'E2EE_MESSAGE'
  ],
  'schema ApiProfileCmsPointerEvent.properties.event_type.enum': ['unpublish'],
  'schema ApiPushNotificationSettings.required': ['subscription_coverage'],
  // Distribution items have always carried is_missing_info (a stored column),
  // and ratings by rater their rater's consolidation_key.
  'schema DistributionNormalized.required': ['is_missing_info'],
  'schema ApiRatingWithProfileInfoAndLevel.required': ['consolidation_key'],
  // The explicitly configured Drop Forge alert shortcut extends existing groups.
  'schema ApiDropGroupMention.enum': ['DROPS_6529'],
  // Mention suggestions include the requested display level; existing response
  // fields and older clients remain compatible with this additive field.
  // They also gain the identity's chain_id (see the identity schemas below).
  'schema ApiWaveMentionSearchResult.required': ['level', 'chain_id'],
  // Settings responses gain the four-wallet consolidation policy; existing
  // fields are unchanged, so older clients keep working.
  'schema ApiSeizeSettings.required': ['consolidation'],
  // Waves, wave summaries and groups gain stays_on_site: a response field
  // added, so existing clients are unaffected. They and the groups a wave
  // shows then gain chain_id (null while not on the 6529 chain) the same way.
  'schema ApiWave.required': ['stays_on_site', 'chain_id'],
  'schema ApiWaveMin.required': ['stays_on_site', 'chain_id'],
  'schema ApiGroupFull.required': ['stays_on_site', 'chain_id'],
  'schema ApiGroup.required': ['chain_id'],
  // V2 wave overviews, the wave embedded in v2 drops, gain it the same way.
  'schema ApiWaveOverview.required': ['stays_on_site', 'chain_id'],
  // Identity objects gain chain_id, the identity's id on the 6529 chain: a
  // response field added, so existing clients are unaffected.
  'schema ApiIdentity.required': ['chain_id'],
  'schema ApiIdentityOverview.required': ['chain_id'],
  'schema ApiProfileMin.required': ['chain_id'],
  'schema ApiCommunityMemberMinimal.required': ['chain_id'],
  // Every NFT row has always carried edition_size_floor (an int column of the
  // nfts table); the spec now lists it.
  'schema ApiNft.required': ['edition_size_floor'],
  // Drops and reply previews gain chain_id, the entry's id on the 6529 chain
  // (null for a drop that isn't one): a response field added.
  'schema ApiDrop.required': ['chain_id'],
  'schema ApiDropV2.required': ['chain_id'],
  'schema ApiDropWithoutWave.required': ['chain_id'],
  'schema ApiReplyToDropV2.required': ['chain_id']
};

const ACCEPTED_NULLABLE_REFERENCE_EXTENSIONS = new Set([
  'schema ApiNotification.properties.related_identity',
  'schema ApiNotificationV2.properties.related_identity'
]);

const ACCEPTED_REMOVED_REQUIRED_FIELDS: Readonly<Record<string, string[]>> = {
  // Reply previews preserve authors without pictures by omitting optional pfp.
  'schema ApiReplyToDropAuthor.required': ['pfp'],
  // Wave metrics omit the caller's latest drop time when there is none.
  'schema ApiWaveMetrics.required': ['your_latest_drop_timestamp'],
  // The consolidated owner balance has never carried xTDH.
  'schema ApiOwnerBalance.required': ['xtdh', 'xtdh_rank'],
  'schema ApiSeizeSettings.required': [
    'all_drops_notifications_subscribers_limit'
  ],
  // NFT media rows: NextGen rows have never carried an id, and only The Memes,
  // gradients and Meme Lab rows carry animation_compact.
  'schema ApiNftMedia.required': ['id', 'animation_compact'],
  // Allowlist entries stored before the airdrop and allowlist counts were
  // recorded are served as stored, without them.
  'schema AllowlistNormalizedEntry.required': [
    'spots_airdrop',
    'spots_allowlist'
  ]
};

const ACCEPTED_REMOVED_SCHEMA_PROPERTIES = new Set([
  'schema ApiSeizeSettings.properties.all_drops_notifications_subscribers_limit'
]);

const ACCEPTED_REMOVED_RESPONSE_MAX_LENGTHS = new Set([
  'schema ApiDropPart.properties.content.maxLength',
  'schema ApiDropPartV2.properties.content.maxLength'
]);

const ACCEPTED_RELAXED_REQUIRED_FLAGS = new Set([
  'GET /v2/waves/{waveId}/search.parameters.query:term.required',
  'GET /identities.parameters.query:handle.required'
]);

// Consolidated activity value fields hold ETH amounts with decimals, as the
// wallet activity schemas already say.
const AGGREGATED_ACTIVITY_VALUE_FIELDS: Readonly<Record<string, string[]>> = {
  ApiAggregatedActivity: ['', '_memes', '_memelab', '_gradients', '_nextgen'],
  ApiAggregatedActivityMemes: ['']
};
const AGGREGATED_ACTIVITY_VALUE_CORRECTIONS: [string, unknown][] =
  Object.entries(AGGREGATED_ACTIVITY_VALUE_FIELDS).flatMap(
    ([schema, suffixes]) =>
      suffixes.flatMap((suffix) =>
        [
          'primary_purchases_value',
          'secondary_purchases_value',
          'sales_value'
        ].map((field): [string, unknown] => [
          `schema ${schema}.properties.${field}${suffix}`,
          { type: 'number', format: 'double' }
        ])
      )
  );

// The snapshot described these reads differently from what the API has always
// returned or accepted. Each value is the corrected contract, so any other
// change at these locations still fails.
const ACCEPTED_CONTRACT_CORRECTIONS: ReadonlyMap<string, unknown> = new Map<
  string,
  unknown
>([
  // /nft-link has always sent one link object; the spec's untyped `items`
  // read as a list.
  [
    'GET /nft-link.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiNftLinkResponse' }
  ],
  // GET /drops has always answered a limit above 20 with its default of 10;
  // it never refused one, so the spec no longer states a maximum. A limit of
  // 0 has always returned an empty list, so the minimum is 0.
  [
    'GET /drops.parameters.query:limit.schema',
    { type: 'integer', format: 'int64', minimum: 0 }
  ],
  // GET /groups has always refused a created_at_less_than that is not a
  // whole number (its Joi rule).
  [
    'GET /groups.parameters.query:created_at_less_than.schema',
    { type: 'integer', format: 'int64' }
  ],
  // GET /waves has always taken a limit up to 50 (its Joi rule).
  [
    'GET /waves.parameters.query:limit.schema',
    { type: 'integer', format: 'int64', minimum: 1, maximum: 50 }
  ],
  // GET /waves/{id}/drops has always served a missing limit as 50, and a
  // limit of 200 or more as 50 too, so 199 is the largest page it serves.
  [
    'GET /waves/{id}/drops.parameters.query:limit.schema',
    { type: 'integer', format: 'int64', minimum: 1, maximum: 199, default: 50 }
  ],
  // These responses were always one page object, never a list of pages.
  [
    'GET /nfts.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiNftsPage' }
  ],
  [
    'GET /transactions.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiTransactionPage' }
  ],
  [
    'GET /owners-balances.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiOwnerBalancePage' }
  ],
  [
    'GET /nft-owners.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiNftOwnerPage' }
  ],
  [
    'GET /nft-owners/consolidation/{consolidation_key}.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiNftOwnerPage' }
  ],
  [
    'GET /aggregated-activity.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiAggregatedActivityPage' }
  ],
  // Owner balance rows carry no TDH or ranks.
  [
    'schema ApiOwnerBalancePage.properties.data.items',
    { $ref: '#/components/schemas/ApiOwnerBalanceRow' }
  ],
  // Aggregated activity list rows carry the totals and the collector's
  // profile, not the per-collection breakdown or timestamps.
  [
    'schema ApiAggregatedActivityPage.properties.data.items',
    { $ref: '#/components/schemas/ApiAggregatedActivityRow' }
  ],
  // Consolidated metrics read sort, sort_direction, tdh_view, content and
  // collector in any letter case, and answer 400 for any other value.
  [
    'GET /tdh/consolidated_metrics.parameters.query:sort_direction.schema',
    { type: 'string', pattern: '^([Aa][Ss][Cc]|[Dd][Ee][Ss][Cc])$' }
  ],
  [
    'GET /tdh/consolidated_metrics.parameters.query:sort.schema',
    {
      type: 'string',
      pattern:
        '^([Ll][Ee][Vv][Ee][Ll]|[Bb][Aa][Ll][Aa][Nn][Cc][Ee]|[Uu][Nn][Ii][Qq][Uu][Ee]_[Mm][Ee][Mm][Ee][Ss]|[Mm][Ee][Mm][Ee][Ss]_[Cc][Aa][Rr][Dd][Ss]_[Ss][Ee][Tt][Ss]|[Tt][Dd][Hh]|[Bb][Oo][Oo][Ss][Tt][Ee][Dd]_[Tt][Dd][Hh]|[Dd][Aa][Yy]_[Cc][Hh][Aa][Nn][Gg][Ee])$'
    }
  ],
  [
    'GET /tdh/consolidated_metrics.parameters.query:tdh_view.schema',
    {
      type: 'string',
      pattern:
        '^([Bb][Oo][Oo][Ss][Tt][Ee][Dd]|[Uu][Nn][Bb][Oo][Oo][Ss][Tt][Ee][Dd])$'
    }
  ],
  [
    'GET /tdh/consolidated_metrics.parameters.query:content.schema',
    {
      type: 'string',
      pattern:
        '^([Mm][Ee][Mm][Ee][Ss]|[Gg][Rr][Aa][Dd][Ii][Ee][Nn][Tt]|[Mm][Ee][Mm][Ee][Ll][Aa][Bb]|[Nn][Ee][Xx][Tt][Gg][Ee][Nn])$'
    }
  ],
  [
    'GET /tdh/consolidated_metrics.parameters.query:collector.schema',
    {
      type: 'string',
      pattern:
        '^([Aa][Ll][Ll]|[Mm][Ee][Mm][Ee][Ss]|[Mm][Ee][Mm][Ee] [Ss][Zz][Nn] [Ss][Ee][Tt]|[Gg][Ee][Nn][Ee][Ss][Ii][Ss] [Ss][Ee][Tt]|[Gg][Rr][Aa][Dd][Ii][Ee][Nn][Tt]|[Mm][Ee][Mm][Ee][Ll][Aa][Bb]|[Nn][Ee][Xx][Tt][Gg][Ee][Nn])$'
    }
  ],
  // The activity list sets no page_size limit, reads sort, sort_direction,
  // content and collector in any letter case, and falls back to its default
  // (or no filter) for any other value instead of refusing it.
  [
    'GET /aggregated-activity.parameters.query:page_size.schema',
    { type: 'number', format: 'int64', minimum: 1 }
  ],
  [
    'GET /aggregated-activity.parameters.query:sort_direction.schema',
    { type: 'string' }
  ],
  ['GET /aggregated-activity.parameters.query:sort.schema', { type: 'string' }],
  [
    'GET /aggregated-activity.parameters.query:content.schema',
    { type: 'string' }
  ],
  [
    'GET /aggregated-activity.parameters.query:collector.schema',
    { type: 'string' }
  ],
  // Consolidated metrics send total_tdh as stored: a fraction, or null for
  // a collector with no TDH record.
  ['schema ApiConsolidatedTdhMetrics.properties.total_tdh.type', 'number'],
  ['schema ApiConsolidatedTdhMetrics.properties.total_tdh.format', 'double'],
  // Preserve every legacy prefix and add T- searches from the third character.
  [
    'GET /v2/waves/{waveId}/mention-search.parameters.query:handle.schema.pattern',
    '^(?:\\w{3,15}|[Tt]-\\w{1,13})$'
  ],
  // REP paths follow the Joi category alphabet, including internal hyphens.
  [
    'GET /profiles/{identity}/rep/categories/{category}/contributors.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/overview.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/ratings.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/recipients.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/givers.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/wave-overview.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/waves.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /rep/categories/{category}/wave-contributors.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  [
    'GET /waves/{id}/rep/categories/{category}/contributors.parameters.path:category.schema.pattern',
    '^[\\p{L}\\p{N}?!,.\\x27() ][\\p{L}\\p{N}?!,.\\x27() -]{0,99}$'
  ],
  // The two ratings-by-rater lists never refuse a query value: order and
  // order_by fall back to descending and last_modified, a page below 1 reads
  // the first page, and page_size has no upper limit (wave 4 PR C, the spec
  // follows the code).
  [
    'GET /profiles/{identity}/cic/ratings/by-rater.parameters.query:page.schema',
    { type: 'number' }
  ],
  [
    'GET /profiles/{identity}/cic/ratings/by-rater.parameters.query:page_size.schema',
    { type: 'number' }
  ],
  [
    'GET /profiles/{identity}/cic/ratings/by-rater.parameters.query:order.schema',
    { type: 'string' }
  ],
  [
    'GET /profiles/{identity}/cic/ratings/by-rater.parameters.query:order_by.schema',
    { type: 'string' }
  ],
  [
    'GET /profiles/{identity}/rep/ratings/by-rater.parameters.query:page.schema',
    { type: 'number' }
  ],
  [
    'GET /profiles/{identity}/rep/ratings/by-rater.parameters.query:page_size.schema',
    { type: 'number' }
  ],
  [
    'GET /profiles/{identity}/rep/ratings/by-rater.parameters.query:order.schema',
    { type: 'string' }
  ],
  [
    'GET /profiles/{identity}/rep/ratings/by-rater.parameters.query:order_by.schema',
    { type: 'string' }
  ],
  // Transactions pages hold at most 50 rows and accept the mints filter.
  ['GET /transactions.parameters.query:page_size.schema.maximum', 50],
  [
    'GET /transactions.parameters.query:filter.schema.enum',
    ['sales', 'purchases', 'transfers', 'airdrops', 'mints', 'burns']
  ],
  // The waves list has always read these values in any letter case.
  [
    'GET /v2/waves.parameters.query:view.schema',
    {
      type: 'string',
      pattern:
        '^([Ss][Ee][Aa][Rr][Cc][Hh]|[Oo][Vv][Ee][Rr][Vv][Ii][Ee][Ww]|[Hh][Oo][Tt]|[Ff][Aa][Vv][Oo][Uu][Rr][Ii][Tt][Ee][Ss])$'
    }
  ],
  [
    'GET /v2/waves.parameters.query:overview_type.schema',
    {
      type: 'string',
      pattern:
        '^([Mm][Oo][Ss][Tt]_[Ss][Uu][Bb][Ss][Cc][Rr][Ii][Bb][Ee][Dd]|[Rr][Ee][Cc][Ee][Nn][Tt][Ll][Yy]_[Dd][Rr][Oo][Pp][Pp][Ee][Dd]_[Tt][Oo]|[Ss][Cc][Oo][Rr][Ee][Dd]_[Rr][Ee][Cc][Ee][Nn][Tt][Ll][Yy]_[Dd][Rr][Oo][Pp][Pp][Ee][Dd]_[Tt][Oo])$'
    }
  ],
  [
    'GET /v2/waves.parameters.query:pinned.schema',
    {
      type: 'string',
      pattern:
        '^(|[Pp][Ii][Nn][Nn][Ee][Dd]|[Nn][Oo][Tt]_[Pp][Ii][Nn][Nn][Ee][Dd])$'
    }
  ],
  [
    'GET /v2/waves.parameters.query:score_sort.schema',
    {
      type: 'string',
      pattern:
        '^([Bb][Aa][Ll][Aa][Nn][Cc][Ee][Dd]|[Qq][Uu][Aa][Ll][Ii][Tt][Yy]|[Hh][Oo][Tt][Nn][Ee][Ss][Ss]|[Rr][Ee][Pp])$'
    }
  ],
  [
    'GET /v2/waves.parameters.query:visibility_tier.schema',
    {
      type: 'string',
      pattern:
        '^([Tt][Rr][Uu][Ss][Tt][Ee][Dd]_[Vv][Ii][Ss][Ii][Bb][Ll][Ee]|[Ee][Xx][Pp][Ll][Oo][Rr][Aa][Tt][Ii][Oo][Nn]_[Nn][Ee][Uu][Tt][Rr][Aa][Ll]|[Dd][Ee][Mm][Oo][Tt][Ee][Dd]|[Ss][Uu][Pp][Pp][Rr][Ee][Ss][Ss][Ee][Dd])$'
    }
  ],
  // Owner pages have never capped page_size.
  [
    'GET /owners-balances.parameters.query:page_size.schema',
    { type: 'number', format: 'int64', minimum: 1, default: 50 }
  ],
  // The owner balances list has always read asc or desc in any letter case.
  [
    'GET /owners-balances.parameters.query:sort_direction.schema',
    { type: 'string', pattern: '^([Aa][Ss][Cc]|[Dd][Ee][Ss][Cc])$' }
  ],
  [
    'GET /nft-owners.parameters.query:page_size.schema',
    { type: 'number', format: 'int64', minimum: 1, default: 50 }
  ],
  [
    'GET /nft-owners/consolidation/{consolidation_key}.parameters.query:page_size.schema',
    { type: 'number', format: 'int64', minimum: 1, default: 50 }
  ],
  // The community member list has always accepted up to 2000 per page.
  [
    'GET /community-members/top.parameters.query:page_size.schema.maximum',
    2000
  ],
  // Memes mint stats pages have always accepted up to 2000 rows.
  ['GET /memes-mint-stats.parameters.query:page_size.schema.maximum', 2000],
  // A TDH edition's hodl rate has always been a decimal.
  [
    'schema ApiTdhEdition.properties.hodl_rate',
    { type: 'number', format: 'double' }
  ],
  // NFT owner pages sort by asc or desc in any letter case, and anything else
  // sorts descending; the consolidation route has never read sort_direction.
  [
    'GET /nft-owners.parameters.query:sort_direction.schema',
    { type: 'string', pattern: '^([Aa][Ss][Cc]|[Dd][Ee][Ss][Cc])$' }
  ],
  [
    'GET /nft-owners/consolidation/{consolidation_key}.parameters.query:sort_direction.schema',
    { type: 'string' }
  ],
  // Identity subscription lists answer with one page, never an array of pages.
  [
    'GET /identity-subscriptions/outgoing/{target_type}.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiOutgoingIdentitySubscriptionsPage' }
  ],
  [
    'GET /identity-subscriptions/incoming/{target_type}/{target_id}.responses.200.content.application/json.schema',
    { $ref: '#/components/schemas/ApiIncomingIdentitySubscriptionsPage' }
  ],
  // Meme Card rows from /memes_extended_data have never carried
  // has_distribution and have always served metadata as JSON text.
  [
    'schema ApiMemesExtendedData.allOf',
    [{ $ref: '#/components/schemas/ApiMemesExtendedDataNft' }]
  ],
  // The uploads date filter has always taken YYYYMMDD; a date-time is a 400.
  [
    'GET /uploads.parameters.query:date.schema',
    { type: 'string', pattern: '\\d{8}', example: '20240101' }
  ],
  [
    'GET /consolidated_uploads.parameters.query:date.schema',
    { type: 'string', pattern: '\\d{8}', example: '20240101' }
  ],
  // int62 and int65 were typos for int64; the values were always 64-bit.
  ['schema ApiIdentity.properties.cic.format', 'int64'],
  ['schema ApiIdentity.properties.rep.format', 'int64'],
  ['schema ApiIdentity.properties.level.format', 'int64'],
  ['schema ApiWaveDecision.properties.decision_time.format', 'int64'],
  ['schema ApiWaveDecisionV2.properties.decision_time.format', 'int64'],
  // TDH and xTDH rates come from double columns and are served as decimals.
  ['schema ApiIdentity.properties.tdh_rate.format', 'double'],
  ['schema ApiIdentity.properties.xtdh_rate.format', 'double'],
  ['schema ApiProfileMin.properties.tdh_rate.format', 'double'],
  ['schema ApiProfileMin.properties.xtdh_rate.format', 'double'],
  // NFT rows carry has_distribution as 1 or 0 from a SQL CASE, never a boolean.
  ['schema ApiNft.properties.has_distribution.type', 'integer'],
  // NFT media ids are integers for The Memes, gradients and Meme Lab and
  // strings for ReMemes, so the field stays untyped, as in ApiNftHistoryChange.
  [
    'schema ApiNftMedia.properties.id',
    {
      description:
        'The token id. An integer for The Memes, gradients and Meme Lab, a string for ReMemes, and absent for NextGen.'
    }
  ],
  // Upload dates have always been YYYYMMDD text, never date-times.
  [
    'schema ApiUploadItem.properties.date',
    {
      type: 'string',
      pattern: '^[0-9]{8}$',
      description: "The upload's date as YYYYMMDD text, such as 20261209"
    }
  ],
  // Available rating credit required `credit`, a property the schema never
  // defined; the route has always sent the three credits it lists.
  [
    'schema ApiAvailableRatingCredit.required',
    ['cic_credit', 'rep_credit', 'wave_rep_credit']
  ],
  // V1 decisions have always served each award as stored, with null in the
  // fields that do not apply; that shape has its own schema, and the shared
  // ApiWaveDecisionAward stays as V2 decisions and drops serve it.
  [
    'schema ApiWaveDecisionWinner.properties.awards.items',
    { $ref: '#/components/schemas/ApiWaveDecisionWinnerAward' }
  ],
  // A wave voter's average_vote has always been avg(votes), which need not be
  // a whole number.
  [
    'schema ApiWaveVoter.properties.average_vote',
    {
      type: 'number',
      format: 'double',
      description:
        "The mean of the voter's non-zero votes in scope, which need not be a whole number."
    }
  ],
  ...AGGREGATED_ACTIVITY_VALUE_CORRECTIONS,
  // NextGen token ids come from a BIGINT column and have always been sent as
  // strings; The Memes and gradients keep the shared integer-id schemas.
  [
    'schema ApiConsolidatedTdh.properties.nextgen.items',
    { $ref: '#/components/schemas/ApiNextgenTokenTdh' }
  ],
  [
    'schema ApiConsolidatedTdh.properties.nextgen_ranks.items',
    { $ref: '#/components/schemas/ApiNextgenTokenTdhRank' }
  ],
  // Published CMS packages have always served these three stored JSON columns
  // as their JSON text.
  [
    'schema ApiCmsPublishedPackage.properties.package_json',
    {
      type: 'string',
      description:
        'Full portable CMS package, as the JSON text it is stored as. The publish request sends it as an object (ApiCmsPublishPackageRequest.package_json).'
    }
  ],
  [
    'schema ApiCmsPublishedPackage.properties.storage',
    {
      type: 'string',
      description:
        'The storage locations, as the JSON text they are stored as. The publish request sends them as an array (ApiCmsPublishPackageRequest.storage).'
    }
  ],
  [
    'schema ApiCmsPublishedPackage.properties.signature',
    {
      type: 'string',
      description:
        'The signature envelope, as the JSON text it is stored as. The publish request sends it as an object (ApiCmsPublishPackageRequest.signature).'
    }
  ]
]);

// The handler has always read these query parameters under other names.
const ACCEPTED_RENAMED_PARAMETERS: ReadonlyMap<string, string> = new Map([
  ['GET /transactions.parameters.query:wallets', 'wallet'],
  ['GET /transactions.parameters.query:nfts', 'id']
]);

const fixtureRoot = path.resolve(
  __dirname,
  '../../../competitions/contract-fixtures/phase-0'
);

function readJson(file: string): JsonObject {
  return JSON.parse(fs.readFileSync(path.join(fixtureRoot, file), 'utf8'));
}

function semanticObject(value: unknown): JsonObject {
  expect(value).not.toBeNull();
  expect(typeof value).toBe('object');
  return value as JsonObject;
}

function assertSchemaCompatible(
  baseline: unknown,
  current: unknown,
  location: string
): void {
  if (ACCEPTED_CONTRACT_CORRECTIONS.has(location)) {
    expect(current).toEqual(ACCEPTED_CONTRACT_CORRECTIONS.get(location));
    return;
  }
  if (Array.isArray(baseline)) {
    expect(Array.isArray(current)).toBe(true);
    const acceptedAdditions = ACCEPTED_ADDITIVE_ENUM_EXTENSIONS[location] ?? [];
    const acceptedRemovals = new Set(
      ACCEPTED_REMOVED_REQUIRED_FIELDS[location] ?? []
    );
    expect(current).toEqual([
      ...baseline.filter((value) => !acceptedRemovals.has(value)),
      ...acceptedAdditions
    ]);
    return;
  }
  if (baseline === null || typeof baseline !== 'object') {
    if (
      baseline === true &&
      current === false &&
      ACCEPTED_RELAXED_REQUIRED_FLAGS.has(location)
    ) {
      return;
    }
    expect(current).toEqual(baseline);
    return;
  }
  const baselineObject = baseline as JsonObject;
  const currentObject = semanticObject(current);
  if (
    ACCEPTED_NULLABLE_REFERENCE_EXTENSIONS.has(location) &&
    typeof baselineObject.$ref === 'string'
  ) {
    expect(currentObject).toEqual({
      allOf: [{ $ref: baselineObject.$ref }],
      nullable: true
    });
    return;
  }
  for (const [key, baselineValue] of Object.entries(baselineObject)) {
    if (['description', 'example', 'examples', 'title'].includes(key)) continue;
    if (
      key === 'maxLength' &&
      ACCEPTED_REMOVED_RESPONSE_MAX_LENGTHS.has(`${location}.${key}`) &&
      !(key in currentObject)
    ) {
      continue;
    }
    expect(currentObject).toHaveProperty(key);
    if (key === 'properties') {
      const currentProperties = semanticObject(currentObject[key]);
      for (const [property, schema] of Object.entries(
        baselineValue as JsonObject
      )) {
        const propertyLocation = `${location}.properties.${property}`;
        if (ACCEPTED_REMOVED_SCHEMA_PROPERTIES.has(propertyLocation)) {
          expect(currentProperties).not.toHaveProperty(property);
          continue;
        }
        expect(currentProperties).toHaveProperty(property);
        assertSchemaCompatible(
          schema,
          currentProperties[property],
          propertyLocation
        );
      }
      continue;
    }
    assertSchemaCompatible(
      baselineValue,
      currentObject[key],
      `${location}.${key}`
    );
  }
}

function parameterKey(parameter: JsonObject): string {
  return `${parameter.in}:${parameter.name}`;
}

function assertOperationCompatible(
  baseline: JsonObject,
  current: JsonObject,
  location: string
): void {
  expect(current.operationId).toBe(baseline.operationId);
  if ('security' in baseline)
    expect(current.security).toEqual(baseline.security);

  const currentParameters = new Map(
    (current.parameters ?? []).map((parameter: JsonObject) => [
      parameterKey(parameter),
      parameter
    ])
  );
  for (const parameter of baseline.parameters ?? []) {
    const key = parameterKey(parameter);
    const parameterLocation = `${location}.parameters.${key}`;
    const renamed = ACCEPTED_RENAMED_PARAMETERS.get(parameterLocation);
    if (renamed !== undefined) {
      expect(currentParameters.has(key)).toBe(false);
      const renamedParameter = { ...parameter, name: renamed };
      const currentParameter = currentParameters.get(
        parameterKey(renamedParameter)
      );
      expect(currentParameter).toBeDefined();
      assertSchemaCompatible(
        renamedParameter,
        currentParameter,
        parameterLocation
      );
      continue;
    }
    const currentParameter = currentParameters.get(key);
    expect(currentParameter).toBeDefined();
    assertSchemaCompatible(parameter, currentParameter, parameterLocation);
  }

  for (const [status, response] of Object.entries(baseline.responses ?? {})) {
    expect(current.responses).toHaveProperty(status);
    assertSchemaCompatible(
      response,
      current.responses[status],
      `${location}.responses.${status}`
    );
  }
}

function pathParameterKeys(operation: JsonObject): string[] {
  return (operation.parameters ?? [])
    .filter((parameter: JsonObject) => parameter.in === 'path')
    .map(parameterKey);
}

function assertDisabledXTdhGet(baseline: JsonObject, current: JsonObject) {
  expect(current.operationId).toBe(baseline.operationId);
  expect(current.deprecated).toBe(true);
  expect(pathParameterKeys(current)).toEqual(pathParameterKeys(baseline));
  expect(Object.keys(current.responses)).toEqual(['423']);
  expect(current.responses['423'].content).toEqual({
    'application/json': {
      schema: { $ref: '#/components/schemas/ApiXTdhDisabledError' }
    }
  });
}

describe('Phase 0 permanent OpenAPI GET compatibility', () => {
  const baseline = readJson('public-get-openapi-snapshot.json');
  const current = yaml.load(
    fs.readFileSync(path.resolve(__dirname, '../../openapi.yaml'), 'utf8')
  ) as JsonObject;

  it('uses the same handle prefix schema for draft and existing waves', () => {
    const handleSchema = (route: string) =>
      current.paths[route].get.parameters.find(
        (param: JsonObject) => param.in === 'query' && param.name === 'handle'
      ).schema;
    expect(handleSchema('/v2/waves/mention-search')).toEqual(
      handleSchema('/v2/waves/{waveId}/mention-search')
    );
  });

  it('retains the accepted global authentication default', () => {
    expect(current.security).toEqual(baseline.security);
  });

  it('checks each baseline GET against its contract or its explicit V2 replacement', () => {
    let operationCount = 0;
    for (const [route, pathItem] of Object.entries(
      baseline.paths as JsonObject
    )) {
      const baselineGet = (pathItem as JsonObject).get;
      if (!baselineGet) continue;
      operationCount++;
      const currentGet = current.paths?.[route]?.get;
      const replacement = RETIRED_DROP_GETS.get(route);
      if (replacement) {
        expect(currentGet).toBeUndefined();
        expect(current.paths[replacement]?.get).toBeDefined();
        continue;
      }
      expect(currentGet).toBeDefined();
      if (DISABLED_XTDH_GETS.has(route)) {
        assertDisabledXTdhGet(baselineGet, currentGet);
        continue;
      }
      assertOperationCompatible(baselineGet, currentGet, `GET ${route}`);
    }
    expect(operationCount).toBe(baseline.baseline.operation_count);
    expect(operationCount).toBe(183);
  });

  it('keeps the restored drop read deprecated in favour of the V2 read', () => {
    expect(current.paths['/drops/{dropId}'].get.deprecated).toBe(true);
    expect(current.paths['/v2/drops/{id}'].get).toBeDefined();
  });

  it('keeps every disabled xTDH read in the accepted snapshot', () => {
    for (const route of Array.from(DISABLED_XTDH_GETS)) {
      expect(baseline.paths[route]?.get).toBeDefined();
    }
  });

  it('marks the xTDH reads still served as deprecated', () => {
    for (const route of SERVED_XTDH_GETS) {
      const currentGet = current.paths[route].get;
      expect(currentGet.deprecated).toBe(true);
      expect(currentGet.responses).toHaveProperty('200');
    }
  });

  it('preserves the unversioned drop and boost writes', () => {
    expect(current.paths['/drops'].post.operationId).toBe('createDrop');
    expect(current.paths['/drops/{dropId}'].post.operationId).toBe(
      'updateDropById'
    );
    expect(current.paths['/drops/{dropId}'].delete.operationId).toBe(
      'deleteDropById'
    );
    expect(current.paths['/drops/{dropId}/boosts'].post.operationId).toBe(
      'boostDrop'
    );
    expect(current.paths['/drops/{dropId}/boosts'].delete.operationId).toBe(
      'deleteDropBoost'
    );
  });

  it('retains the unread count contract in the extended DM unread snapshot', () => {
    const baselineCountSchema =
      baseline.components.schemas.ApiDmDropsUnreadCount;
    const currentSnapshotSchema =
      current.components.schemas.ApiDmUnreadSnapshot;
    expect(currentSnapshotSchema.required).toContain('count');
    assertSchemaCompatible(
      baselineCountSchema.properties.count,
      currentSnapshotSchema.properties.count,
      'accepted DM unread snapshot extension.properties.count'
    );
  });

  it('retains every schema reachable from the accepted snapshot', () => {
    const baselineSchemas = baseline.components.schemas as JsonObject;
    const currentSchemas = current.components.schemas as JsonObject;
    for (const [name, schema] of Object.entries(baselineSchemas)) {
      expect(currentSchemas).toHaveProperty(name);
      assertSchemaCompatible(schema, currentSchemas[name], `schema ${name}`);
    }
  });

  it('keeps ApiMemesExtendedDataNft in step with ApiNft', () => {
    const { ApiNft: nft, ApiMemesExtendedDataNft: memeNft } =
      current.components.schemas;
    const {
      has_distribution: _hasDistribution,
      metadata: _metadata,
      ...sharedProperties
    } = nft.properties;
    const { metadata, ...memeSharedProperties } = memeNft.properties;
    expect(memeNft.type).toEqual(nft.type);
    expect(memeNft.required).toEqual(
      nft.required.filter((field: string) => field !== 'has_distribution')
    );
    expect(memeSharedProperties).toEqual(sharedProperties);
    expect(metadata.type).toEqual('string');
  });

  it('declares an integer display level on mention search results', () => {
    const mentionSchema = current.components.schemas.ApiWaveMentionSearchResult;
    expect(mentionSchema.required).toContain('level');
    expect(mentionSchema.properties.level).toEqual({
      type: 'integer',
      format: 'int64'
    });
  });
});
