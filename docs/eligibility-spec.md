# Group Eligibility Rule Specification

```yaml
spec_version: 3
status: normative
scope: user-group (community-group) membership / eligibility evaluation
```

This document is the versioned rule specification for deciding whether an
identity (profile) is **eligible for** (equivalently: **a member of**) a user
group. It is the conformance contract for every implementation of the rules,
current and future:

- the **in-memory engine**: `UserGroupsService.whichOfGivenGroupsIsUserEligibleFor`
  (`src/api-serverless/src/community-members/user-groups.service.ts`) driven by
  the predicates in `src/groups/user-group-predicates.ts`;
- the **set-based SQL engine**: `UserGroupsService.getSqlAndParams` (and helpers
  `getGeneralPart`, `getRepPart`, `getCicPart`, `getTypeOfNftPart`,
  `getBeneficiaryOwnersPart`, `getInclusionExclusionPart` in the same file),
  which generates a member-set query per group;
- possible future implementations, including
  decentralized client nodes evaluating the same rule set as a protocol
  artifact.

Both production implementations must agree with this normative behavior. The
conformance harness (`src/tests/eligibility-conformance/`) runs the same golden
vectors through the in-memory and set-based SQL engines. Version 2 resolves
the nine differences recorded in version 1; their history is retained in
[§12](#12-resolved-version-1-divergences).

## Table of contents

1. [Evaluation model](#1-evaluation-model)
2. [Group rule fields](#2-group-rule-fields)
3. [TDH bounds](#3-tdh-bounds)
4. [Level bounds](#4-level-bounds)
5. [Rep bounds](#5-rep-bounds)
6. [CIC bounds](#6-cic-bounds)
7. [NFT ownership](#7-nft-ownership)
8. [Grant beneficiary](#8-grant-beneficiary)
9. [Explicit identity lists](#9-explicit-identity-lists)
10. [Visibility and privacy](#10-visibility-and-privacy)
11. [Determinism rules](#11-determinism-rules)
12. [Resolved version-1 divergences](#12-resolved-version-1-divergences)
13. [Current-consumer conformance and rollout](#13-current-consumer-conformance-and-rollout)
14. [Changelog](#14-changelog)

---

## 1. Evaluation model

Eligibility is a **pure function** of two inputs:

1. the **group rule** — one row of `community_groups`
   (`UserGroupEntity`, `src/entities/IUserGroup.ts`), and
2. the **profile state** — the facts about one identity at evaluation time:
   - identity metrics: `identities.tdh`, `identities.xtdh`,
     `identities.level_raw`, `identities.rep`, `identities.cic`
     (`src/entities/IIdentity.ts`);
   - ratings rows involving the profile (`ratings` table,
     `src/entities/IRating.ts`);
   - NFT ownership of the profile's consolidated wallets (`nft_owners` joined
     through `address_consolidation_key` on `identities.consolidation_key`);
   - external-collection token ownership (`external_indexed_ownership_721`,
     also consolidation-resolved) together with xTDH grant definitions
     (`xtdh_grants`, `xtdh_grant_tokens`);
   - explicit list memberships (`profile_groups` rows keyed by
     `profile_group_id`).

The result for a set of groups is the subset of group ids the profile is
eligible for. There is no ordering requirement: results are a **set**.

### 1.1 Top-level algorithm

Normative order of evaluation, per
`whichOfGivenGroupsIsUserEligibleFor` and
`eliminateBannedGroupsAndGroupRestByInByIdentityAndNeedsAdditionalCheck`:

1. **Candidate filter**: only groups with `visible = 1` are candidates at all
   (see [§10](#10-visibility-and-privacy)).
2. **Ban (exclusion) precedence**: if the profile is in the group's exclusion
   list (`profile_groups.profile_group_id = group.excluded_profile_group_id`),
   the group is removed from consideration. **Exclusion overrides everything**,
   including presence in the inclusion list and criteria matches.
3. **Identity-membership shortcut**: if the (non-banned) profile is in the
   group's inclusion list (`profile_groups.profile_group_id` equals
   `group.profile_group_id`), it is eligible **regardless of any criteria** on
   the group. Criteria are never evaluated for such a profile. (Verified: the
   shortcut set is appended to the result unconditionally and those groups are
   excluded from the criteria pipeline.)
4. **Criteria evaluation**: the remaining non-banned groups that carry at least
   one non-identity condition (`hasGroupGotAnyNonIdentityConditions`: any of
   the owns-flags, `tdh_min/max`, `level_min/max`, `rep_min/max`, `cic_min/max`,
   `cic_user`, `rep_user`, `rep_category`, `is_beneficiary_of_grant_id`) are
   evaluated. **All configured criteria must pass (logical AND)** across
   [§3](#3-tdh-bounds)–[§8](#8-grant-beneficiary).
5. **Exclusion-only groups**: a non-banned group with **no inclusion list, no
   criteria, but an exclusion list** admits everyone who is not excluded
   (`groupsWhereUserIsInJustByMissingExclusion`). See [§9.3](#93-exclusion-only-groups).
6. A group with **no criteria, no inclusion list and no exclusion list**
   matches nobody.

### 1.2 Bounds primitive

All numeric window checks reduce to `isRatingOutOfBounds`
(`src/groups/user-group-predicates.ts`):

```text
inBounds(min, max, real) := (min = null ∨ real ≥ min) ∧ (max = null ∨ real ≤ max)
```

with one modifier, `minMaxNullMeansNonZeroRequired`:

- **true** (used for all _granular_ rating checks: by-user rep/cic,
  by-category rep, by-user+category rep, total-sent rep/cic): when `min` and
  `max` are **both null**, the real value must be **non-zero**. That is,
  configuring a rep/cic filter with a user and/or category but no bounds means
  "has non-zero total on that axis".
- **false** (used for profile-level metrics: tdh, level, total-received rep and
  cic): both-null bounds are unbounded (always pass).

Bounds are inclusive on both ends.

## 2. Group rule fields

The full rule field set of `UserGroupEntity` (`community_groups` table):

| Field                                                                                                                            | Type                                              | Meaning                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------- |
| `tdh_min`, `tdh_max`                                                                                                             | bigint, nullable                                  | TDH window ([§3](#3-tdh-bounds))                                                 |
| `tdh_inclusion_strategy`                                                                                                         | `TDH \| XTDH \| BOTH`, default `TDH`              | which TDH metric ([§3](#3-tdh-bounds))                                           |
| `level_min`, `level_max`                                                                                                         | bigint, nullable                                  | **level numbers**, not raw scores ([§4](#4-level-bounds))                        |
| `rep_min`, `rep_max`                                                                                                             | bigint, nullable                                  | rep window ([§5](#5-rep-bounds))                                                 |
| `rep_user`                                                                                                                       | profile id, nullable                              | rep counterparty filter ([§5.2](#52-by-user-by-category-by-usercategory))        |
| `rep_category`                                                                                                                   | string, nullable                                  | rep category filter ([§5.2](#52-by-user-by-category-by-usercategory))            |
| `rep_direction`                                                                                                                  | `RECEIVED \| SENT`, nullable (default `RECEIVED`) | rep direction                                                                    |
| `cic_min`, `cic_max`                                                                                                             | bigint, nullable                                  | cic window ([§6](#6-cic-bounds))                                                 |
| `cic_user`                                                                                                                       | profile id, nullable                              | cic counterparty filter                                                          |
| `cic_direction`                                                                                                                  | `RECEIVED \| SENT`, nullable (default `RECEIVED`) | cic direction                                                                    |
| `owns_meme`, `owns_gradient`, `owns_lab`, `owns_nextgen`                                                                         | bool, nullable                                    | per-collection ownership flags ([§7](#7-nft-ownership))                          |
| `owns_meme_tokens`, `owns_gradient_tokens`, `owns_lab_tokens`, `owns_nextgen_tokens`                                             | JSON string array, nullable                       | required token-id lists ([§7](#7-nft-ownership))                                 |
| `owns_meme_tokens_match_mode`, `owns_gradient_tokens_match_mode`, `owns_lab_tokens_match_mode`, `owns_nextgen_tokens_match_mode` | `ANY_TOKEN \| ALL_TOKENS`, default `ALL_TOKENS`   | token-list match mode ([§7.2](#72-token-lists-and-match-modes))                  |
| `is_beneficiary_of_grant_id`                                                                                                     | grant id, nullable                                | xTDH grant beneficiary criterion ([§8](#8-grant-beneficiary))                    |
| `is_beneficiary_of_grant_match_mode`                                                                                             | `ANY_TOKEN \| ALL_TOKENS`, default `ANY_TOKEN`    | grant match mode ([§8](#8-grant-beneficiary))                                    |
| `profile_group_id`                                                                                                               | list id, nullable                                 | inclusion list ([§9](#9-explicit-identity-lists))                                |
| `excluded_profile_group_id`                                                                                                      | list id, nullable                                 | exclusion list ([§9](#9-explicit-identity-lists))                                |
| `visible`                                                                                                                        | bool                                              | candidate gate ([§10](#10-visibility-and-privacy))                               |
| `is_private`                                                                                                                     | bool                                              | access control only, not an eligibility rule ([§10](#10-visibility-and-privacy)) |

A null bound means "unbounded on that side" (subject to §1.2's non-zero
modifier where applicable).

## 3. TDH bounds

Sources: `isProfileTdhOutOfGroupsBounds` + `getTdhMetricFromProfile`
(in-memory); `getGeneralPart` + `getIdentitySideTdhPart` (SQL).

The compared metric depends on `tdh_inclusion_strategy`:

| Strategy | In-memory metric (`getTdhMetricFromProfile`) | SQL expression          |
| -------- | -------------------------------------------- | ----------------------- |
| `TDH`    | `identities.tdh` (already an integer column) | `i.tdh`                 |
| `XTDH`   | `floor(identities.xtdh)`                     | `floor(i.xtdh)`         |
| `BOTH`   | `floor(identities.tdh + identities.xtdh)`    | `floor(i.tdh + i.xtdh)` |

Rule: profile passes iff `inBounds(tdh_min, tdh_max, metric)` with
`minMaxNullMeansNonZeroRequired = false`. `tdh = 0` therefore passes
`tdh_min = 0`.

**Integer-only comparison is a spec-level rule**: `identities.xtdh` is a
`double`, but any xTDH contribution to the eligibility metric **floors to an
integer** before comparison. Group bounds are integers (bigint columns).
Conforming implementations MUST compare integers only; no fractional TDH may
influence eligibility.

## 4. Level bounds

`level_min` / `level_max` store **LEVEL NUMBERS**, not raw scores. The API
accepts bounds from -100 up to 2^53 - 1; derived profile levels start at 0
and have no cap at 100.
Levels are derived from `identities.level_raw` in
`src/profiles/profile-level.ts`. Up to level 100 they follow a fixed table.
Above it, each level's border is the previous border plus a 25th of it,
rounded down (101 → 26,000,000, 102 → 27,040,000, 150 → 177,667,015,
200 → 1,262,623,144). `getLevelFromScore(score)` returns the highest level
whose border is ≤ score; scores below 25 (including negative scores) are
level 0. `getLevelComponentsBorderByLevel(level)` returns that level's lower
border (level 0 → 0, 1 → 25, 2 → 50, 3 → 100, 4 → 250, …; inputs < 0 return
themselves).

JS numbers hold scores exactly only as safe integers (up to 2^53 - 1,
`Number.MAX_SAFE_INTEGER`). Level 602 has the last border that is a safe
integer (8,885,382,734,061,690). `getLevelFromScore` reads every larger
score as 602, and `getLevelComponentsBorderByLevel` returns
`Number.MAX_SAFE_INTEGER` for levels 603 and up. No identity's score comes
near these values.

The two engines approach the same rule differently:

- **In-memory** (`whichOfGivenGroupsIsUserEligibleFor` →
  `isProfileLevelOutOfGroupsBounds`): derives
  `level = getLevelFromScore(identities.level_raw)` and requires
  `inBounds(level_min, level_max, level)` — a comparison **between level
  numbers**.
- **SQL** (`getSqlAndParams` → `getGeneralPart`): compares the raw score to
  `i.level_raw >= border(level_min)` only when `level_min > 0`, and
  `i.level_raw < border(level_max + 1)` when `0 ≤ level_max < 602`. A
  minimum of zero needs no raw-score predicate: negative raw scores are
  level zero too. No level is above 602 (`LAST_SAFE_LEVEL`), so a
  `level_max` of 602 or more needs no predicate either, and a `level_min`
  above 602 makes the criteria branch empty. The two engines then agree for
  every bound and every score, including scores past 2^53 - 1.

While levels ended at 100, a `level_max` of 100 or more admitted everyone at
the top and a `level_min` above 100 admitted nobody. Saved groups keep their
bounds as stored, and they now read as the 6529 chain reads the same bounds,
since levels above 100 are the chain's rule too: a `level_max` of 100 leaves
out profiles at level 101 and above, and a `level_min` of 150 admits profiles
at level 150 and above. The API accepted no bound above 100 before; groups
made on the chain, which the waves chain mirror writes, can have one.

For positive `level_min`, `level ≥ N ⟺ level_raw ≥ border(N)`. This equivalence
**does not hold at zero**. Keep the supplied bounds on the rule and translate
them only while building SQL predicates, so an explicit minimum zero or any
explicit maximum still activates the criteria branch (including its union with
an inclusion list).
An absent criterion must not turn an empty group or a pure inclusion list into
an unrestricted group. The optimized online-recipient path follows the same
rule and admits negative raw scores for a minimum-zero-only group.

For `level_max`, level N spans `[border(N), border(N+1))`; the exclusive next
border therefore encodes `level ≤ N` exactly.

`minMaxNullMeansNonZeroRequired = false`: a level-0 profile passes
`level_min = 0`.

Zero-valued level bounds are real bounds. `level_min = 0` is vacuous and
`level_max = 0` admits only level-0 profiles. A negative minimum is also
vacuous; a negative maximum makes the criteria branch empty. Explicit inclusion
can still admit a profile, and exclusion still overrides inclusion.

## 5. Rep bounds

Rep criteria come in five shapes, selected by which of `rep_user` /
`rep_category` are set and by `rep_direction`
(default **`RECEIVED`** via `getUserGroupDirectionOrDefault`).

Only rows with `ratings.matter = 'REP'` count. **`WAVE_REP` is excluded**: the
in-memory predicates filter `matter === RateMatter.REP` explicitly, the
in-memory total-sent aggregator (`UserGroupsDb.getGivenCicAndRep`) only adds
`CIC` and `REP` matters, and every generated SQL rating subquery filters
`matter = 'REP'` (or `'CIC'`). Category comparison is **case-sensitive**
(binary): JS `===` in-memory; `ratings.matter_category` has binary collation
(`utf8_bin`) in SQL.

### 5.1 Total rep (no user, no category)

- **Direction `RECEIVED`** (`hasGroupGotProfileRepCriteria`): compares the
  identity's aggregated `identities.rep` column,
  `minMaxNullMeansNonZeroRequired = false`. State invariant assumed:
  `identities.rep = Σ rating` over `matter='REP'` rows received by the
  profile (all categories, all raters, WAVE_REP excluded).
- **Direction `SENT`** (`hasGroupGotTotalSentRepCriteria` →
  `isProfileViolatingTotalSentRepCriteria`): compares the sum of all `REP`
  ratings the profile has **given** (`getGivenCicAndRep`),
  `minMaxNullMeansNonZeroRequired = true`.
- SQL: aggregates the `ratings` table (`sum(rating)` grouped by the
  direction-side profile), left-joins all identities, and evaluates missing
  aggregates as zero. Zero-valued bounds remain active.

### 5.2 By user, by category, by user+category

Granular checks are evaluated against the profile's rating rows
(`isGroupViolatingAnySpecificRepCriteria`), all with
`minMaxNullMeansNonZeroRequired = true`:

- **by-user** (`rep_user` set, `rep_category` null): real =
  Σ ratings between the profile and `rep_user` in the configured direction,
  `matter = REP`, **summed across all categories**;
- **by-category** (`rep_category` set, `rep_user` null): real = Σ ratings in
  that exact category in the configured direction across all counterparties;
- **by-user+category** (both set): real = the rating between the profile and
  `rep_user` in that exact category and direction.

Direction: `RECEIVED` means the profile is the rating target and the
counterparty is the rater; `SENT` means the profile is the rater.

Null-min-and-max ⇒ **non-zero required**: e.g. `rep_user = alice` with no
bounds means "alice's net rep on the profile is non-zero" (direction-adjusted).

SQL aggregates by-user rep across categories unless a category is explicitly
configured. Missing aggregates are zero; a granular null-null window still
requires the aggregate to be non-zero.

## 6. CIC bounds

CIC has no category axis; shapes are total and by-user, with direction
defaulting to `RECEIVED`.

- **Total received** (`hasGroupGotProfileCicCriteria`): compares
  `identities.cic`, `minMaxNullMeansNonZeroRequired = false`. Invariant:
  `identities.cic = Σ rating` over `matter='CIC'` rows targeting the profile.
- **Total sent** (`hasGroupGotTotalSentCicCriteria`): compares
  Σ `CIC` ratings given by the profile, non-zero-required semantics.
  Both engines honor the configured direction.
- **By-user** (`cic_user` set): real = Σ CIC ratings between profile and
  `cic_user` in the configured direction; null-null bounds ⇒ non-zero
  required.

CIC values may be negative; bounds are signed integers. Zero-valued bounds
remain active.

## 7. NFT ownership

Sources: `isProfileViolatingOwnsCriteria` /
`isProfileHavingContractTokenOwningsMisMatch` (in-memory);
`getTypeOfNftPart` + ownership joins in `getGeneralPart` (SQL).

Four collections, each bound to a fixed contract:

| Flag            | Contract                                                                      |
| --------------- | ----------------------------------------------------------------------------- |
| `owns_meme`     | `MEMES_CONTRACT` `0x33FD426905F149f8376e227d0C9D3340AaD17aF1`                 |
| `owns_gradient` | `GRADIENT_CONTRACT` `0x0c58ef43ff3032005e472cb5709f8908acb00205`              |
| `owns_lab`      | `MEMELAB_CONTRACT` `0x4db52a61dc491e15a2f78f5ac001c14ffe3568cb`               |
| `owns_nextgen`  | `NEXTGEN_CORE_CONTRACT[mainnet]` `0x45882f9bc325E14FBb298a1Df930C43a874B83ae` |

Ownership is resolved across the identity's **whole consolidation**:
`nft_owners.wallet` → `address_consolidation_key.address` →
`identities.consolidation_key`. Contract and token-id comparisons are
case-insensitive (in-memory lowercases both sides; MySQL collation is
accent/case-insensitive for these columns).

### 7.1 Per-collection rule

A collection contributes a criterion only when its flag is truthy. Multiple
flagged collections are **ANDed**. For a flagged collection:

1. If the profile owns **zero tokens** of the contract ⇒ **not eligible**,
   regardless of match mode and regardless of the token list (even an empty
   list). (`profilesCollectionOwnings.length === 0 → mismatch`.)
2. If the token list (`owns_*_tokens`, a JSON string array like
   `'["100","201"]'`) is **null or empty** ⇒ owning **any token** of the
   collection satisfies the criterion.
3. Otherwise the list is matched per `owns_*_tokens_match_mode`
   (`GroupNftOwnershipMatchMode`, default **`ALL_TOKENS`** — both the column
   default and the code-level fallback for null/missing values):

### 7.2 Token lists and match modes

- **`ALL_TOKENS`** (default): the profile must own **every** token id in the
  list. In-memory: `neededTokens.some(t => !owned.has(t))` ⇒ mismatch. SQL:
  `HAVING COUNT(DISTINCT owned ∩ needed) = COUNT(DISTINCT needed)`. Duplicate
  list entries therefore retain set semantics.
- **`ANY_TOKEN`**: the profile must own **at least one** token id in the list.
  In-memory: `neededTokens.every(t => !owned.has(t))` ⇒ mismatch (i.e. one hit
  suffices). SQL: inner join of owned tokens to the JSON list.

For single-token lists the two modes coincide.

Token ids are compared as strings of decimal token numbers; implementations
must treat `nft_owners.token_id` (numeric) and JSON list entries (strings) as
the same value space.

## 8. Grant beneficiary

Sources: `eliminateGroupsByBeneficiaryGrants` →
`UserGroupsDb.findBeneficiaryGrantGroupIdsForProfile` (in-memory pipeline —
note this check is itself SQL-backed); `getBeneficiaryOwnersPart` (member-set
SQL). Semantics are specified from that SQL.

A group with `is_beneficiary_of_grant_id = G` requires the profile to be a
**beneficiary** of xTDH grant `G`, interpreted through
`is_beneficiary_of_grant_match_mode` (`GroupBeneficiaryGrantMatchMode`,
default **`ANY_TOKEN`**). Grant `G` (row of `xtdh_grants`) contributes only
when `status = 'GRANTED'`; any other status (`PENDING`, `FAILED`, `DISABLED`)
⇒ nobody qualifies through it. Ownership is read from
`external_indexed_ownership_721` rows for the grant's `target_partition`,
consolidation-resolved to the profile.

Matrix over the grant's `token_mode` (`XTdhGrantTokenMode`):

| Grant `token_mode`                                                                                | Group match mode `ANY_TOKEN`                        | Group match mode `ALL_TOKENS`                                                                                                      |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ALL` (whole partition granted)                                                                   | profile owns **≥ 1 token** in the grant's partition | **nobody** (the SQL disables this branch with `and 1 = 0`; the profile-side query has no matching branch)                          |
| `INCLUDE` (explicit token set in `xtdh_grant_tokens` keyed by `tokenset_id` + `target_partition`) | profile owns **≥ 1 of the granted token ids**       | profile owns **every distinct granted token id** (`HAVING COUNT(DISTINCT owned granted tokens) = COUNT(DISTINCT tokenset tokens)`) |

Tokens in the partition that are **not** part of an `INCLUDE` grant's token
set never count. `save()` refuses to create `ALL_TOKENS` groups over
`ALL`-mode grants (and over missing grants), but the evaluation rule above is
still defined for such rows: they match nobody, consistently in both engines.

## 9. Explicit identity lists

Lists are rows of `profile_groups` (`profile_group_id`, `profile_id`).
A group references at most one inclusion list (`profile_group_id`) and one
exclusion list (`excluded_profile_group_id`).

### 9.1 Inclusion (identity-membership shortcut)

Profile in the inclusion list of a visible group ⇒ **eligible, criteria are
not evaluated** (in-memory: `getGroupsUserIsEligibleByIdentity` joins
`ug.visible = 1` and short-circuits; SQL: the inclusion list is `UNION ALL`ed
with the criteria-matching set in `getInclusionExclusionPart`). The two
encodings agree: inclusion ∪ criteria-matches, minus exclusions.

### 9.2 Exclusion (ban precedence)

Profile in the exclusion list ⇒ **not eligible, full stop** — even if it is
also in the inclusion list and/or passes every criterion. In-memory the banned
groups are removed before anything else
(`eliminateBannedGroupsAndGroupRestByInByIdentityAndNeedsAdditionalCheck`);
in SQL the exclusion is applied as the outermost `not in (…)` filter over the
union of inclusion and criteria matches.

### 9.3 Exclusion-only groups

A group with **no inclusion list and no criteria but with an exclusion list**
means "everyone except the excluded" (in-memory:
`groupsWhereUserIsInJustByMissingExclusion` routes such groups through the
(trivially passing) criteria pipeline; SQL: the base set falls back to all of
`identities`, minus exclusions). Both engines agree.

### 9.4 Degenerate empty group

No criteria, no inclusion, no exclusion: **nobody** is eligible.

The `groupId = null` system member-set request is not a group evaluation. It
intentionally means "all identities" for broadcasts with no configured group
restriction. This exception does not apply to an unsaved preview: an empty
preview and an empty saved definition both match nobody.

## 10. Visibility and privacy

- `visible = 1` is a hard precondition for eligibility: the in-memory engine
  only loads visible groups as candidates (`UserGroupsDb.getByIds` filters
  `visible = true`; the identity-shortcut query joins `ug.visible = 1`). An
  invisible group is eligible to nobody. The member-set SQL path returns an
  empty member set for invisible groups. That empty CTE must retain the full
  identity projection (`select * from identities where false`), because member
  listing, sorting, and filtering consume identity columns even for no rows.
- `is_private` is **not** an eligibility rule; it gates who may _see_ the
  group definition through the API (`UserGroupsDb.getById` returns private
  groups only to their creator or to already-eligible identities).

## 11. Determinism rules

These rules make evaluation reproducible across independent node
implementations:

1. **Pure function**: eligibility depends only on (group rule, profile state)
   as defined in §1. No wall clock, no randomness, no environment. (Grant
   validity windows `valid_from`/`valid_to` are **not** part of the rule —
   only `status = 'GRANTED'` matters; status transitions are upstream state
   changes.)
2. **Integer math only**: all compared metrics and bounds are integers.
   Fractional xTDH floors to an integer before comparison (§3). No
   floating-point comparison may decide eligibility.
3. **Set semantics**: the result is an unordered set of group ids; conformance
   assertions must be order-insensitive.
4. **Binary string comparison** for identifiers and rep categories
   (case-sensitive), **case-insensitive** comparison for wallet addresses,
   contract addresses and token ids, which are normalized to lowercase.
5. **Inclusive bounds**; null = unbounded; the both-null non-zero-required
   modifier applies exactly to the check shapes listed in §1.2.
6. **AND composition**: all configured criteria dimensions must pass; the
   inclusion shortcut and exclusion precedence of §9 are the only overrides,
   applied in the order: exclusion ≻ inclusion ≻ criteria.
7. **State invariants assumed**: `identities.rep` / `identities.cic` /
   `identities.tdh` / `identities.level_raw` equal the documented aggregations
   of the underlying facts. Implementations that recompute from raw facts and
   implementations that read the aggregates must agree provided the
   invariants hold. The conformance vectors always seed consistent state.

## 12. Resolved version-1 divergences

Version 2 aligns the set-based SQL engine to the in-memory normative behavior.
All divergence markers have been removed, and both harnesses now assert the
same expectation for every vector.

| ID  | Version-2 resolution                                               |
| --- | ------------------------------------------------------------------ |
| D-1 | Encode `level_max` with the exclusive border of the next level.    |
| D-2 | Floor xTDH and TDH+xTDH SQL metrics before comparison.             |
| D-3 | Detect zero bounds with explicit null checks.                      |
| D-4 | Left-join rating aggregates and treat missing aggregates as zero.  |
| D-5 | Sum by-user REP across categories unless a category is configured. |
| D-6 | Honor SENT direction for total CIC.                                |
| D-7 | Return an empty member set for a degenerate empty group.           |
| D-8 | Count distinct required NFT token ids for `ALL_TOKENS`.            |
| D-9 | Return an empty member set for invisible groups.                   |

The subsections below retain the version-1 mismatch descriptions as historical
context; they do not describe current production SQL behavior.

### D-1: `level_max` inside band

- **Rule**: §4. Group `level_max = N`; profile `level_raw` in
  `(border(N), border(N+1))`, i.e. level exactly `N` but above the level's
  lower border.
- **In-memory**: eligible (level `N ≤ N`). **SQL**: not a member
  (`level_raw > border(N)`).
- Vector: `level-max-inside-level` (level_max 3, level_raw 150).

### D-2: fractional xTDH vs `tdh_max`

- **Rule**: §3. Strategy `XTDH` or `BOTH` with fractional metric `x` and
  `tdh_max = floor(x)`.
- **In-memory**: eligible (compares `floor(x)`). **SQL**: not a member
  (compares raw double `x > tdh_max`).
- Vectors: `xtdh-fractional-max` (xtdh 100.5, max 100),
  `both-strategy-sum-and-fractional-max` (tdh 60 + xtdh 40.5, max 100).

### D-3: zero bounds dropped by the SQL builder

- **Rule**: §§4–6. The SQL builder's guards use JS truthiness, so **zero**
  bounds vanish from the generated SQL: `getRepPart` / `getCicPart` outer
  guards (`rep_min/rep_max/cic_min/cic_max = 0` with no user/category) and the
  level border conversion (`level_min/level_max = 0`). The in-memory engine
  treats 0 as a real bound (`!== null` checks).
- **In-memory**: bound enforced (e.g. `cic_min = 0` rejects negative CIC;
  `level_max = 0` admits only level 0). **SQL**: bound silently dropped
  (everyone passes that axis).
- Agreeing exceptions: `level_min = 0` (vacuous either way) and
  `tdh_min/tdh_max = 0` (the TDH guards use `!== null`).
- Vectors: `cic-min-zero`, `rep-min-zero`, `level-max-zero`
  (+ agree-vector `level-min-zero-noop`).

### D-4: SQL requires rating existence

- **Rule**: §§5–6. Every generated rep/cic subquery feeds an **inner join**,
  so a profile qualifies only if it has ≥ 1 rating row (`rating <> 0`) in the
  configured scope/direction. The in-memory engine evaluates the bounds
  against a real value of 0 when there are no rows (or against the identity
  aggregate columns for received totals).
- Divergent whenever 0 satisfies the bounds but no row exists: max-only
  windows, negative or zero minimums.
- **In-memory**: eligible. **SQL**: not a member.
- Vectors: `rep-total-max-only-no-ratings`,
  `cic-by-user-negative-min-no-ratings`.

### D-5: by-user rep — per-category vs cross-category sum

- **Rule**: §5.2. `rep_user` set, `rep_category` null. In-memory sums the
  counterparty's REP across **all categories**; the SQL groups per
  `(profile, category)` and admits the profile when **any one category row**
  fits the bounds.
- Example A (bounds `min = 3`): alice → profile `+5 "artist"`, `-5 "dev"`.
  In-memory total `0 < 3` ⇒ not eligible; SQL sees the `+5` row ⇒ member.
- Example B (bounds null-null, non-zero required): same rows. In-memory total
  `0` ⇒ not eligible; SQL: rows exist ⇒ member.
- Vectors: `rep-by-user-cross-category-min`,
  `rep-by-user-cross-category-net-zero`.

### D-6: total CIC direction forced to RECEIVED in SQL

- **Rule**: §6. With `cic_user = null` the SQL builder hardcodes the received
  direction (`getCicPart`: `cicGroup.user_identity ? direction ?? Received :
Received`), ignoring `cic_direction = 'SENT'`. The in-memory engine honors
  SENT via `getGivenCicAndRep`. (The equivalent rep path honors direction on
  both sides.)
- **In-memory**: total **sent** CIC window. **SQL**: total **received** CIC
  window.
- Vector: `cic-total-sent-direction`.

### D-7: empty group (no criteria, no lists)

- **Rule**: §9.4. A visible group with every rule field null/false.
- **In-memory**: matches nobody (it is neither a criteria group, nor an
  inclusion/exclusion group, so it is filtered out of every admission path).
  **SQL**: `user_groups_view` degenerates to `select * from identities` —
  everyone is a member.
- Vector: `empty-group`.

### D-8: `ALL_TOKENS` with duplicate token ids in the list

- **Rule**: §7.2. Degenerate JSON list with a repeated token id, e.g.
  `'["100","100"]'`.
- **In-memory**: set semantics — owning token 100 suffices ⇒ eligible.
  **SQL**: `HAVING COUNT(DISTINCT owned) = COUNT(*) of JSON rows` — 1 ≠ 2 ⇒
  never a member.
- Vector: `nft-all-tokens-duplicate-list`.

### D-9: member-set SQL ignores the visibility gate

- **Rule**: §10. `visible = 0` groups are eligible to nobody in the in-memory
  engine (candidate loading filters them out), but
  `getSqlAndParamsByGroupId` → `UserGroupsDb.getById` checks only the privacy
  gate, so the generated member set for an invisible group is fully populated
  as if it were visible.
- **In-memory**: not eligible. **SQL**: members computed normally.
- Vector: `invisible-group`.

## 13. Current-consumer conformance and rollout

The 76 shared vectors (339 group definitions) exercise direct evaluation, real-MySQL membership SQL,
member lists and counts with wallet search, unsaved previews, and trusted online
broadcast SQL. A legacy-invalid `ALL_TOKENS` rule over an `ALL` grant remains an
empty saved member set; preview validation rejects it. Existing consumer suites
also cover REP search aggregation, wave privilege containment, private groups,
moderation, and real WebSocket delivery through child/parent intersections.
One identity row per profile is the supported invariant. The empty-projection
regression in #2068 was found in unmerged #1822; current-consumer coverage
prevents its reintroduction.

The direct and SQL evaluator conformance remains the supported contract. The
materialisation experiment was retired after legacy coordination met current
performance needs; see [retirement and rollout](membership-retirement.md).
This does not change eligibility rules or the SQL fixes described here.

### Historical SQL-conformance deployment units

For staging, deploy `attachmentsProcessor`, `attachmentsOrchestrator`,
`dropMediaSanitizer`, `helpBotReplyLoop`, then `api`, sequentially. The attachment processor and
orchestrator publish attachment status through the trusted group-recipient SQL;
the media sanitizer publishes media-status drop updates through that SQL;
the help bot publishes drop/reaction updates through the same member SQL;
the API serves lists, previews, feeds, mention search, containment, and live
broadcasts. The processor precedes its existing orchestration producer.
All use the same existing tables and message/API contracts during rollout;
no migration or feature activation is needed. The API's existing catalogue
prerequisites are unchanged and already deployed.

`releaseNotesGenerationLoop` also reaches group-recipient SQL when posting drops,
but its catalogue permits production only. In production, deploy it after
`helpBotReplyLoop` and before the final `api` deployment/publication signal.
Other loops using only the unchanged direct evaluator or
ungrouped notification methods do not need this SQL-only deployment.
Rollback uses a reviewed revert and the same services.

### Help6529 knowledge authoring facts

- A minimum Level of zero includes all profiles, including those with a negative
  underlying score. A maximum Level of zero includes only Level 0 profiles.
- An explicit zero is a configured rule. An empty group with no rules or identity
  lists has no members; an inclusion-only group contains its listed identities.
- Included identities bypass other criteria; exclusions take precedence over
  inclusion and criteria. Invisible groups have no eligible members.
- Member lists and unsaved previews apply the same eligibility rules. REP/CIC
  bounds are inclusive, absent aggregates count as zero, and filtered ratings
  with no bounds require a nonzero total. Fractional xTDH is floored for bounds.

The frontend help corpus mirrors these backend-authored facts in its
`groups.eligibility` record and publishes them through `/help-index.json`.
Keep the canonical frontend record, generated artifact, and group guide aligned
with this specification. Deploy the SQL consumers before publishing changed
eligibility knowledge in each environment.

## 14. Changelog

| spec_version | Date       | Changes                                                                                                                                                                                                                                                                                 |
| ------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3            | 2026-12-12 | Levels go on above 100: each level above 100 needs a 25th more than the one before, as on the 6529 chain. `level_max` of 100 or more is a real bound and `level_min` above 100 can admit profiles; saved bounds are read as stored.                                                     |
| 2            | 2026-09-15 | Clarified negative-score minimum-zero semantics, preview parity, full empty projections, and current-consumer coverage.                                                                                                                                                                 |
| 2            | 2026-07-23 | Resolved D-1…D-9 by aligning the set-based SQL member-set generator with the normative in-memory rules; both conformance harnesses now require identical outcomes.                                                                                                                      |
| 1            | 2026-07-08 | Initial specification extracted from the in-memory predicates and the member-set SQL generator, including the new NFT-ownership match modes (`owns_*_tokens_match_mode`) and grant-beneficiary match mode (`is_beneficiary_of_grant_match_mode`). Divergences D-1…D-9 recorded as open. |
