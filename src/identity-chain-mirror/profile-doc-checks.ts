import * as Joi from 'joi';
import { ApiCreateOrUpdateProfileCicStatementSchema } from '@/api/profiles/profile-cic.schemas';
import { isAllowlistedProfilePictureUrl } from '@/api/profiles/profile-picture-url';
import {
  isSafeProfileBannerValue,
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
 * gives it. Each check is the API's own code, not a copy.
 *
 * The rule: what the chain takes and a person paid to write is not dropped,
 * except for safety. So the SAFETY checks apply to every document, and the
 * FORMAT checks only to what the chain's profile editor doesn't write: the
 * statements other than the bio.
 *
 * SAFETY, for every document, the import's included: what keeps another
 * host or another kind of link out of the rows the site shows.
 * - avatar: `isAllowlistedProfilePictureUrl` (an image on the media host,
 *   checked exactly, or an ipfs:// link of any form);
 * - banners, each: `isSafeProfileBannerValue` (a hex colour, or a URL on the
 *   media host, checked exactly), alone or in any pair;
 * - website: `ProfileWebsiteSchema` (an http or https link, the scheme in
 *   any case);
 * - statements: `validateCicStatementLink` (a link-like statement is an
 *   http or https link).
 *
 * FORMAT, for the statements of a document someone wrote after the import
 * (the import's are 6529.io's own stored values, which its API keeps as
 * they are): `ApiCreateOrUpdateProfileCicStatementSchema`, then
 * `validateCicStatementShape`, `prepareCicStatementForInsert`,
 * `validateCicStatementValue`, `validateNftAccountStatementConstraints` and
 * `validateCicStatementCount`, the last two against the statements kept
 * before it, in the order they are written. A statement whose comment alone
 * is refused is written without it, as one whose comment is over its
 * column. A bio (GENERAL/BIO) has no value length here: the editor saves up
 * to 2,000 characters and the chain takes more, so only its column (16,000
 * characters, profile-doc.ts) bounds it.
 *
 * Which documents are the import's is decided from the chain alone
 * (`isImportedProfileDoc` in profile-doc.ts).
 *
 * Every check reads the document alone, except the media host, read as the
 * API reads it: `FILE_SERVER_URL` names this environment's media host (the
 * prod CDN when unset). The API and the delegations loop load it from the
 * same secret. The rebuild check passes it to none of its steps or its API
 * (`src/rebuild/stack/child-env.ts`) and no manifest sets it, so the seed's
 * mirror and the rebuilder check with the same default and write the same
 * rows.
 */

/**
 * Values from an identity's own import document (from the chain's import
 * list, CID-checked). A value equal to its import-document counterpart is
 * exempt from FORMAT checks, never from SAFETY checks.
 *
 * Whole-value comparisons:
 * - avatar: exact match (`isExemptAvatar`);
 * - banners: the pair is exempt only when both match (`areExemptBanners`);
 * - statements: compared as `(group, type, value, comment)` multisets,
 *   ignoring position.
 *
 * Known gap: values carried over from an identity that was merged away are
 * not exempt (only the surviving identity's own import document is used).
 */
export interface ImportExemptions {
  readonly avatar: string | null;
  readonly banners: DocBanners;
  readonly statements: readonly ProfileDocStatement[];
}

/** Which checks a document gets: SAFETY always, FORMAT unless the import's. */
export interface DocChecks {
  /** Written by the identity import: SAFETY checks only. */
  readonly imported: boolean;
  /**
   * Values from the identity's own import document, exempt from FORMAT
   * checks (never from SAFETY checks) when unchanged in a post-import doc.
   */
  readonly exempt?: ImportExemptions | null;
  /**
   * False for a reader that doesn't use the statements: none are read,
   * checked or given back. The other fields get their checks as before.
   */
  readonly statements?: boolean;
}

/** A refusal named in the run's problems: long enough to say why. */
const REASON_MAX = 200;

function reason(text: string): string {
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX)}...` : text;
}

/** Why the avatar is refused (SAFETY, any document); null: it is taken. */
export function avatarRefusal(value: string): string | null {
  return isAllowlistedProfilePictureUrl(value)
    ? null
    : 'not an image on the media host or an ipfs:// link';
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

const UNSAFE_BANNER = 'not a hex colour or a URL on the media host';

/**
 * True when `value` matches the import document's avatar (FORMAT-only;
 * SAFETY checks still apply).
 */
export function isExemptAvatar(
  value: string | null,
  exempt?: ImportExemptions | null
): boolean {
  return value !== null && exempt != null && value === exempt.avatar;
}

/**
 * True when both banners match the import document's pair (FORMAT-only;
 * SAFETY checks still apply). Changing either banner removes the exemption.
 */
export function areExemptBanners(
  banners: DocBanners,
  exempt?: ImportExemptions | null
): boolean {
  return (
    exempt != null &&
    banners.banner1 === exempt.banners.banner1 &&
    banners.banner2 === exempt.banners.banner2
  );
}

/**
 * The banners taken (SAFETY, any document): each safe one stays, alone or
 * in any pair, and each one that isn't is left out and named in
 * `problems`.
 */
export function checkedBanners(
  banners: DocBanners,
  problems: string[]
): DocBanners {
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

/** Whether a statement is a bio (GENERAL/BIO). */
export function isBioStatement(
  statement: Pick<ProfileDocStatement, 'group' | 'type'>
): boolean {
  return (
    statement.group === CicStatementGroup.GENERAL && statement.type === 'BIO'
  );
}

/**
 * The statement request schema for a bio: its value any text (its column
 * bounds its length); its type and comment as for any statement.
 */
const BIO_STATEMENT_SCHEMA = ApiCreateOrUpdateProfileCicStatementSchema.fork(
  ['statement_value'],
  () => Joi.string().min(1).required()
);

/** The FORMAT checks of a statement, against the statements kept before it. */
function statementRefusal(
  statement: ProfileDocStatement,
  kept: readonly KeptStatement[]
): string | null {
  const bio = isBioStatement(statement);
  const schema = bio
    ? BIO_STATEMENT_SCHEMA
    : ApiCreateOrUpdateProfileCicStatementSchema;
  const shape = schema.validate({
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
    // A bio's value has no length here but its column's.
    if (!bio) validateCicStatementValue(prepared);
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

function statementMultisetKey(statement: ProfileDocStatement): string {
  return JSON.stringify([
    statement.group,
    statement.type,
    statement.value,
    statement.comment
  ]);
}

function toKept(
  statement: ProfileDocStatement
): ProfileDocStatement & KeptStatement {
  return {
    ...statement,
    statement_group: statement.group as CicStatementGroup,
    statement_value: statement.value
  };
}

/**
 * The statements taken, in the order given (the order they are written
 * in), each as the document gives it: every one must be safe, and for a
 * document after the import the FORMAT checks follow except for statements
 * matching the import document's `(group, type, value, comment)` multiset.
 *
 * Cap order when exemptions apply: safe exempt statements are counted
 * toward per-type (NFT-account) and 100-statement caps BEFORE new
 * statements, regardless of document position. Each value left out is
 * named in `problems`.
 */
export function checkedStatements(
  statements: readonly NamedDocStatement[],
  problems: string[],
  { imported, exempt }: DocChecks
): ProfileDocStatement[] {
  const kept: (ProfileDocStatement & KeptStatement)[] = [];
  if (imported || !exempt?.statements.length) {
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
      kept.push(toKept(statement));
    }
    return kept.map(({ group, type, value, comment }) => ({
      group,
      type,
      value,
      comment
    }));
  }

  const remaining = new Map<string, number>();
  for (const s of exempt.statements) {
    const key = statementMultisetKey(s);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const exemptItems: { index: number; item: NamedDocStatement }[] = [];
  const newItems: { index: number; item: NamedDocStatement }[] = [];
  for (let index = 0; index < statements.length; index++) {
    const item = statements[index];
    const key = statementMultisetKey(item);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      exemptItems.push({ index, item });
    } else {
      newItems.push({ index, item });
    }
  }

  const acceptedByIndex = new Map<number, ProfileDocStatement>();

  // Phase 1: safe exempt statements first so they count toward caps before
  // any new statements are checked.
  for (const { index, item } of exemptItems) {
    const unsafe = unsafeStatement(item);
    if (unsafe !== null) {
      problems.push(`${item.name}: ${unsafe}`);
      continue;
    }
    const statement = unnamed(item);
    kept.push(toKept(statement));
    acceptedByIndex.set(index, statement);
  }

  // Phase 2: new statements checked against the caps already holding the
  // surviving exempt statements.
  for (const { index, item } of newItems) {
    const unsafe = unsafeStatement(item);
    if (unsafe !== null) {
      problems.push(`${item.name}: ${unsafe}`);
      continue;
    }
    const statement = acceptedStatement(item, kept, problems);
    if (statement === null) continue;
    kept.push(toKept(statement));
    acceptedByIndex.set(index, statement);
  }

  return statements.flatMap((_, index) => {
    const statement = acceptedByIndex.get(index);
    return statement ? [statement] : [];
  });
}
