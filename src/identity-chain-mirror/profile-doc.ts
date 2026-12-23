import type { ChainIdentity } from '@/chain-gateway/chain-gateway.types';
import { CicStatementGroup } from '@/entities/ICICStatement';
import { ProfileClassification } from '@/entities/IProfile';
import {
  avatarRefusal,
  checkedBanners,
  checkedStatements,
  DocChecks,
  ImportExemptions,
  NamedDocStatement,
  websiteRefusal
} from './profile-doc-checks';
/**
 * Profile documents: what a chain identity's profile says, kept off
 * the chain and named by CID. The chain holds only the CID; the gateway's
 * document store serves the bytes.
 *
 * ProfileDoc.v1 in the chain's canonical encoding, as the import writes it:
 *   string schema ("6529.ProfileDoc.v1") || bytes32 principal || uint32 version
 *   || bytes prev (<= 64) || bytes32 nonce
 *   || list<(string key, string value)> fields (keys ascending) || bytes sig
 * where string and bytes are `uint32 length || bytes` and a list is
 * `uint32 count || items`, all big-endian. A JSON object (`{"fields": {...}}`
 * or the fields themselves) is read too, for documents uploaded as JSON.
 */
export const PROFILE_DOC_SCHEMA = '6529.ProfileDoc.v1';

const MAX_FIELDS = 256;
const MAX_KEY = 128;
const MAX_VALUE = 65_536;

export interface ProfileDocStatement {
  readonly group: string;
  readonly type: string;
  readonly value: string;
  readonly comment: string | null;
}

/**
 * The profile site: three flat keys in the document,
 * `cms.primary.publication`, `cms.primary.package` and `cms.archive`, each a
 * raw-codec sha2-256 CIDv1 in base32 (`b` prefix). Publication and package
 * come together or not at all; only the import sets the archive.
 */
export interface ProfileDocCms {
  /** The site served at /{handle}/index.html; null: none. */
  readonly primary: {
    readonly publication: string;
    readonly package: string;
  } | null;
  /** The 6529.io site history as of the freeze; null: none. */
  readonly archive: string | null;
}

/** The 6529.io columns a profile document fills. */
export interface ProfileDocFields {
  /** The handle as its owner writes it (case kept). */
  readonly displayName: string | null;
  readonly pfp: string | null;
  readonly banner1: string | null;
  readonly banner2: string | null;
  readonly website: string | null;
  readonly classification: string | null;
  readonly subClassification: string | null;
  readonly statements: ProfileDocStatement[];
  /**
   * The profile site, rebuilt from its three keys in the shape the profile
   * site code reads; null: none (or only one of publication and package).
   * The profile site follower checks the files; the mirror only carries it.
   */
  readonly cms: ProfileDocCms | null;
}

export class ProfileDocError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'ProfileDocError';
  }
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}

  private take(n: number): Buffer {
    if (n < 0 || this.offset + n > this.bytes.length) {
      throw new ProfileDocError('Truncated profile document');
    }
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  uint32(): number {
    return this.take(4).readUInt32BE(0);
  }

  fixed(n: number): Buffer {
    return this.take(n);
  }

  bytesField(max: number): Buffer {
    const length = this.uint32();
    if (length > max) {
      throw new ProfileDocError(`A field of ${length} bytes is over ${max}`);
    }
    return this.take(length);
  }

  string(max: number): string {
    const raw = this.bytesField(max);
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) {
      throw new ProfileDocError('A string is not UTF-8');
    }
    return text;
  }

  done(): boolean {
    return this.offset === this.bytes.length;
  }
}

/** The fields of a CE ProfileDoc.v1, keys strictly ascending. */
export function decodeCeProfileDoc(bytes: Buffer): Record<string, string> {
  const reader = new Reader(bytes);
  const schema = reader.string(64);
  if (schema !== PROFILE_DOC_SCHEMA) {
    throw new ProfileDocError(`Unknown profile document schema "${schema}"`);
  }
  reader.fixed(32); // principal
  reader.uint32(); // version
  reader.bytesField(64); // prev
  reader.fixed(32); // nonce
  const count = reader.uint32();
  if (count > MAX_FIELDS) {
    throw new ProfileDocError(`${count} fields is over ${MAX_FIELDS}`);
  }
  const fields: Record<string, string> = {};
  let previous: Buffer | null = null;
  for (let i = 0; i < count; i++) {
    const keyBytes = Buffer.from(reader.string(MAX_KEY), 'utf8');
    if (previous && Buffer.compare(previous, keyBytes) >= 0) {
      throw new ProfileDocError('Profile document keys are not ascending');
    }
    previous = keyBytes;
    fields[keyBytes.toString('utf8')] = reader.string(MAX_VALUE);
  }
  reader.bytesField(1024); // sig
  if (!reader.done()) {
    throw new ProfileDocError('Trailing bytes after the profile document');
  }
  return fields;
}

function decodeJsonProfileDoc(bytes: Buffer): Record<string, string> | null {
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return null;
  }
  const source = (doc as { fields?: unknown }).fields ?? doc;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return null;
  }
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') fields[key] = value;
  }
  return fields;
}

/** A document's fields, from CE (the import's form) or JSON. */
export function decodeProfileDoc(bytes: Buffer): Record<string, string> {
  try {
    return decodeCeProfileDoc(bytes);
  } catch (error) {
    const json = decodeJsonProfileDoc(bytes);
    if (json) return json;
    throw error;
  }
}

const STATEMENT_KEY = /^statement\.([^.]+)\.([^.]+)\.(\d+)$/;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** CIDv1, codec raw (0x55), multihash sha2-256 (0x12) of 32 bytes. */
const CMS_CID_PREFIX = Buffer.from([0x01, 0x55, 0x12, 0x20]);
const CMS_CID_BYTES = CMS_CID_PREFIX.length + 32;
/** `b` and 58 base32 characters: 36 bytes. */
const CMS_CID_TEXT = /^b[a-z2-7]{58}$/;

/** Lower-case RFC 4648 base32, no padding. */
function toBase32(bytes: Buffer): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = ((value << 8) | bytes[i]) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

/** The whole bytes of base32 text (spare trailing bits dropped); null if not base32. */
function fromBase32(text: string): Buffer | null {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = ((value << 5) | index) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * A raw-codec sha2-256 CIDv1 in canonical base32 text (`bafkrei...`). The
 * last character carries two spare bits; text with them set names the same
 * bytes but is not canonical and is refused, as the profile site index
 * refuses it: the text must be what its bytes encode to.
 */
export function isCmsCid(text: string): boolean {
  if (!CMS_CID_TEXT.test(text)) return false;
  const bytes = fromBase32(text.slice(1));
  return (
    bytes !== null &&
    bytes.length === CMS_CID_BYTES &&
    bytes.subarray(0, CMS_CID_PREFIX.length).equals(CMS_CID_PREFIX) &&
    `b${toBase32(bytes)}` === text
  );
}

function cmsCid(value: string | undefined): string | null {
  return value !== undefined && isCmsCid(value) ? value : null;
}

/** The profile site from its three keys; a lone or malformed CID is left out. */
export function profileDocCms(
  fields: Record<string, string>
): ProfileDocCms | null {
  const publication = cmsCid(fields['cms.primary.publication']);
  const pkg = cmsCid(fields['cms.primary.package']);
  const archive = cmsCid(fields['cms.archive']);
  const primary = publication && pkg ? { publication, package: pkg } : null;
  return primary || archive ? { primary, archive } : null;
}

function nonEmpty(value: string | undefined): string | null {
  return value !== undefined && value.length > 0 ? value : null;
}

// The chain editor stores the bare raw SHA-256 CID, in the same canonical
// form as profile site files. Picture consumers expect an IPFS URL.
function avatarUrl(value: string | null): string | null {
  return value !== null && isCmsCid(value) ? `ipfs://${value}` : value;
}

/**
 * The widths of the 6529.io columns a document's values go to, in
 * characters. A TEXT column holds 65,535 bytes: 16,000 characters fit at
 * four bytes each.
 */
export const PROFILE_DOC_WIDTHS = {
  displayName: 100,
  text: 16_000,
  classification: 255,
  subClassification: 255,
  statementType: 250
} as const;

const CLASSIFICATIONS = new Set<string>(Object.values(ProfileClassification));
/** A document written after the import: SAFETY and FORMAT checks. */
const EVERY_CHECK: DocChecks = { imported: false };
const STATEMENT_GROUPS = new Set<string>(Object.values(CicStatementGroup));

/** Counts kept while mapping a document, for the run's report. */
export interface ProfileDocTally {
  /** Bios left out for being longer than their column (16,000 characters). */
  biosTooLong: number;
}

/**
 * The 6529.io columns from a document's fields. Statements are
 * `statement.<group>.<type>.<n>` with an optional `....<n>.comment`,
 * in n order within a group and type; `bio` is the first GENERAL/BIO
 * statement (the import writes it so). A value 6529.io can't hold (longer
 * than its column, or a classification or statement group it doesn't know),
 * or one the API's checks refuse (`profile-doc-checks.ts`: the avatar,
 * banners, website and statements; SAFETY for every document, FORMAT for
 * the statements other than the bio unless `checks.imported`), is left out
 * and named in `problems`. A bare raw avatar CID becomes an ipfs:// URL.
 * A bio left out for its length is also counted in `tally`. With
 * `checks.statements` false, no statement (the bio included) is read or
 * checked, and none is given back.
 */
export function toProfileDocFields(
  fields: Record<string, string>,
  problems: string[] = [],
  checks: DocChecks = EVERY_CHECK,
  tally?: ProfileDocTally
): ProfileDocFields {
  const fit = (
    name: string,
    value: string | null,
    width: number
  ): string | null => {
    if (value === null || value.length <= width) return value;
    problems.push(`${name}: ${value.length} characters, over ${width}`);
    return null;
  };
  const statements: (NamedDocStatement & { order: number })[] = [];
  const statement = (
    name: string,
    group: string,
    type: string,
    value: string,
    comment: string | null,
    order: number
  ) => {
    if (!STATEMENT_GROUPS.has(group)) {
      problems.push(`${name}: no statement group ${group} on 6529.io`);
      return;
    }
    if (
      fit(`${name} type`, type, PROFILE_DOC_WIDTHS.statementType) === null ||
      fit(name, value, PROFILE_DOC_WIDTHS.text) === null
    ) {
      // A bio over its column is the one value a person paid for that the
      // mirror can't hold: counted, beside its problem.
      if (
        tally &&
        group === 'GENERAL' &&
        type === 'BIO' &&
        value.length > PROFILE_DOC_WIDTHS.text
      ) {
        tally.biosTooLong++;
      }
      return;
    }
    statements.push({
      name,
      group,
      type,
      value,
      comment: fit(`${name}.comment`, comment, PROFILE_DOC_WIDTHS.text),
      order
    });
  };
  const readStatements = checks.statements !== false;
  if (readStatements && fields.bio) {
    statement('bio', 'GENERAL', 'BIO', fields.bio, null, -1);
  }
  for (const [key, value] of readStatements ? Object.entries(fields) : []) {
    const match = STATEMENT_KEY.exec(key);
    if (!match || !value) continue;
    statement(
      key,
      match[1],
      match[2],
      value,
      nonEmpty(fields[`${key}.comment`]),
      Number(match[3])
    );
  }
  statements.sort(
    (a, b) =>
      (a.group < b.group ? -1 : Number(a.group > b.group)) ||
      (a.type < b.type ? -1 : Number(a.type > b.type)) ||
      a.order - b.order
  );
  const classification = nonEmpty(fields.classification);
  if (classification !== null && !CLASSIFICATIONS.has(classification)) {
    problems.push(
      `classification: ${classification.slice(0, 50)} isn't one 6529.io has`
    );
  }
  const { text } = PROFILE_DOC_WIDTHS;
  const accepted = (
    name: string,
    value: string | null,
    refusal: (value: string) => string | null
  ): string | null => {
    const refused = value === null ? null : refusal(value);
    if (refused === null) return value;
    problems.push(`${name}: ${refused}`);
    return null;
  };
  const banners = checkedBanners(
    {
      banner1: fit('banner1', nonEmpty(fields.banner1), text),
      banner2: fit('banner2', nonEmpty(fields.banner2), text)
    },
    problems
  );
  return {
    displayName: fit(
      'displayName',
      nonEmpty(fields.displayName),
      PROFILE_DOC_WIDTHS.displayName
    ),
    pfp: accepted(
      'avatar',
      avatarUrl(fit('avatar', nonEmpty(fields.avatar), text)),
      avatarRefusal
    ),
    banner1: banners.banner1,
    banner2: banners.banner2,
    website: accepted(
      'website',
      fit('website', nonEmpty(fields.website), text),
      websiteRefusal
    ),
    classification:
      classification !== null && CLASSIFICATIONS.has(classification)
        ? classification
        : null,
    subClassification: fit(
      'subClassification',
      nonEmpty(fields.subClassification),
      PROFILE_DOC_WIDTHS.subClassification
    ),
    statements: readStatements
      ? checkedStatements(
          statements.map(({ order: _order, ...rest }) => rest),
          problems,
          checks
        )
      : [],
    cms: profileDocCms(fields)
  };
}

export const EMPTY_PROFILE_DOC_FIELDS: ProfileDocFields = {
  displayName: null,
  pfp: null,
  banner1: null,
  banner2: null,
  website: null,
  classification: null,
  subClassification: null,
  statements: [],
  cms: null
};

/**
 * Raw values from an identity's own import document, used to exempt
 * unchanged values in post-import documents from FORMAT checks (never
 * from SAFETY checks).
 *
 * Known gap: values carried over from an identity that was merged away are
 * not exempt.
 */
export function toImportExemptions(
  fields: Record<string, string>
): ImportExemptions {
  const statements: ProfileDocStatement[] = [];
  if (fields.bio) {
    statements.push({
      group: CicStatementGroup.GENERAL,
      type: 'BIO',
      value: fields.bio,
      comment: null
    });
  }
  for (const [key, value] of Object.entries(fields)) {
    const match = STATEMENT_KEY.exec(key);
    if (!match || !value) continue;
    const [, group, type] = match;
    if (!STATEMENT_GROUPS.has(group)) continue;
    statements.push({
      group,
      type,
      value,
      comment: nonEmpty(fields[`${key}.comment`])
    });
  }
  return {
    avatar: avatarUrl(nonEmpty(fields.avatar)),
    banners: {
      banner1: nonEmpty(fields.banner1),
      banner2: nonEmpty(fields.banner2)
    },
    statements
  };
}

/**
 * A height as the gateway writes it: a whole number from 0, or its digits;
 * null for anything else (null, "", a float, a negative number, text).
 */
export function strictInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d{1,15}$/.test(value)) {
    return Number(value);
  }
  return null;
}

/**
 * Whether an identity's profile document is the one the identity import
 * wrote, from the chain alone, so every run and the rebuilder decide alike:
 * its Profile record is version 1 (the number, or the string "1") and was
 * written at or below the import's done height. No identity existed before
 * the import, identity operations are refused while it runs, and
 * PROFILE_REPLACE counts the version up from 1, so below the done height
 * only the import writes version 1 records. The import's start height is
 * not read: a gateway can leave it out, or report a later one after a
 * restart from a checkpoint, and it bounds nothing more.
 *
 * In the block the import completed in, its units run before that block's
 * transactions, and a person's own version 1 there (an IDENTITY_CREATE with
 * a document, or a first PROFILE_REPLACE where the import wrote none) is
 * taken as the import's too, without asking the gateway for the import's
 * document list (the profile site follower does ask): the SAFETY checks
 * still apply to it, only the FORMAT checks are skipped. The caller decides
 * what to do while the done height is unknown (`done` null): this says no.
 */
export function isImportedProfileDoc(
  identity: Pick<ChainIdentity, 'profile'>,
  done: number | null
): boolean {
  const profile = identity.profile as {
    readonly version?: unknown;
    readonly updatedHeight?: unknown;
  } | null;
  if (!profile || done === null) return false;
  const height = strictInteger(profile.updatedHeight);
  return (
    (profile.version === 1 || profile.version === '1') &&
    height !== null &&
    height <= done
  );
}
