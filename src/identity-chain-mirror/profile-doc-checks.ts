import { ApiCreateOrUpdateProfileCicStatementSchema } from '@/api/profiles/profile-cic.schemas';
import {
  isAllowedNewProfilePictureUrl,
  isAllowlistedProfilePictureUrl,
  ProfilePictureUrlSchema
} from '@/api/profiles/profile-picture-url';
import {
  isSafeProfileBannerValue,
  ProfileBannersSchema,
  ProfileWebsiteSchema
} from '@/api/profiles/profile-write.schemas';
import {
  prepareCicStatementForInsert,
  validateCicStatementCount,
  validateCicStatementLink,
  validateCicStatementShape,
  validateCicStatementValue,
  validateNftAccountStatementConstraints
} from '@/cic/cic-statement-validation';
import { CicStatementGroup } from '@/entities/ICICStatement';
import { BadRequestException } from '@/exceptions';
import type { ProfileDocStatement } from './profile-doc';

/**
 * 6529.io's API checks, applied to the values of a profile document. The
 * chain is the record, so an identity is always written: a value the checks
 * refuse is left out (its column null, its statement not written) and named
 * in the run's problems, and every other value is written as the document
 * gives it. Each check is the API's own code, not a copy. They are of two
 * kinds.
 *
 * SAFETY, for every document, the import's included: what keeps another
 * host or another kind of link out of the rows the site shows.
 * - avatar: `isAllowlistedProfilePictureUrl` (an image on the media host,
 *   checked exactly, or an ipfs:// link);
 * - banners, each: `isSafeProfileBannerValue` (a hex colour, or a URL on the
 *   media host, checked exactly);
 * - website: `ProfileWebsiteSchema` (an http or https link, the scheme in
 *   any case);
 * - statements: `validateCicStatementLink` (a link-like statement is an
 *   http or https link).
 *
 * FORMAT, for a document someone wrote after the import (the import's are
 * 6529.io's own stored values, which its API keeps as they are): the rest of
 * what the API asks of a new value.
 * - avatar: `ProfilePictureUrlSchema` and `isAllowedNewProfilePictureUrl`
 *   (the ipfs:// forms it takes), without the API's per-request log;
 * - banners: `ProfileBannersSchema` (six-digit colours, image files, the
 *   pair: both when it takes the pair, else the first alone, else none);
 * - statements: `ApiCreateOrUpdateProfileCicStatementSchema`, then
 *   `validateCicStatementShape`, `prepareCicStatementForInsert`,
 *   `validateCicStatementValue`, `validateNftAccountStatementConstraints`
 *   and `validateCicStatementCount`, the last two against the statements
 *   kept before it, in the order they are written. A statement whose
 *   comment alone is refused is written without it, as one whose comment
 *   is over its column.
 *
 * Which documents are the import's is decided from the chain alone
 * (`isImportedProfileDoc` in profile-doc.ts).
 *
 * Every check reads the document alone, except the media hosts, read as
 * the API reads them: `FILE_SERVER_URL` names this environment's media host
 * (the prod CDN when unset), and `PROFILE_PICTURE_IPFS_URLS_STRICT` whether
 * a new ipfs:// avatar must be a bare CID. The API and the delegations loop
 * load them from the same secret, so the mirror refuses what the API
 * refuses. The rebuild check passes neither to its steps or its API
 * (`src/rebuild/stack/child-env.ts`) and no manifest sets them, so the
 * seed's mirror and the rebuilder check with the same defaults and write
 * the same rows.
 */

/** Which checks a document gets: SAFETY always, FORMAT unless the import's. */
export interface DocChecks {
  /** Written by the identity import: SAFETY checks only. */
  readonly imported: boolean;
}

/** A refusal named in the run's problems: long enough to say why. */
const REASON_MAX = 200;

function reason(text: string): string {
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX)}...` : text;
}

/**
 * Why the avatar is refused; null: it is taken. The reason doesn't repeat
 * the value (the schema's own message would).
 */
export function avatarRefusal(
  value: string,
  { imported }: DocChecks
): string | null {
  if (!isAllowlistedProfilePictureUrl(value)) {
    return 'not an image on the media host or an ipfs:// link';
  }
  if (imported) return null;
  return !ProfilePictureUrlSchema.validate(value).error &&
    isAllowedNewProfilePictureUrl(value, { log: false })
    ? null
    : 'not a picture link form 6529.io takes';
}

/** Why the website is refused (any document); null: it is taken. */
export function websiteRefusal(value: string): string | null {
  const check = ProfileWebsiteSchema.validate(value);
  return check.error ? reason(check.error.message) : null;
}

export interface DocBanners {
  readonly banner1: string | null;
  readonly banner2: string | null;
}

function bannersRefusal({ banner1, banner2 }: DocBanners): string | null {
  const check = ProfileBannersSchema.validate({
    banner_1: banner1,
    banner_2: banner2
  });
  return check.error ? reason(check.error.message) : null;
}

const UNSAFE_BANNER = 'not a hex colour or a URL on the media host';

/** Each banner that isn't safe, left out and named. */
function safeBanners(banners: DocBanners, problems: string[]): DocBanners {
  const safe = (name: string, value: string | null) => {
    if (value === null || isSafeProfileBannerValue(value)) return value;
    problems.push(`${name}: ${UNSAFE_BANNER}`);
    return null;
  };
  return {
    banner1: safe('banner1', banners.banner1),
    banner2: safe('banner2', banners.banner2)
  };
}

/**
 * The banners taken. Each must be safe; for a document after the import
 * the API's banner check follows: both when it takes the pair, else the
 * first alone when it takes that, else none (a second banner never stands
 * without a first). Each one left out is named in `problems` once: by the
 * SAFETY pass, or else by the FORMAT pass that runs on what it kept.
 */
export function checkedBanners(
  given: DocBanners,
  problems: string[],
  { imported }: DocChecks
): DocBanners {
  const banners = safeBanners(given, problems);
  if (imported) return banners;
  const refusal = bannersRefusal(banners);
  if (refusal === null) return banners;
  const firstAlone = { banner1: banners.banner1, banner2: null };
  if (banners.banner2 !== null && bannersRefusal(firstAlone) === null) {
    problems.push(`banner2: ${refusal}`);
    return firstAlone;
  }
  if (banners.banner1 !== null) problems.push(`banner1: ${refusal}`);
  if (banners.banner2 !== null) problems.push(`banner2: ${refusal}`);
  return { banner1: null, banner2: null };
}

/** A statement of a document, with the key it came from. */
export interface NamedDocStatement extends ProfileDocStatement {
  readonly name: string;
}

interface KeptStatement {
  readonly statement_group: CicStatementGroup;
  readonly statement_value: string;
}

function draftOf(statement: ProfileDocStatement) {
  return {
    profile_id: '',
    statement_group: statement.group as CicStatementGroup,
    statement_type: statement.type,
    statement_comment: statement.comment,
    statement_value: statement.value
  };
}

/** Runs an API check; its refusal's reason, or null. */
function refusalOf(check: () => void): string | null {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof BadRequestException) return reason(error.message);
    throw error;
  }
}

function unnamed({
  name: _name,
  ...statement
}: NamedDocStatement): ProfileDocStatement {
  return statement;
}

/** The SAFETY check of a statement: a link-like one is an http(s) link. */
function unsafeStatement(statement: ProfileDocStatement): string | null {
  return refusalOf(() => validateCicStatementLink(draftOf(statement)));
}

/** The FORMAT checks of a statement, against the statements kept before it. */
function statementRefusal(
  statement: ProfileDocStatement,
  kept: readonly KeptStatement[]
): string | null {
  const shape = ApiCreateOrUpdateProfileCicStatementSchema.validate({
    statement_group: statement.group,
    statement_type: statement.type,
    statement_comment: statement.comment,
    statement_value: statement.value
  });
  if (shape.error) return reason(shape.error.message);
  return refusalOf(() => {
    const draft = draftOf(statement);
    validateCicStatementShape(draft);
    const prepared = prepareCicStatementForInsert(draft);
    validateCicStatementValue(prepared);
    validateNftAccountStatementConstraints(prepared, kept);
    validateCicStatementCount(prepared, kept);
  });
}

/**
 * The statement as the FORMAT checks take it: as given, else without its
 * comment when only the comment is refused (a comment over its length, as
 * one over its column), else none. Each value left out is named in
 * `problems`.
 */
function acceptedStatement(
  { name, ...statement }: NamedDocStatement,
  kept: readonly KeptStatement[],
  problems: string[]
): ProfileDocStatement | null {
  const refusal = statementRefusal(statement, kept);
  if (refusal === null) return statement;
  if (statement.comment !== null) {
    const withoutComment = { ...statement, comment: null };
    if (statementRefusal(withoutComment, kept) === null) {
      problems.push(`${name}.comment: ${refusal}`);
      return withoutComment;
    }
  }
  problems.push(`${name}: ${refusal}`);
  return null;
}

/**
 * The statements taken, in the order given (the order they are written
 * in), each as the document gives it: every one must be safe, and for a
 * document after the import the FORMAT checks follow. Each value left out
 * is named in `problems`.
 */
export function checkedStatements(
  statements: readonly NamedDocStatement[],
  problems: string[],
  { imported }: DocChecks
): ProfileDocStatement[] {
  const kept: (ProfileDocStatement & KeptStatement)[] = [];
  for (const it of statements) {
    const unsafe = unsafeStatement(it);
    if (unsafe !== null) {
      problems.push(`${it.name}: ${unsafe}`);
      continue;
    }
    const statement = imported
      ? unnamed(it)
      : acceptedStatement(it, kept, problems);
    if (statement === null) continue;
    kept.push({
      ...statement,
      statement_group: statement.group as CicStatementGroup,
      statement_value: statement.value
    });
  }
  return kept.map(({ group, type, value, comment }) => ({
    group,
    type,
    value,
    comment
  }));
}
