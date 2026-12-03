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
 * gives it, but for the link-like statements and banners below. Each check
 * is the API's own code, not a copy.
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
 * What the SAFETY check refuses is never written, with two exceptions it
 * allows: a link-like statement whose text is a domain name with no scheme
 * is written with https:// (then checked again, and for a later document
 * by FORMAT too), and the import's own link-like value with no scheme that
 * is no domain name is written as text, which 6529.io's site shows as text. A
 * value the URL parser reads as having a scheme is never written or kept.
 * Otherwise a refused statement or banner leaves 6529.io's own row or value
 * as it is when the document's is the same: that value is 6529.io's
 * already, so the safety rule, which keeps out what the chain would add,
 * isn't broken (checkedStatements, checkedBanners and bannerOf).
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

/** The banners taken, and those refused as the document gives them. */
export interface CheckedBanners extends DocBanners {
  /**
   * Each banner the check refuses (null: none refused): never written, but
   * 6529.io's own value is kept when it is the same (bannerOf).
   */
  readonly refused: DocBanners;
}

/**
 * The banners taken (SAFETY, any document): each safe one stays, alone or
 * in any pair, and each one that isn't is left out and named in
 * `problems`.
 */
export function checkedBanners(
  banners: DocBanners,
  problems: string[]
): CheckedBanners {
  const safe = (name: string, value: string | null) => {
    if (value === null || isSafeProfileBannerValue(value)) return value;
    problems.push(`${name}: ${UNSAFE_BANNER}`);
    return null;
  };
  const refusedOf = (value: string | null, taken: string | null) =>
    value !== null && taken === null ? value : null;
  const banner1 = safe('banner1', banners.banner1);
  const banner2 = safe('banner2', banners.banner2);
  return {
    banner1,
    banner2,
    refused: {
      banner1: refusedOf(banners.banner1, banner1),
      banner2: refusedOf(banners.banner2, banner2)
    }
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

/** Text that starts with a scheme (`name:`). */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The text as the URL parser reads it before its scheme: without tabs and
 * line breaks anywhere, and without control characters and spaces at the
 * start ("java\tscript:" is "javascript:").
 */
function asTheParserReads(value: string): string {
  const text = value.replace(/[\t\n\r]/g, '');
  let start = 0;
  while (start < text.length && text.charCodeAt(start) <= 0x20) start++;
  return text.slice(start);
}

/**
 * Whether a value has a scheme: its text, read as the URL parser reads it,
 * starts with one, or the parser reads it as an absolute URL, as a browser
 * would. So "java\tscript:..." has one, and so has "ht\ttp://exa mple",
 * which the parser then refuses.
 */
export function hasScheme(value: string): boolean {
  // Trimmed too: trim() also drops spaces past ASCII (no-break, BOM).
  if (SCHEME.test(value.trim()) || SCHEME.test(asTheParserReads(value))) {
    return true;
  }
  try {
    void new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** Whitespace or a control or format character, anywhere. */
const SPACE_OR_CONTROL = new RegExp(String.raw`[\s\p{Cc}\p{Cf}]`, 'u'); // NOSONAR -- The ES5 TypeScript target rejects Unicode regex literals.

/**
 * A domain name as written: labels of letters, digits and hyphens (none at
 * a label's ends), joined by dots, the last one letters only. No user part,
 * port or IP address form: "@alice.art", "x.com:8080", "6529", "0x1f" and
 * "192.0.2.4" are not domain names.
 */
// NOSONAR below: the ES5 TypeScript target rejects Unicode regex literals.
const DOMAIN_NAME = new RegExp( // NOSONAR
  String.raw`^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}$`,
  'u'
);

/**
 * A link-like statement's value as an https link, decided on the text the
 * person wrote: when it has no scheme, no whitespace or control character,
 * and starts with a domain name (up to its first /, ? or #), the trimmed
 * text after `https://`, if the SAFETY check takes that (`x.com/name`
 * becomes `https://x.com/name`); else null. A handle, a number or words
 * stay text.
 */
export function httpsLinkOf(statement: ProfileDocStatement): string | null {
  const value = statement.value.trim();
  if (!value || hasScheme(statement.value)) return null;
  if (SPACE_OR_CONTROL.test(value)) return null;
  if (!DOMAIN_NAME.test(value.split(/[/?#]/, 1)[0])) return null;
  const link = `https://${value}`;
  return unsafeStatement({ ...statement, value: link }) === null ? link : null;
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

/** What a document's statements come to. */
export interface CheckedStatements {
  /** The statements written, in the order given. */
  readonly taken: ProfileDocStatement[];
  /**
   * Link-like statements of a document written after the import that the
   * SAFETY check refuses and that have no scheme: none is written, but
   * 6529.io's own row of the same group, type and value is kept, if it has
   * one (IdentityChainMirrorDb.replaceStatements).
   */
  readonly keptIfThere: ProfileDocStatement[];
  /** Links with no scheme this document gives written with https://. */
  readonly linksWithHttps: number;
}

/**
 * The statements taken, in the order given (the order they are written
 * in), each as the document gives it: every one must be safe, and for a
 * document after the import the FORMAT checks follow. A link-like value the
 * SAFETY check refuses:
 * - with a scheme as the URL parser reads one (javascript:, data:, a
 *   refused http(s) link, ...; hasScheme) is never written or kept;
 * - whose text is a domain name with no scheme (httpsLinkOf) is written
 *   with https://, then checked as any other: refused then by a later
 *   document's FORMAT checks, it is left out and 6529.io's own row of the
 *   value as given is kept, if it has one;
 * - else, the import's own value is written as it is: 6529.io held it, and
 *   6529.io's site shows a link-like statement that isn't an http(s) link
 *   as text, not as a link (statement-presentation.ts in the frontend);
 * - else (a document written after the import) it isn't written, and
 *   6529.io's own row of the same value is kept, if it has one.
 * A kept row isn't among the statements FORMAT counts (at most 100, and 20
 * NFT accounts): whether 6529.io has it is known only when it is written.
 * Each value changed, left out or kept is named in `problems`.
 */
export function checkedStatements(
  statements: readonly NamedDocStatement[],
  problems: string[],
  { imported }: DocChecks
): CheckedStatements {
  const kept: (ProfileDocStatement & KeptStatement)[] = [];
  const keptIfThere: ProfileDocStatement[] = [];
  let linksWithHttps = 0;
  for (const it of statements) {
    let given: NamedDocStatement = it;
    let withHttps = false;
    const unsafe = unsafeStatement(it);
    if (unsafe !== null) {
      const link = httpsLinkOf(it);
      if (link !== null) {
        given = { ...it, value: link };
        withHttps = true;
      } else if (hasScheme(it.value)) {
        problems.push(`${it.name}: ${unsafe}`);
        continue;
      } else if (imported) {
        problems.push(
          `${it.name}: ${unsafe} (the import's own value, written as text)`
        );
      } else {
        problems.push(
          `${it.name}: ${unsafe} (6529.io's own row of the same value kept, if it has one)`
        );
        keptIfThere.push(unnamed(it));
        continue;
      }
    }
    const statement = imported
      ? unnamed(given)
      : acceptedStatement(given, kept, problems);
    if (statement === null) {
      if (withHttps) {
        // The value as given may be 6529.io's own: its row stays.
        problems.push(
          `${it.name}: refused with https:// too (6529.io's own row of the same value kept, if it has one)`
        );
        keptIfThere.push(unnamed(it));
      }
      continue;
    }
    if (withHttps) {
      problems.push(`${it.name}: written with https://`);
      linksWithHttps++;
    }
    kept.push({
      ...statement,
      statement_group: statement.group as CicStatementGroup,
      statement_value: statement.value
    });
  }
  return {
    taken: kept.map(({ group, type, value, comment }) => ({
      group,
      type,
      value,
      comment
    })),
    keptIfThere,
    linksWithHttps
  };
}
