import {
  IDENTITY_CONTENT_BLOCKS_TABLE,
  IDENTITY_CONTENT_PINS_TABLE,
  IDENTITY_CONTENT_UPLOADS_TABLE,
  IDENTITY_CONTENT_WATCH_STATE_TABLE
} from '@/constants';
import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type IdentityContentKind = 'profile_doc' | 'image';

/**
 * `pending` waits to be pinned; `pinned` is on 6529's IPFS node; `failed`
 * gave up after its tries; `refused` can't be pinned as named (not a raw
 * CID, too large, bytes missing or not matching); `blocked` is on the block
 * list; `released` was replaced over 30 days ago and may be unpinned.
 */
export type IdentityContentPinStatus =
  | 'pending'
  | 'pinned'
  | 'failed'
  | 'refused'
  | 'blocked'
  | 'released';

/**
 * Content a chain record names, which 6529's IPFS node keeps so anyone can
 * fetch it. An index of the chain: a rebuild from empty refills it from the
 * change feed.
 */
@Entity(IDENTITY_CONTENT_PINS_TABLE)
export class IdentityContentPinEntity {
  /** CIDv1, raw codec, sha2-256, base32. */
  @PrimaryColumn({ type: 'varchar', length: 100 })
  readonly cid!: string;

  @Column({ type: 'varchar', length: 20 })
  readonly kind!: IdentityContentKind;

  /** The principal whose record names it. */
  @Index('identity_content_pins_principal_idx')
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly principal!: string | null;

  /** The height of the record that named it last. */
  @Column({ type: 'bigint' })
  readonly named_height!: number;

  /** Block time the principal's record stopped naming it; null while named. */
  @Column({ type: 'bigint', nullable: true, default: null })
  readonly replaced_at!: number | null;

  @Index('identity_content_pins_status_idx')
  @Column({ type: 'varchar', length: 20 })
  readonly status!: IdentityContentPinStatus;

  @Column({ type: 'int', nullable: true, default: null })
  readonly size!: number | null;

  @Column({ type: 'int', default: 0 })
  readonly attempts!: number;

  @Column({ type: 'varchar', length: 200, nullable: true, default: null })
  readonly last_error!: string | null;

  @Column({ type: 'bigint', nullable: true, default: null })
  readonly pinned_at!: number | null;

  /** When it was linked into the node's announced folder, if it was. */
  @Column({ type: 'bigint', nullable: true, default: null })
  readonly linked_at!: number | null;

  @Column({ type: 'bigint' })
  readonly updated_at!: number;
}

/** How far a content watcher has read the change feed. */
@Entity(IDENTITY_CONTENT_WATCH_STATE_TABLE)
export class IdentityContentWatchStateEntity {
  @PrimaryColumn({ type: 'varchar', length: 50 })
  readonly name!: string;

  /** The next height to read. */
  @Column({ type: 'bigint' })
  readonly next_height!: number;

  @Column({ type: 'bigint' })
  readonly updated_at!: number;

  @Column({ type: 'varchar', length: 500, nullable: true, default: null })
  readonly last_error!: string | null;
}

/**
 * `pass` cleared screening; `hold` waits for review; `refuse` failed it;
 * `unavailable` found no screening to ask; `blocked` is on the block list;
 * `invalid` failed the checks before screening.
 */
export type IdentityContentVerdict =
  | 'pass'
  | 'hold'
  | 'refuse'
  | 'unavailable'
  | 'blocked'
  | 'invalid';

/**
 * One upload to the identity content intake and what screening said. The
 * bytes are not kept here: only content that passed is pinned.
 */
@Entity(IDENTITY_CONTENT_UPLOADS_TABLE)
export class IdentityContentUploadEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly id!: string;

  @Index('identity_content_uploads_cid_idx')
  @Column({ type: 'varchar', length: 100 })
  readonly cid!: string;

  @Column({ type: 'varchar', length: 20 })
  readonly kind!: IdentityContentKind;

  @Column({ type: 'varchar', length: 50 })
  readonly content_type!: string;

  @Column({ type: 'int' })
  readonly size!: number;

  @Index('identity_content_uploads_profile_idx')
  @Column({ type: 'varchar', length: 100 })
  readonly profile_id!: string;

  @Column({ type: 'varchar', length: 20 })
  readonly verdict!: IdentityContentVerdict;

  /** The screening provider that answered, if one did. */
  @Column({ type: 'varchar', length: 50, nullable: true, default: null })
  readonly provider!: string | null;

  /** The provider's reference for the check, for review and reports. */
  @Column({ type: 'varchar', length: 200, nullable: true, default: null })
  readonly provider_ref!: string | null;

  /** A short reason code; never the content. */
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly reason!: string | null;

  @Column({ type: 'bigint' })
  readonly created_at!: number;

  @Column({ type: 'bigint', nullable: true, default: null })
  readonly pinned_at!: number | null;
}

/**
 * A CID 6529 refuses to show or store. The list goes to nodes through the
 * signed release feed; 6529.io and its IPFS service refuse what is on it.
 */
@Entity(IDENTITY_CONTENT_BLOCKS_TABLE)
export class IdentityContentBlockEntity {
  @PrimaryColumn({ type: 'varchar', length: 100 })
  readonly cid!: string;

  /** A category code; the published list carries no reasons. */
  @Column({ type: 'varchar', length: 50 })
  readonly reason!: string;

  /** For moderators only; never published. */
  @Column({ type: 'varchar', length: 500, nullable: true, default: null })
  readonly note!: string | null;

  @Column({ type: 'varchar', length: 100 })
  readonly added_by!: string;

  @Column({ type: 'bigint' })
  readonly added_at!: number;

  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly removed_by!: string | null;

  @Column({ type: 'bigint', nullable: true, default: null })
  readonly removed_at!: number | null;
}
