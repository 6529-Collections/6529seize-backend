import { randomUUID } from 'node:crypto';
import { detectProfilePictureFormat } from '@/api/profiles/profile-picture-ipfs-upload';
import {
  IdentityContentKind,
  IdentityContentUploadEntity,
  IdentityContentVerdict
} from '@/entities/IIdentityContent';
import {
  decodeProfileDoc,
  PROFILE_DOC_SCHEMA
} from '@/identity-chain-mirror/profile-doc';
import { IdentityContentDb } from '@/identity-content/identity-content.db';
import { IpfsAddPinner } from '@/identity-content/ipfs-add-pinner';
import {
  MAX_IMAGE_BYTES,
  MAX_PROFILE_DOC_BYTES,
  rawCidOf,
  rawCidText
} from '@/identity-content/raw-cid';
import {
  ScreeningGate,
  ScreeningVerdict,
  screenFailingClosed
} from '@/identity-content/screening-gate';
import { describeImageContainer } from '@/media/metadata-strip/lossless-metadata-strip';
import { cidHex } from '@/chain-gateway/chain-gateway.client';

/** Image types the intake takes; never SVG. */
export const INTAKE_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
] as const;

/** Uploads one profile may make in an hour, held or not. */
export const UPLOADS_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;

/** Document keys whose value may be a raw CID naming an image. */
const IMAGE_KEYS = ['avatar', 'banner1', 'banner2'];

/**
 * The intake's answer, as the HTTP route gives it: 200 stored (the CID is
 * answered only then), 202 held for review, or an error.
 */
export type IntakeAnswer =
  | {
      readonly status: 200;
      readonly body:
        | { status: 'stored'; cid: string; size: number; content_type: string }
        | { status: 'stored'; cid: string; cid_hex: string; size: number };
    }
  | { readonly status: 202; readonly body: { status: 'held' } }
  | {
      readonly status: 400 | 413 | 422 | 429 | 451 | 503;
      readonly body: { error: string; blocks?: string[]; keys?: string[] };
    };

export type IntakeDb = Pick<
  IdentityContentDb,
  | 'blockedOf'
  | 'recordUpload'
  | 'markUploadPinned'
  | 'passedUpload'
  | 'countUploadsSince'
>;

/**
 * The CID a picture value names for the screened-picture check: a raw CID
 * (base32 or the chain's hex), or `ipfs://` with one, alone. Null: not
 * IPFS content. `unscreenable`: an IPFS link to anything else (another
 * kind of CID, a path), which no upload here could have screened.
 */
export function pictureCidOf(value: string): string | null | 'unscreenable' {
  const raw = rawCidText(value);
  if (raw) return raw;
  const link = /^ipfs:\/\/(?:ipfs\/)?(.*)$/i.exec(value.trim());
  if (!link) return null;
  return rawCidText(link[1]) ?? 'unscreenable';
}

interface IntakeDeps {
  readonly db: IntakeDb;
  readonly gate: ScreeningGate;
  /** Null when no IPFS API is set: nothing can be stored, so 503. */
  readonly pinner: Pick<IpfsAddPinner, 'pin'> | null;
  /**
   * The chain principal of a 6529.io profile, or null if it has none.
   * A document is taken only for its uploader's own principal.
   */
  readonly principalOf: (profileId: string) => Promise<string | null>;
  readonly now?: () => number;
  readonly newId?: () => string;
}

/**
 * Takes identity content for the chain: pictures and profile documents.
 * It fails closed: content is pinned, and its CID answered, only after the
 * screening gate says pass. The disabled gate returns 503. When enabled, the gate validates image
 * formats and profile fields and applies bio moderation. The
 * bytes are never kept for content that didn't pass.
 */
export class IdentityContentIntake {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: IntakeDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  async submitImage(input: {
    readonly profileId: string;
    readonly contentType: string;
    readonly bytes: Buffer;
  }): Promise<IntakeAnswer> {
    const type = input.contentType.split(';')[0].trim().toLowerCase();
    if (!(INTAKE_IMAGE_TYPES as readonly string[]).includes(type)) {
      return { status: 400, body: { error: 'bad_type' } };
    }
    if (input.bytes.length === 0) {
      return { status: 400, body: { error: 'empty' } };
    }
    if (input.bytes.length > MAX_IMAGE_BYTES) {
      return { status: 413, body: { error: 'too_large' } };
    }
    const format = detectProfilePictureFormat(input.bytes);
    if (!format || format.contentType !== type) {
      return { status: 400, body: { error: 'bad_type' } };
    }
    let metadata: readonly string[];
    try {
      metadata = describeImageContainer(
        input.bytes,
        format.container
      ).metadataBlocks;
    } catch {
      return { status: 400, body: { error: 'bad_image' } };
    }
    if (metadata.length) {
      return {
        status: 400,
        body: { error: 'metadata', blocks: Array.from(metadata) }
      };
    }
    const answer = await this.take('image', type, input);
    if (answer.status !== 200) return answer;
    return {
      status: 200,
      body: {
        status: 'stored',
        cid: answer.cid,
        size: input.bytes.length,
        content_type: type
      }
    };
  }

  async submitDoc(input: {
    readonly profileId: string;
    readonly bytes: Buffer;
  }): Promise<IntakeAnswer> {
    if (input.bytes.length === 0) {
      return { status: 400, body: { error: 'empty' } };
    }
    if (input.bytes.length > MAX_PROFILE_DOC_BYTES) {
      return { status: 413, body: { error: 'too_large' } };
    }
    const principal = ceDocPrincipal(input.bytes);
    let fields: Record<string, string>;
    try {
      fields = decodeProfileDoc(input.bytes);
    } catch {
      return { status: 400, body: { error: 'not_a_profile_doc' } };
    }
    if (principal === null) {
      return { status: 400, body: { error: 'not_a_profile_doc' } };
    }
    const own = await this.deps.principalOf(input.profileId);
    if (!own || own.toLowerCase() !== principal) {
      return { status: 422, body: { error: 'not_your_identity' } };
    }
    const unscreened: string[] = [];
    for (const key of IMAGE_KEYS) {
      const value = fields[key];
      const cid = value ? pictureCidOf(value) : null;
      if (
        cid === 'unscreenable' ||
        (cid !== null && !(await this.deps.db.passedUpload(cid)))
      ) {
        unscreened.push(key);
      }
    }
    if (unscreened.length) {
      return {
        status: 422,
        body: { error: 'unscreened_image', keys: unscreened }
      };
    }
    const answer = await this.take(
      'profile_doc',
      'application/octet-stream',
      input
    );
    if (answer.status !== 200) return answer;
    return {
      status: 200,
      body: {
        status: 'stored',
        cid: answer.cid,
        cid_hex: cidHex(answer.cid),
        size: input.bytes.length
      }
    };
  }

  /**
   * The steps both kinds share once their own checks passed: the block
   * list, the hourly limit, screening, then the pin. Every upload that
   * reaches screening is recorded with its verdict.
   */
  private async take(
    kind: IdentityContentKind,
    contentType: string,
    input: { readonly profileId: string; readonly bytes: Buffer }
  ): Promise<
    { status: 200; cid: string } | Exclude<IntakeAnswer, { status: 200 }>
  > {
    const cid = rawCidOf(input.bytes);
    const nowMs = this.now();
    if ((await this.deps.db.blockedOf([cid])).has(cid)) {
      await this.record(kind, contentType, input, cid, 'blocked', null, nowMs);
      return { status: 451, body: { error: 'blocked' } };
    }
    const recent = await this.deps.db.countUploadsSince(
      input.profileId,
      nowMs - HOUR_MS
    );
    if (recent >= UPLOADS_PER_HOUR) {
      return { status: 429, body: { error: 'too_many' } };
    }
    const verdict: ScreeningVerdict = this.deps.pinner
      ? await screenFailingClosed(this.deps.gate, {
          kind,
          cid,
          contentType,
          bytes: input.bytes,
          profileId: input.profileId
        })
      : { verdict: 'unavailable', reason: 'no_ipfs_api' };
    if (verdict.verdict !== 'pass') {
      await this.record(
        kind,
        contentType,
        input,
        cid,
        verdict.verdict,
        verdict,
        nowMs
      );
      switch (verdict.verdict) {
        case 'hold':
          return { status: 202, body: { status: 'held' } };
        case 'refuse':
          return { status: 422, body: { error: 'refused' } };
        default:
          return { status: 503, body: { error: 'screening_unavailable' } };
      }
    }
    // A block can arrive while screening is in progress.
    if ((await this.deps.db.blockedOf([cid])).has(cid)) {
      await this.record(kind, contentType, input, cid, 'blocked', null, nowMs);
      return { status: 451, body: { error: 'blocked' } };
    }
    // Recorded before the pin, so nothing is stored that isn't recorded;
    // it counts as passed only once marked pinned.
    const id = await this.record(
      kind,
      contentType,
      input,
      cid,
      'pass',
      verdict,
      nowMs
    );
    let pinned = false;
    try {
      const [outcome] = await this.deps.pinner!.pin([
        { cid, bytes: input.bytes }
      ]);
      pinned = outcome?.status === 'pinned';
    } catch {
      // The node answered another CID for these bytes: not stored.
    }
    if (!pinned) {
      return { status: 503, body: { error: 'store_unavailable' } };
    }
    await this.deps.db.markUploadPinned(id, this.now());
    return { status: 200, cid };
  }

  /** Records an upload and its verdict; returns its id. */
  private async record(
    kind: IdentityContentKind,
    contentType: string,
    input: { readonly profileId: string; readonly bytes: Buffer },
    cid: string,
    verdict: IdentityContentVerdict,
    answer: ScreeningVerdict | null,
    createdAt: number
  ): Promise<string> {
    const id = this.newId();
    const upload: IdentityContentUploadEntity = {
      id,
      cid,
      kind,
      content_type: contentType,
      size: input.bytes.length,
      profile_id: input.profileId,
      verdict,
      provider: answer && 'provider' in answer ? answer.provider : null,
      provider_ref: answer && 'ref' in answer ? (answer.ref ?? null) : null,
      reason:
        answer && 'reason' in answer
          ? ((answer.reason ?? null)?.slice(0, 100) ?? null)
          : null,
      created_at: createdAt,
      pinned_at: null
    };
    await this.deps.db.recordUpload(upload);
    return id;
  }
}

/**
 * The principal (0x and 64 hex) a CE ProfileDoc.v1 names, from its header;
 * null for any other bytes.
 */
export function ceDocPrincipal(bytes: Buffer): string | null {
  if (bytes.length < 4) return null;
  const schemaLength = bytes.readUInt32BE(0);
  if (schemaLength > 64 || bytes.length < 4 + schemaLength + 32) return null;
  const schema = bytes.subarray(4, 4 + schemaLength).toString('utf8');
  if (schema !== PROFILE_DOC_SCHEMA) return null;
  const start = 4 + schemaLength;
  return `0x${bytes.subarray(start, start + 32).toString('hex')}`;
}
