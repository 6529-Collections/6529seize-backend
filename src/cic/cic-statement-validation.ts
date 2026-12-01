import { BadRequestException } from '../exceptions';
import { CicStatement, CicStatementGroup } from '../entities/ICICStatement';

export const MAX_NFT_ACCOUNT_STATEMENTS = 20;
export const MAX_ART_LINK_LENGTH = 2048;
export const MAX_CUSTOM_ART_LINK_LABEL_LENGTH = 40;
export const MAX_CIC_STATEMENT_COMMENT_LENGTH = 500;
export const MAX_CIC_STATEMENTS_PER_PROFILE = 100;

/**
 * The statement types accepted for new statements, per group. Statements
 * stored before this list existed stay readable and deletable.
 */
export const CIC_STATEMENT_TYPES_BY_GROUP: Readonly<
  Record<CicStatementGroup, readonly string[]>
> = {
  [CicStatementGroup.GENERAL]: ['BIO'],
  [CicStatementGroup.CONTACT]: [
    'DISCORD',
    'TELEGRAM',
    'WECHAT',
    'PHONE',
    'EMAIL',
    'WEBSITE'
  ],
  [CicStatementGroup.SOCIAL_MEDIA_ACCOUNT]: [
    'X',
    'FACEBOOK',
    'LINKED_IN',
    'INSTAGRAM',
    'TIK_TOK',
    'GITHUB',
    'REDDIT',
    'WEIBO',
    'SUBSTACK',
    'MEDIUM',
    'MIRROR_XYZ',
    'YOUTUBE',
    'LINKTREE'
  ],
  [CicStatementGroup.NFT_ACCOUNTS]: [
    'SUPER_RARE',
    'FOUNDATION',
    'MAKERS_PLACE',
    'KNOWN_ORIGIN',
    'PEPE_WTF',
    'OPENSEA',
    'ART_BLOCKS',
    'DECA_ART',
    'ON_CYBER',
    'THE_LINE',
    'MANIFOLD',
    'TRANSIENT',
    'NINFA',
    'LINK'
  ],
  [CicStatementGroup.SOCIAL_MEDIA_VERIFICATION_POST]: ['LINK']
};

const URL_STATEMENT_GROUPS = new Set<CicStatementGroup>([
  CicStatementGroup.SOCIAL_MEDIA_ACCOUNT,
  CicStatementGroup.NFT_ACCOUNTS,
  CicStatementGroup.SOCIAL_MEDIA_VERIFICATION_POST
]);
const URL_STATEMENT_TYPES = new Set(['WEBSITE', 'LINK']);

const CUSTOM_ART_LINK_TYPE = 'LINK';
const NINFA_STATEMENT_TYPE = 'NINFA';
const RESERVED_CUSTOM_LABELS = new Set(
  [
    'Art Blocks',
    'Deca Art',
    'Foundation',
    'KnownOrigin',
    'Link',
    'MakersPlace',
    'Manifold',
    'Ninfa',
    'OnCyber',
    'OpenSea',
    'Other',
    'Pepe.wtf',
    'SuperRare',
    'The Line',
    'Transient'
  ].map((label) => label.toLowerCase())
);

type CicStatementDraft = Omit<CicStatement, 'id' | 'crated_at'>;

/** What the count and NFT account checks read of a profile's statements. */
type ExistingCicStatement = Pick<
  CicStatement,
  'statement_group' | 'statement_value'
>;

function hasInvalidCustomLabelCharacter(label: string): boolean {
  return Array.from(label).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      character === '<' ||
      character === '>' ||
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x61c ||
      codePoint === 0x200e ||
      codePoint === 0x200f ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069)
    );
  });
}

function parseSecureArtLink(value: string): URL {
  const trimmedValue = value.trim();
  if (!trimmedValue || trimmedValue.length > MAX_ART_LINK_LENGTH) {
    throw new BadRequestException(
      `NFT account URL must be 1-${MAX_ART_LINK_LENGTH} characters long`
    );
  }

  let url: URL;
  try {
    url = new URL(trimmedValue);
  } catch {
    throw new BadRequestException('NFT account URL must be a valid HTTPS URL');
  }

  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new BadRequestException(
      'NFT account URL must use HTTPS and must not include credentials'
    );
  }

  if (url.toString().length > MAX_ART_LINK_LENGTH) {
    throw new BadRequestException(
      `NFT account URL must be 1-${MAX_ART_LINK_LENGTH} characters long`
    );
  }
  return url;
}

function normalizeCustomArtLinkLabel(label: string | null): string {
  const normalizedLabel = label?.normalize('NFKC').trim() ?? '';
  const labelLength = Array.from(normalizedLabel).length;
  if (
    labelLength < 1 ||
    labelLength > MAX_CUSTOM_ART_LINK_LABEL_LENGTH ||
    hasInvalidCustomLabelCharacter(normalizedLabel)
  ) {
    throw new BadRequestException(
      `Custom art link label must be 1-${MAX_CUSTOM_ART_LINK_LABEL_LENGTH} characters and cannot contain HTML, control, or bidirectional formatting characters`
    );
  }
  if (RESERVED_CUSTOM_LABELS.has(normalizedLabel.toLowerCase())) {
    throw new BadRequestException(
      'Custom art link label must not use a built-in platform name'
    );
  }
  return normalizedLabel;
}

export function prepareCicStatementForInsert(
  statement: CicStatementDraft
): CicStatementDraft {
  if (statement.statement_group !== CicStatementGroup.NFT_ACCOUNTS) {
    return statement;
  }

  const url = parseSecureArtLink(statement.statement_value);
  if (statement.statement_type === NINFA_STATEMENT_TYPE) {
    const hostname = url.hostname.toLowerCase();
    if (hostname !== 'ninfa.io' && !hostname.endsWith('.ninfa.io')) {
      throw new BadRequestException(
        'Ninfa URL must use ninfa.io or a ninfa.io subdomain'
      );
    }
    return {
      ...statement,
      statement_comment: null,
      statement_value: url.toString()
    };
  }

  if (statement.statement_type === CUSTOM_ART_LINK_TYPE) {
    return {
      ...statement,
      statement_comment: normalizeCustomArtLinkLabel(
        statement.statement_comment
      ),
      statement_value: url.toString()
    };
  }

  return { ...statement, statement_value: url.toString() };
}

function getComparableArtLink(value: string): string | null {
  try {
    const url = parseSecureArtLink(value);
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

export function validateNftAccountStatementConstraints(
  statement: CicStatementDraft,
  existingStatements: readonly ExistingCicStatement[]
): void {
  if (statement.statement_group !== CicStatementGroup.NFT_ACCOUNTS) {
    return;
  }

  const existingNftAccounts = existingStatements.filter(
    (existingStatement) =>
      existingStatement.statement_group === CicStatementGroup.NFT_ACCOUNTS
  );
  const comparableUrl = getComparableArtLink(statement.statement_value);
  const isDuplicate = existingNftAccounts.some(
    (existingStatement) =>
      comparableUrl !== null &&
      getComparableArtLink(existingStatement.statement_value) === comparableUrl
  );
  if (isDuplicate) {
    throw new BadRequestException(
      'This NFT account URL is already on the identity'
    );
  }
  if (existingNftAccounts.length >= MAX_NFT_ACCOUNT_STATEMENTS) {
    throw new BadRequestException(
      `Identities can have at most ${MAX_NFT_ACCOUNT_STATEMENTS} NFT account links`
    );
  }
}

interface CicStatementValueRule {
  readonly regexp: Pick<RegExp, 'test'>;
  readonly errorMessageIfNotValid: string;
}

const EMAIL_LOCAL_PART =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * An email address as statements have always taken it: one pattern,
 * `local@domain`, checked as its two sides around the @ (neither side may
 * hold one).
 */
function isEmailAddress(value: string): boolean {
  const at = value.indexOf('@');
  return (
    at >= 0 &&
    EMAIL_LOCAL_PART.test(value.slice(0, at)) &&
    EMAIL_DOMAIN.test(value.slice(at + 1))
  );
}

/** The pattern a new statement's value must match, per statement type. */
const CIC_STATEMENT_VALUE_RULES: ReadonlyMap<string, CicStatementValueRule> =
  new Map(
    Object.entries({
      X: {
        regexp: /^https:\/\/(www\.)?(x|twitter)\.com\/\w{3,15}$/,
        errorMessageIfNotValid:
          'X needs to start with https://x.com/ or https://twitter.com/ and the handle must be 3 to 15 characters long containing only letters, numbers, and underscores'
      },
      FACEBOOK: {
        regexp: /^https:\/\/(www\.)?facebook\.com\/(.)+/,
        errorMessageIfNotValid:
          'Facebook needs go start with https://www.facebook.com/'
      },
      LINKED_IN: {
        regexp: /^https:\/\/(www\.)?(linkedin\.com|linked\.in)\/(.)+/,
        errorMessageIfNotValid:
          'LinkedIn needs go start with https://www.linkedin.com/ or https://linked.in/'
      },
      INSTAGRAM: {
        regexp: /^https:\/\/(www\.)?instagram\.com\/(.)+/,
        errorMessageIfNotValid:
          'Instagram needs go start with https://www.instagram.com/'
      },
      TIK_TOK: {
        regexp: /^https:\/\/(www\.)?tiktok\.com\/@(.)+/,
        errorMessageIfNotValid:
          'TikTok needs go start with https://www.tiktok.com/@'
      },
      GITHUB: {
        regexp: /^https:\/\/(www\.)?github\.com\/(.)+/,
        errorMessageIfNotValid:
          'GitHub needs go start with https://www.github.com/'
      },
      REDDIT: {
        regexp: /^https:\/\/(www\.)?reddit\.com\/([ru])\/(.)+/,
        errorMessageIfNotValid:
          'Reddit needs go start with https://www.reddit.com/ followed by /r/ or /u/ and subreddit or username'
      },
      WEIBO: {
        regexp: /^https:\/\/(www\.)?weibo\.com\/(.)+/,
        errorMessageIfNotValid:
          'Weibo needs go start with https://www.weibo.com/'
      },
      SUBSTACK: {
        regexp: /^https:\/\/(?:[\w-]+\.)+substack\.com\/?$/,
        errorMessageIfNotValid:
          'Substack needs to be https://yourusername.substack.com/'
      },
      MEDIUM: {
        regexp: /^https:\/\/(www\.)?medium\.com\/@(.)+/,
        errorMessageIfNotValid:
          'Medium needs to start with https://www.medium.com/@'
      },
      MIRROR_XYZ: {
        regexp: /^https:\/\/(www\.)?mirror\.xyz\/(.)+/,
        errorMessageIfNotValid:
          'Mirror needs to start with https://www.mirror.xyz/'
      },
      YOUTUBE: {
        regexp: /^https:\/\/(www\.)?youtube\.com\/(.)+/,
        errorMessageIfNotValid:
          'Youtube needs to start with https://www.youtube.com/'
      },
      DISCORD: {
        regexp: /^.{1,50}$/,
        errorMessageIfNotValid: 'Discord needs to be less than 50 characters'
      },
      TELEGRAM: {
        regexp: /^.{1,100}$/,
        errorMessageIfNotValid: 'Telegram needs to be less than 100 characters'
      },
      WECHAT: {
        regexp: /^.{1,100}$/,
        errorMessageIfNotValid: 'WeChat needs to be less than 100 characters'
      },
      EMAIL: {
        regexp: { test: isEmailAddress },
        errorMessageIfNotValid: 'Email is not valid'
      },
      WEBSITE: {
        regexp: /^http(s)?:\/\/.{1,2000}$/,
        errorMessageIfNotValid:
          "Website needs to start with http or https and URL can't be longer than 2000 characters"
      },
      LINK: {
        regexp: /^http(s)?:\/\/.{1,2000}$/,
        errorMessageIfNotValid:
          "Link needs to start with http or https and URL can't be longer than 2000 characters"
      },
      SUPER_RARE: {
        regexp: /^https:\/\/(www\.)?superrare\.com\/(.)+/,
        errorMessageIfNotValid:
          'SuperRare needs to start with https://www.superrare.com/'
      },
      FOUNDATION: {
        regexp: /^https:\/\/(www\.)?foundation\.app\/(.)+/,
        errorMessageIfNotValid:
          'Foundation needs to start with https://www.foundation.app/'
      },
      MAKERS_PLACE: {
        regexp: /^https:\/\/(www\.)?makersplace\.com\/(.)+/,
        errorMessageIfNotValid:
          'MakersPlace needs to start with https://www.makersplace.com/'
      },
      KNOWN_ORIGIN: {
        regexp: /^https:\/\/(www\.)?knownorigin\.io\/(.)+/,
        errorMessageIfNotValid:
          'KnownOrigin needs to start with https://www.knownorigin.io/'
      },
      PEPE_WTF: {
        regexp: /^https:\/\/(www\.)?pepe\.wtf\/(.)+/,
        errorMessageIfNotValid:
          'Pepe.wtf needs to start with https://www.pepe.wtf/'
      },
      OPENSEA: {
        regexp: /^https:\/\/(www\.)?opensea\.io\/(.)+/,
        errorMessageIfNotValid:
          'OpenSea needs to start with https://www.opensea.io/'
      },
      ART_BLOCKS: {
        regexp: /^https:\/\/(www\.)?artblocks\.io\/(.)+/,
        errorMessageIfNotValid:
          'Art Blocks needs to start with https://www.artblocks.io/'
      },
      DECA_ART: {
        regexp: /^https:\/\/(www\.)?deca\.art\/(.)+/,
        errorMessageIfNotValid:
          'Deca Art needs to start with https://www.deca.art/'
      },
      ON_CYBER: {
        regexp: /^https:\/\/(www\.)?oncyber\.io\/(.)+/,
        errorMessageIfNotValid:
          'OnCyber needs to start with https://www.oncyber.io/'
      },
      THE_LINE: {
        regexp: /^https:\/\/(www\.)?oncyber\.io\/line(.)+/,
        errorMessageIfNotValid:
          'The Line needs to start with https://www.oncyber.io/line'
      }
    })
  );

const MAX_CIC_STATEMENT_VALUE_LENGTH = 500;

/**
 * Checks a new statement's value: an NFT account link or Ninfa URL by its
 * length, a type with a pattern by that pattern, and any other by its length.
 */
export function validateCicStatementValue({
  statement_group,
  statement_type,
  statement_value
}: Pick<
  CicStatementDraft,
  'statement_group' | 'statement_type' | 'statement_value'
>): void {
  if (
    statement_group === CicStatementGroup.NFT_ACCOUNTS &&
    (statement_type === 'LINK' || statement_type === NINFA_STATEMENT_TYPE)
  ) {
    if (statement_value.length > MAX_ART_LINK_LENGTH) {
      throw new BadRequestException(
        `Statement of type ${statement_type} can not be longer than ${MAX_ART_LINK_LENGTH} characters`
      );
    }
    return;
  }

  const rule = CIC_STATEMENT_VALUE_RULES.get(statement_type);
  if (rule) {
    if (!rule.regexp.test(statement_value)) {
      throw new BadRequestException(rule.errorMessageIfNotValid);
    }
  } else if (statement_value.length > MAX_CIC_STATEMENT_VALUE_LENGTH) {
    throw new BadRequestException(
      `Statement of type ${statement_type} can not be longer than ${MAX_CIC_STATEMENT_VALUE_LENGTH} characters`
    );
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !!url.hostname &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/**
 * Checks that a link-like statement (a social media, NFT account or
 * verification post statement, or a WEBSITE or LINK one, in any case) is an
 * http or https URL without credentials, its scheme in any case. Any other
 * statement is text and passes.
 */
export function validateCicStatementLink(
  statement: Pick<
    CicStatementDraft,
    'statement_group' | 'statement_type' | 'statement_value'
  >
): void {
  if (
    (URL_STATEMENT_GROUPS.has(statement.statement_group) ||
      URL_STATEMENT_TYPES.has(statement.statement_type.toUpperCase())) &&
    !isHttpUrl(statement.statement_value)
  ) {
    throw new BadRequestException(
      `Statement of type ${statement.statement_type} must be an http or https URL`
    );
  }
}

/**
 * Checks a new statement's type against its group, the URL requirement of
 * link-like statements and the comment length.
 */
export function validateCicStatementShape(statement: CicStatementDraft): void {
  const allowedTypes = CIC_STATEMENT_TYPES_BY_GROUP[statement.statement_group];
  if (!allowedTypes?.includes(statement.statement_type)) {
    throw new BadRequestException(
      `Statement type ${statement.statement_type} is not supported for group ${statement.statement_group}`
    );
  }
  validateCicStatementLink(statement);
  if (
    (statement.statement_comment?.length ?? 0) >
    MAX_CIC_STATEMENT_COMMENT_LENGTH
  ) {
    throw new BadRequestException(
      `Statement comment can not be longer than ${MAX_CIC_STATEMENT_COMMENT_LENGTH} characters`
    );
  }
}

/**
 * Caps the number of statements on a profile. A bio replaces the current bio,
 * so it is always accepted.
 */
export function validateCicStatementCount(
  statement: CicStatementDraft,
  existingStatements: readonly ExistingCicStatement[]
): void {
  const isBio =
    statement.statement_group === CicStatementGroup.GENERAL &&
    statement.statement_type === 'BIO';
  if (!isBio && existingStatements.length >= MAX_CIC_STATEMENTS_PER_PROFILE) {
    throw new BadRequestException(
      `Identities can have at most ${MAX_CIC_STATEMENTS_PER_PROFILE} statements`
    );
  }
}
