import { ApiCreateOrUpdateProfileCicStatementSchema } from '@/api/profiles/profile-cic.schemas';
import {
  isAllowedNewProfilePictureUrl,
  ProfilePictureUrlSchema
} from '@/api/profiles/profile-picture-url';
import {
  ProfileBannersSchema,
  ProfileWebsiteSchema
} from '@/api/profiles/profile-write.schemas';
import {
  prepareCicStatementForInsert,
  validateCicStatementCount,
  validateCicStatementShape,
  validateCicStatementValue,
  validateNftAccountStatementConstraints
} from '@/cic/cic-statement-validation';
import { CicStatementGroup } from '@/entities/ICICStatement';
import { BadRequestException } from '@/exceptions';
import type { ProfileDocStatement } from './profile-doc';

/**
 * 6529.io's API checks, applied to the values of a profile document. The
 * chain is the record, so an identity is always written: a value the API
 * would refuse on a profile edit is left out (its column null, its
 * statement not written) and named in the run's problems, and every other
 * value is written as the document gives it. A statement whose comment
 * alone is refused is written without it, as one whose comment is over
 * its column. Each check is the API's own code, not a copy:
 *
 * - avatar: `ProfilePictureUrlSchema` and `isAllowedNewProfilePictureUrl`
 *   (an image on the media host, or an ipfs:// link), without the API's
 *   per-request log of ipfs forms;
 * - banners: `ProfileBannersSchema` (each banner, then the pair);
 * - website: `ProfileWebsiteSchema`;
 * - statements: `ApiCreateOrUpdateProfileCicStatementSchema`, then
 *   `validateCicStatementShape`, `prepareCicStatementForInsert`,
 *   `validateCicStatementValue`, `validateNftAccountStatementConstraints`
 *   and `validateCicStatementCount`, the last two against the statements
 *   kept before it, in the order they are written.
 *
 * Every check reads the document alone, except the media hosts, read as
 * the API reads them: `FILE_SERVER_URL` names this environment's
 * media host (the prod CDN when unset), and `PROFILE_PICTURE_IPFS_URLS_STRICT`
 * whether an ipfs:// avatar must be a bare CID. The API and the delegations
 * loop load them from the same secret, so the mirror refuses what the API
 * refuses. The rebuild check passes neither to its steps or its API
 * (`src/rebuild/stack/child-env.ts`) and no manifest sets them, so the
 * seed's mirror and the rebuilder check with the same defaults and write
 * the same rows.
 */

/** A refusal named in the run's problems: long enough to say why. */
const REASON_MAX = 200;

function reason(text: string): string {
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX)}...` : text;
}

/**
 * Why the API would refuse this avatar; null: it takes it. The reason
 * doesn't repeat the value (the schema's own message would).
 */
export function avatarRefusal(value: string): string | null {
  return !ProfilePictureUrlSchema.validate(value).error &&
    isAllowedNewProfilePictureUrl(value, { log: false })
    ? null
    : 'not an image on the media host or an ipfs:// link';
}

/** Why the API would refuse this website; null: it takes it. */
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

/**
 * The banners the API takes: both when it takes the pair, else the first
 * alone when it takes that, else none (a second banner never stands
 * without a first). Each one left out is named in `problems`.
 */
export function checkedBanners(
  banners: DocBanners,
  problems: string[]
): DocBanners {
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
  const draft = {
    profile_id: '',
    statement_group: statement.group as CicStatementGroup,
    statement_type: statement.type,
    statement_comment: statement.comment,
    statement_value: statement.value
  };
  try {
    validateCicStatementShape(draft);
    const prepared = prepareCicStatementForInsert(draft);
    validateCicStatementValue(prepared);
    validateNftAccountStatementConstraints(prepared, kept);
    validateCicStatementCount(prepared, kept);
    return null;
  } catch (error) {
    if (error instanceof BadRequestException) return reason(error.message);
    throw error;
  }
}

/**
 * The statement as the API takes it: as given, else without its comment
 * when only the comment is refused (a comment over its length, as one over
 * its column), else none. Each value left out is named in `problems`.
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
 * The statements the API takes, in the order given (the order they are
 * written in), each as the document gives it; each value left out is named
 * in `problems`.
 */
export function checkedStatements(
  statements: readonly NamedDocStatement[],
  problems: string[]
): ProfileDocStatement[] {
  const kept: (ProfileDocStatement & KeptStatement)[] = [];
  for (const it of statements) {
    const statement = acceptedStatement(it, kept, problems);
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
