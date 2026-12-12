import {
  ADDRESS_CONSOLIDATION_KEY,
  DEVICE_GRANTS_TABLE,
  E2EE_BACKUPS_TABLE,
  E2EE_BLOB_CHUNKS_TABLE,
  E2EE_BLOBS_TABLE,
  E2EE_DEVICES_TABLE,
  E2EE_GROUP_EPOCHS_TABLE,
  E2EE_GROUP_ROSTER_TABLE,
  E2EE_GROUPS_TABLE,
  E2EE_KEY_PACKAGES_TABLE,
  E2EE_LOG_TABLE,
  E2EE_PQ_ENROLMENTS_TABLE,
  E2EE_PQ_GRANTS_TABLE,
  E2EE_PQ_IDENTITY_REVISIONS_TABLE,
  E2EE_PQ_REQUESTS_TABLE,
  E2EE_PUSH_THROTTLE_TABLE,
  E2EE_RATE_COUNTERS_TABLE,
  E2EE_REPORT_ACCESS_LOG_TABLE,
  E2EE_REPORTS_TABLE,
  E2EE_WELCOME_DELIVERIES_TABLE,
  E2EE_WELCOMES_TABLE,
  IDENTITIES_TABLE,
  PROFILES_TABLE
} from '@/constants/db-tables';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import { E2EE_PUSH_THROTTLE_MS, E2EE_RETENTION } from '@/e2ee/e2ee.constants';
import { E2eeStoredBlobRef } from '@/e2ee/e2ee-blob-store';
import { E2EE_ZERO_32 } from '@/e2ee/e2ee-digests';
import { fromMysqlBase64 } from '@/e2ee/e2ee-encoding';
import {
  E2eeBlobEntity,
  E2eeDeviceEntity,
  E2eeGroupEntity,
  E2eeGroupRosterEntity,
  E2eeLogEntity,
  E2eePqEnrolmentEntity,
  E2eePqGrantEntity,
  E2eePqRequestEntity,
  E2eeReportAccessEntity,
  E2eeReportEntity,
  E2eeWelcomeEntity
} from '@/entities/IE2ee';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '@/sql-executor';

import { createHash } from 'node:crypto';
import {
  PQ_REQUEST_GUARDS,
  pqGuardUpperBoundMs,
  pqRevisionKey
} from './e2ee-pq-request-guards';

export type E2eeDeviceRow = E2eeDeviceEntity;
export type E2eePqRequestRow = E2eePqRequestEntity;
export type E2eePqRequestStatus = E2eePqRequestRow['status'];

export interface E2eePqRequestSnapshot {
  /** Conservative writer-observed age of this exact guarded membership. */
  wallet_history_ms: number;
  primary_history_ms: number;
  primary_wallet: string;
  wallets: string[];
  /** Active at the writer clock, for enrollment and positive signatures. */
  device_keys: string[];
  devices: Pick<
    E2eeDeviceRow,
    'device_key' | 'wallet' | 'created_at' | 'expires_at_seconds'
  >[];
  /** Lock-time continuity only. An expired original device can still object. */
  unrevoked_devices: E2eePqRequestSnapshot['devices'];
  revision: string;
}

/** How a device was registered; written on every registration or renewal. */
type E2eeDeviceRegistrationFields = Pick<
  E2eeDeviceEntity,
  | 'registered_client_type'
  | 'registered_binding'
  | 'registered_request_origin'
  | 'registered_session_id'
>;

const NO_REGISTRATION_RECORD: Required<E2eeDeviceRegistrationFields> = {
  registered_client_type: null,
  registered_binding: null,
  registered_request_origin: null,
  registered_session_id: null
};
/** How many active devices of a profile share one suite description. */
export type E2eeDeviceSuiteCountRow = Pick<
  E2eeDeviceEntity,
  'profile_id' | 'grant_version' | 'ciphersuite' | 'ciphersuites'
> & { readonly cnt: number };
export type E2eeGroupRow = E2eeGroupEntity;
export type E2eeRosterRow = E2eeGroupRosterEntity;
export type E2eeBlobRow = E2eeBlobEntity;
/** `storage` (an E2eeBlobStorage) defaults to `mysql`, with no location. */
export type E2eeBlobInsert = Omit<
  E2eeBlobRow,
  'storage' | 'storage_location'
> & {
  readonly storage?: string;
  readonly storage_location?: string | null;
};

/** An expired blob as retention sees it. */
export type E2eeExpiredBlobRow = E2eeStoredBlobRef & {
  readonly storage: string;
  readonly storage_location: string | null;
};

/**
 * Deletes the stored bytes of expired blobs and returns the ids whose bytes
 * are gone; only those rows are deleted.
 */
export type E2eeBlobBytesDeleter = (
  blobs: readonly E2eeExpiredBlobRow[]
) => Promise<readonly string[]>;

/** A complete MySQL blob that the S3 migration may move. */
export interface E2eeMigratableBlobRow {
  readonly blob_id: string;
  readonly size: number;
  readonly chunk_count: number;
}

export interface E2eeBlobChunkBytesRow {
  readonly chunk_index: number;
  readonly size: number;
  readonly data_b64: string | null;
}

export interface E2eeBlobStorageInventoryRow {
  readonly storage: string;
  readonly complete: boolean;
  readonly blobs: number;
  readonly bytes: number;
}

export type E2eeLogMetaRow = Omit<E2eeLogEntity, 'data'>;
export type E2eeLogInsert = E2eeLogEntity;

export type E2eeRosterRemovalKind = 'commit' | 'leave' | 'revoke' | 'repair';

/** A stored report as trust and safety reads it (body as base64). */
export interface E2eeReviewReportRow {
  readonly id: string;
  readonly group_handle: string;
  readonly epoch: number;
  readonly body_b64: string;
  readonly signature: string;
  readonly sender_device_key: string;
  readonly sender_profile_id: string | null;
  readonly reporter_device_key: string;
  readonly reporter_profile_id: string;
  readonly reason: string;
  readonly notes: string | null;
  readonly verified: number | boolean;
  readonly on_hold: number | boolean;
  readonly created_at: number;
}

const REVIEW_REPORT_COLUMNS = `id, group_handle, epoch, to_base64(body) as body_b64,
  signature, sender_device_key, sender_profile_id, reporter_device_key,
  reporter_profile_id, reason, notes, verified, on_hold, created_at`;

export interface E2eeRosterWindow {
  readonly joined_epoch: number;
  readonly removed_epoch: number | null;
}

export type E2eeWelcomeMetaRow = Omit<
  E2eeWelcomeEntity,
  'data' | 'ratchet_tree'
> & { readonly byte_length: number };

export interface E2eeWelcomeDataRow {
  readonly id: string;
  readonly data_b64: string;
  readonly ratchet_tree_b64: string | null;
}

export interface E2eeKeyPackageStatusRow {
  readonly device_key: string;
  readonly one_time_available: number;
  readonly last_resort_expires_at: number | null;
}

export interface E2eeClaimedKeyPackageRow {
  readonly id: number;
  readonly device_key: string;
  readonly data_b64: string;
  readonly last_resort: boolean;
}

export interface E2eeDeviceSuiteCensusRow {
  readonly grant_version: number;
  readonly ciphersuite: number;
  readonly ciphersuites: string | null;
  readonly cnt: number;
}

export interface E2eeKeyPackageInsert {
  readonly device_key: string;
  /** The KeyPackage's cipher_suite (read from its bytes). */
  readonly ciphersuite: number;
  readonly data: Buffer;
  readonly last_resort: boolean;
  readonly expires_at_seconds: number;
  readonly created_at: number;
}

export type E2eePqEnrolmentRow = E2eePqEnrolmentEntity;
export type E2eePqGrantRow = E2eePqGrantEntity;
/** A key grant without its 10 KB signature. */
export type E2eePqGrantMetaRow = Omit<E2eePqGrantEntity, 'signature'>;

const PQ_GRANT_META_COLUMNS = `seq, id, profile_id, enrolment_id, device_key,
  approval_key_hash, ciphersuites, issued_at_seconds, expires_at_seconds,
  signer_key_hash, signer_public_key, created_at`;

export interface E2eePqCensusRow {
  /** Profiles with an E2EE device seen in the window. */
  readonly active_profiles: number;
  /** Of those, profiles with a current post-quantum enrolment. */
  readonly enrolled_profiles: number;
}

export interface E2eeDeviceGroupRow {
  readonly group_handle: string;
  readonly epoch: number;
  readonly last_seq: number;
  readonly joined_epoch: number;
  readonly updated_at: number;
}

type Conn = ConnectionWrapper<unknown>;

function inList(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

/**
 * Database access for E2EE messaging. Reads outside a transaction use the
 * primary so that ordering checks never act on replica lag.
 */
export class E2eeDb extends LazyDbAccessCompatibleService {
  private opts(connection?: Conn): DbQueryOptions {
    return connection
      ? { wrappedConnection: connection }
      : { forcePool: DbPoolName.WRITE };
  }

  private async many<T>(
    sql: string,
    params: Record<string, unknown>,
    connection?: Conn
  ): Promise<T[]> {
    return this.db.execute<T>(sql, params, this.opts(connection));
  }

  private async one<T>(
    sql: string,
    params: Record<string, unknown>,
    connection?: Conn
  ): Promise<T | null> {
    return this.many<T>(sql, params, connection).then(
      (rows) => rows[0] ?? null
    );
  }

  private async write(
    sql: string,
    params: Record<string, unknown>,
    connection?: Conn
  ): Promise<number> {
    const result = await this.db.execute(sql, params, this.opts(connection));
    return this.db.getAffectedRows(result);
  }

  // ---------------------------------------------------------------- devices

  async getDevice(
    deviceKey: string,
    connection?: Conn
  ): Promise<E2eeDeviceRow | null> {
    return this.one<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE} where device_key = :deviceKey`,
      { deviceKey },
      connection
    );
  }

  async renameDevice(
    profileId: string,
    deviceKey: string,
    label: string,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `update ${E2EE_DEVICES_TABLE}
       set label = :label
       where device_key = :deviceKey and profile_id = :profileId and revoked_at is null`,
      { profileId, deviceKey, label },
      connection
    );
  }

  async lockDevice(
    deviceKey: string,
    connection: Conn
  ): Promise<E2eeDeviceRow | null> {
    return this.one<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE} where device_key = :deviceKey for update`,
      { deviceKey },
      connection
    );
  }

  async getDevices(
    deviceKeys: readonly string[],
    connection?: Conn
  ): Promise<E2eeDeviceRow[]> {
    if (!deviceKeys.length) return [];
    return this.many<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE} where device_key in (:deviceKeys)`,
      { deviceKeys: inList(deviceKeys) },
      connection
    );
  }

  async getActiveDevicesOfProfiles(
    profileIds: readonly string[],
    nowSeconds: number,
    connection?: Conn
  ): Promise<E2eeDeviceRow[]> {
    if (!profileIds.length) return [];
    return this.many<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE}
       where profile_id in (:profileIds)
         and revoked_at is null
         and expires_at_seconds > :nowSeconds
       order by profile_id, created_at, device_key`,
      { profileIds: inList(profileIds), nowSeconds },
      connection
    );
  }

  /** Active devices, plus devices revoked or expired within the window. */
  async getListableDevicesOfProfile(
    profileId: string,
    nowMs: number,
    windowMs: number,
    connection?: Conn
  ): Promise<E2eeDeviceRow[]> {
    const cutoffMs = nowMs - windowMs;
    return this.many<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE}
       where profile_id = :profileId
         and ((revoked_at is null and expires_at_seconds * 1000 > :cutoffMs)
           or revoked_at > :cutoffMs)
       order by created_at, device_key`,
      { profileId, cutoffMs },
      connection
    );
  }

  async getListableDevicesOfProfiles(
    profileIds: readonly string[],
    nowMs: number,
    windowMs: number
  ): Promise<E2eeDeviceRow[]> {
    if (!profileIds.length) return [];
    const cutoffMs = nowMs - windowMs;
    return this.many<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE}
       where profile_id in (:profileIds)
         and ((revoked_at is null and expires_at_seconds * 1000 > :cutoffMs)
           or revoked_at > :cutoffMs)
       order by profile_id, created_at, device_key`,
      { profileIds: inList(profileIds), cutoffMs }
    );
  }

  /**
   * Active devices of a profile; with `grantVersion`, only devices whose
   * grant has that version (v1 and v2 devices are limited separately while
   * both are honoured); with `seenSinceMs`, only devices last seen (or, for
   * rows without a last-seen time, created) at or after it.
   */
  async countActiveDevices(
    profileId: string,
    nowSeconds: number,
    connection: Conn,
    grantVersion?: number,
    seenSinceMs?: number
  ): Promise<number> {
    const row = await this.one<{ cnt: number }>(
      `select count(*) as cnt from ${E2EE_DEVICES_TABLE}
       where profile_id = :profileId
         and revoked_at is null
         and expires_at_seconds > :nowSeconds
         ${grantVersion === undefined ? '' : 'and grant_version = :grantVersion'}
         ${seenSinceMs === undefined ? '' : 'and coalesce(last_seen_at, created_at) >= :seenSinceMs'}`,
      {
        profileId,
        nowSeconds,
        grantVersion: grantVersion ?? null,
        seenSinceMs: seenSinceMs ?? null
      },
      connection
    );
    return Number(row?.cnt ?? 0);
  }

  /** Serializes device registration per profile (profiles row lock). */
  async lockProfile(profileId: string, connection: Conn): Promise<void> {
    await this.many(
      `select external_id from ${PROFILES_TABLE} where external_id = :profileId for update`,
      { profileId },
      connection
    );
  }

  /**
   * Lock the same profile rows as enrolment, grant and revocation writers.
   * Shared locks keep independent claims concurrent. Roster updates also
   * take admission locks, so acquire exclusive locks in one order up front.
   */
  async lockPqProfiles(
    ids: readonly string[],
    connection: Conn,
    mode: 'claim' | 'roster'
  ): Promise<void> {
    const profileIds = Array.from(new Set(ids));
    if (!profileIds.length) return;
    const locked = await this.many<{ external_id: string }>(
      `select external_id from ${PROFILES_TABLE}
       where external_id in (:profileIds) order by external_id
       ${mode === 'claim' ? 'for share' : 'for update'}`,
      { profileIds },
      connection
    );
    if (locked.length !== profileIds.length) {
      throw new Error('Cannot lock all encrypted chat profiles');
    }
  }

  /** An active generation is required before enrolling a backup-derived root. */
  async getActivePqBackupId(
    profileId: string,
    connection: Conn
  ): Promise<string | null> {
    const rows = await this.many<{ backup_id: string }>(
      `select backup_id from ${E2EE_BACKUPS_TABLE}
       where profile_id = :profileId and active = true limit 2`,
      { profileId },
      connection
    );
    return rows.length === 1 ? rows[0].backup_id : null;
  }

  async insertDevice(device: E2eeDeviceRow, connection: Conn): Promise<void> {
    await this.write(
      `insert into ${E2EE_DEVICES_TABLE} (
        device_key, profile_id, wallet, ciphersuite, grant_version,
        ciphersuites, issued_at_seconds,
        expires_at_seconds, origin, grant_id, wallet_signature, verified_via,
        label, platform, created_at, updated_at, last_seen_at, revoked_at,
        revoker_device_key, revocation_signed_at_seconds, revocation_signature,
        grant_message, registered_client_type, registered_binding,
        registered_request_origin, registered_session_id, notice_pending
      ) values (
        :device_key, :profile_id, :wallet, :ciphersuite, :grant_version,
        :ciphersuites, :issued_at_seconds,
        :expires_at_seconds, :origin, :grant_id, :wallet_signature,
        :verified_via, :label, :platform, :created_at, :updated_at,
        :last_seen_at, null, null, null, null, :grant_message,
        :registered_client_type, :registered_binding,
        :registered_request_origin, :registered_session_id, :grant_message is null
      )`,
      { ...NO_REGISTRATION_RECORD, ...device },
      connection
    );
  }

  async acknowledgeDeviceNotice(
    deviceKey: string,
    connection: Conn
  ): Promise<void> {
    const affectedRows = await this.write(
      `update ${E2EE_DEVICES_TABLE} set notice_pending = false
       where device_key = :deviceKey`,
      { deviceKey },
      connection
    );
    if (affectedRows !== 1) {
      throw new Error('Could not persist encrypted DM device acknowledgment');
    }
  }

  async renewDevice(
    device: Pick<
      E2eeDeviceRow,
      | 'device_key'
      | 'wallet'
      | 'ciphersuite'
      | 'grant_version'
      | 'ciphersuites'
      | 'issued_at_seconds'
      | 'expires_at_seconds'
      | 'origin'
      | 'grant_id'
      | 'wallet_signature'
      | 'verified_via'
      | 'platform'
      | 'updated_at'
      | 'grant_message'
    > &
      E2eeDeviceRegistrationFields,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `update ${E2EE_DEVICES_TABLE} set
        wallet = :wallet, ciphersuite = :ciphersuite,
        grant_version = :grant_version, ciphersuites = :ciphersuites,
        issued_at_seconds = :issued_at_seconds,
        expires_at_seconds = :expires_at_seconds, origin = :origin,
        grant_id = :grant_id, wallet_signature = :wallet_signature,
        grant_message = :grant_message,
        verified_via = :verified_via, platform = :platform,
        updated_at = :updated_at, last_seen_at = :updated_at,
        registered_client_type = :registered_client_type,
        registered_binding = :registered_binding,
        registered_request_origin = :registered_request_origin,
        registered_session_id = :registered_session_id
       where device_key = :device_key and revoked_at is null`,
      { ...NO_REGISTRATION_RECORD, ...device },
      connection
    );
  }

  async touchDevice(deviceKey: string, nowMs: number, intervalMs: number) {
    await this.write(
      `update ${E2EE_DEVICES_TABLE} set last_seen_at = :nowMs
       where device_key = :deviceKey
         and (last_seen_at is null or last_seen_at < :threshold)`,
      { deviceKey, nowMs, threshold: nowMs - intervalMs }
    );
  }

  /**
   * Locks a stored sign-in grant row for the rest of the transaction and
   * says whether it is still unrevoked (false when it is gone). Registration
   * through a combined grant checks it here, so a revocation either lands
   * first and blocks the device, or lands after and finds the device.
   */
  async lockUnrevokedLoginGrant(
    grantId: string,
    connection: Conn
  ): Promise<boolean> {
    const row = await this.one<{ revoked_at: number | string | null }>(
      `select revoked_at from ${DEVICE_GRANTS_TABLE} where id = :grantId for update`,
      { grantId },
      connection
    );
    return row !== null && row.revoked_at === null;
  }

  /**
   * The active device a combined sign-in grant registered, if any (for
   * revoking it together with that grant).
   */
  async getUnrevokedDeviceOfLoginGrant(
    grantId: string,
    connection?: Conn
  ): Promise<E2eeDeviceRow | null> {
    return this.one<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE}
       where grant_id = :grantId and grant_message is not null
         and revoked_at is null
       limit 1`,
      { grantId },
      connection
    );
  }

  /**
   * Revocation by 6529.io when the wallet's session revoked the combined
   * sign-in grant behind this device. It carries no device signature, so
   * other members treat it as unverified (D109 2.4); delivery stops at once.
   */
  async markDeviceRevokedByGrant(
    input: {
      readonly deviceKey: string;
      readonly revokedAtMs: number;
      readonly effectiveAtMs: number;
    },
    connection: Conn
  ): Promise<void> {
    await this.write(
      `update ${E2EE_DEVICES_TABLE} set
        pq_revoked_at = :effectiveAtMs,
        revoked_at = :revokedAtMs, updated_at = :revokedAtMs
       where device_key = :deviceKey and revoked_at is null`,
      { ...input },
      connection
    );
  }

  /**
   * Stores a signed revocation. A device 6529.io already revoked with its
   * sign-in grant keeps its revocation time and gains the signature, so
   * members can verify it; a stored signature is never replaced.
   */
  async markDeviceRevoked(
    input: {
      readonly deviceKey: string;
      readonly revokedAtMs: number;
      readonly effectiveAtMs: number;
      readonly revokerDeviceKey: string;
      readonly signedAtSeconds: number;
      readonly signature: string;
    },
    connection: Conn
  ): Promise<void> {
    await this.write(
      `update ${E2EE_DEVICES_TABLE} set
        pq_revoked_at = coalesce(pq_revoked_at, revoked_at, :effectiveAtMs),
        revoked_at = coalesce(revoked_at, :revokedAtMs),
        revoker_device_key = :revokerDeviceKey,
        revocation_signed_at_seconds = :signedAtSeconds,
        revocation_signature = :signature, updated_at = :revokedAtMs
       where device_key = :deviceKey and revocation_signature is null`,
      { ...input },
      connection
    );
  }

  // ----------------------------------------------------------- key packages

  async countOneTimeKeyPackages(
    deviceKey: string,
    nowSeconds: number,
    connection?: Conn
  ): Promise<number> {
    const row = await this.one<{ cnt: number }>(
      `select count(*) as cnt from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key = :deviceKey and last_resort = false
         and expires_at_seconds > :nowSeconds`,
      { deviceKey, nowSeconds },
      connection
    );
    return Number(row?.cnt ?? 0);
  }

  async getKeyPackageStatuses(
    deviceKeys: readonly string[],
    nowSeconds: number,
    connection?: Conn
  ): Promise<E2eeKeyPackageStatusRow[]> {
    if (!deviceKeys.length) return [];
    return this.many<E2eeKeyPackageStatusRow>(
      `select device_key,
         sum(case when last_resort = false then 1 else 0 end) as one_time_available,
         max(case when last_resort = true then expires_at_seconds else null end)
           as last_resort_expires_at
       from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key in (:deviceKeys) and expires_at_seconds > :nowSeconds
       group by device_key`,
      { deviceKeys: inList(deviceKeys), nowSeconds },
      connection
    );
  }

  async deleteExpiredKeyPackagesOfDevice(
    deviceKey: string,
    nowSeconds: number,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `delete from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key = :deviceKey and expires_at_seconds <= :nowSeconds`,
      { deviceKey, nowSeconds },
      connection
    );
  }

  /** The device's last-resort KeyPackage of one suite (one per suite). */
  async deleteLastResortKeyPackages(
    deviceKey: string,
    ciphersuite: number,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `delete from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key = :deviceKey and last_resort = true
         and ciphersuite = :ciphersuite`,
      { deviceKey, ciphersuite },
      connection
    );
  }

  /**
   * The device's own unclaimed one-time KeyPackages of these suites, when it
   * replaces its pool. Claimed ones are already gone from the table; the
   * last-resort KeyPackage is kept.
   */
  async deleteOneTimeKeyPackages(
    deviceKey: string,
    ciphersuites: readonly number[],
    connection: Conn
  ): Promise<void> {
    const suites = Array.from(new Set(ciphersuites));
    if (!suites.length) return;
    await this.write(
      `delete from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key = :deviceKey and last_resort = false
         and ciphersuite in (:suites)`,
      { deviceKey, suites },
      connection
    );
  }

  async deleteKeyPackagesOfDevice(
    deviceKey: string,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `delete from ${E2EE_KEY_PACKAGES_TABLE} where device_key = :deviceKey`,
      { deviceKey },
      connection
    );
  }

  async insertKeyPackages(
    rows: readonly E2eeKeyPackageInsert[],
    connection: Conn
  ): Promise<void> {
    if (!rows.length) return;
    const params: Record<string, unknown> = {};
    const values = rows.map((row, index) => {
      params[`d${index}`] = row.device_key;
      params[`b${index}`] = row.data;
      params[`l${index}`] = row.last_resort;
      params[`s${index}`] = row.ciphersuite;
      params[`e${index}`] = row.expires_at_seconds;
      params[`c${index}`] = row.created_at;
      return `(:d${index}, :b${index}, :l${index}, :s${index}, :e${index}, :c${index})`;
    });
    await this.write(
      `insert into ${E2EE_KEY_PACKAGES_TABLE}
        (device_key, data, last_resort, ciphersuite, expires_at_seconds,
         created_at)
       values ${values.join(', ')}`,
      params,
      connection
    );
  }

  private async lockOneTimeKeyPackagesByIds(
    ids: readonly number[],
    connection: Conn
  ): Promise<E2eeClaimedKeyPackageRow[]> {
    if (!ids.length) return [];
    return this.many<E2eeClaimedKeyPackageRow>(
      `select id, device_key, to_base64(data) as data_b64, last_resort
       from ${E2EE_KEY_PACKAGES_TABLE}
       where id in (:ids)
       for update skip locked`,
      { ids: [...ids] },
      connection
    );
  }

  private async lockOldestOneTimeKeyPackage(
    deviceKey: string,
    ciphersuite: number,
    nowSeconds: number,
    connection: Conn
  ): Promise<E2eeClaimedKeyPackageRow | null> {
    return this.one<E2eeClaimedKeyPackageRow>(
      `select id, device_key, to_base64(data) as data_b64, last_resort
       from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key = :deviceKey and last_resort = false
         and ciphersuite = :ciphersuite
         and expires_at_seconds > :nowSeconds
       order by id
       limit 1
       for update skip locked`,
      { deviceKey, ciphersuite, nowSeconds },
      connection
    );
  }

  /**
   * Pops the oldest unexpired one-time KeyPackage of `ciphersuite` of each
   * device (FIFO). Runs in a READ COMMITTED transaction; rows locked by a
   * concurrent claimer are skipped and that device falls back to a
   * per-device pop.
   */
  async claimOneTimeKeyPackages(
    deviceKeys: readonly string[],
    ciphersuite: number,
    nowSeconds: number,
    connection: Conn
  ): Promise<Map<string, E2eeClaimedKeyPackageRow>> {
    const claimed = new Map<string, E2eeClaimedKeyPackageRow>();
    if (!deviceKeys.length) return claimed;
    const oldest = await this.many<{ id: number }>(
      `select min(id) as id from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key in (:deviceKeys) and last_resort = false
         and ciphersuite = :ciphersuite
         and expires_at_seconds > :nowSeconds
       group by device_key`,
      { deviceKeys: inList(deviceKeys), ciphersuite, nowSeconds },
      connection
    );
    const locked = await this.lockOneTimeKeyPackagesByIds(
      oldest.map((row) => Number(row.id)),
      connection
    );
    for (const row of locked) claimed.set(row.device_key, row);
    // Fallback pops share the transaction's connection, which runs them in
    // order; they are issued together rather than awaited one by one.
    const fallbacks = await Promise.all(
      inList(deviceKeys)
        .filter((deviceKey) => !claimed.has(deviceKey))
        .map((deviceKey) =>
          this.lockOldestOneTimeKeyPackage(
            deviceKey,
            ciphersuite,
            nowSeconds,
            connection
          )
        )
    );
    for (const row of fallbacks) {
      if (row) claimed.set(row.device_key, row);
    }
    const ids = Array.from(claimed.values()).map((row) => Number(row.id));
    if (ids.length) {
      await this.write(
        `delete from ${E2EE_KEY_PACKAGES_TABLE} where id in (:ids)`,
        { ids },
        connection
      );
    }
    return claimed;
  }

  async getLastResortKeyPackages(
    deviceKeys: readonly string[],
    ciphersuite: number,
    nowSeconds: number,
    connection?: Conn
  ): Promise<Map<string, E2eeClaimedKeyPackageRow>> {
    if (!deviceKeys.length) return new Map();
    const rows = await this.many<E2eeClaimedKeyPackageRow>(
      `select id, device_key, to_base64(data) as data_b64, last_resort
       from ${E2EE_KEY_PACKAGES_TABLE}
       where device_key in (:deviceKeys) and last_resort = true
         and ciphersuite = :ciphersuite
         and expires_at_seconds > :nowSeconds
       order by id desc`,
      { deviceKeys: inList(deviceKeys), ciphersuite, nowSeconds },
      connection
    );
    const result = new Map<string, E2eeClaimedKeyPackageRow>();
    for (const row of rows) {
      if (!result.has(row.device_key)) result.set(row.device_key, row);
    }
    return result;
  }

  // ----------------------------------------------------------------- devices

  /**
   * Active devices grouped by what their grants say about suites, for the
   * suite census metric (D172). A small table: one row per distinct grant
   * shape.
   */
  async getActiveDeviceSuiteCensus(
    nowSeconds: number
  ): Promise<E2eeDeviceSuiteCensusRow[]> {
    return this.many<E2eeDeviceSuiteCensusRow>(
      `select grant_version, ciphersuite, ciphersuites, count(*) as cnt
       from ${E2EE_DEVICES_TABLE}
       where revoked_at is null and expires_at_seconds > :nowSeconds
       group by grant_version, ciphersuite, ciphersuites`,
      { nowSeconds }
    );
  }

  /**
   * Active devices per profile, grouped by what decides their suites (D172):
   * a narrow count, not the rows. The caller applies the suite policy.
   */
  async getActiveDeviceSuiteCounts(
    profileIds: readonly string[],
    nowSeconds: number,
    connection?: Conn
  ): Promise<E2eeDeviceSuiteCountRow[]> {
    const targets = inList(profileIds);
    if (!targets.length) return [];
    const rows = await this.many<E2eeDeviceSuiteCountRow>(
      `select profile_id, grant_version, ciphersuite, ciphersuites,
              count(*) as cnt
       from ${E2EE_DEVICES_TABLE}
       where profile_id in (:targets) and revoked_at is null
         and expires_at_seconds > :nowSeconds
       group by profile_id, grant_version, ciphersuite, ciphersuites`,
      { targets, nowSeconds },
      connection
    );
    return rows.map((row) => ({ ...row, cnt: Number(row.cnt) }));
  }

  // ----------------------------------------------------------------- groups

  async getGroup(
    group: string,
    connection?: Conn
  ): Promise<E2eeGroupRow | null> {
    return this.one<E2eeGroupRow>(
      `select * from ${E2EE_GROUPS_TABLE} where group_handle = :group`,
      { group },
      connection
    );
  }

  /** Must be the first statement of a transaction (see docs). */
  async lockGroup(
    group: string,
    connection: Conn
  ): Promise<E2eeGroupRow | null> {
    return this.one<E2eeGroupRow>(
      `select * from ${E2EE_GROUPS_TABLE} where group_handle = :group for update`,
      { group },
      connection
    );
  }

  async insertGroup(row: E2eeGroupRow, connection: Conn): Promise<void> {
    await this.write(
      `insert into ${E2EE_GROUPS_TABLE}
        (group_handle, epoch, commit_key, last_seq, created_by_profile_id, created_at, updated_at)
       values (:group_handle, :epoch, :commit_key, :last_seq, :created_by_profile_id, :created_at, :updated_at)`,
      { ...row },
      connection
    );
  }

  async insertGroupEpoch(
    input: {
      readonly group: string;
      readonly epoch: number;
      readonly commitKey: string;
      readonly createdAt: number;
    },
    connection: Conn
  ): Promise<void> {
    await this.write(
      `insert into ${E2EE_GROUP_EPOCHS_TABLE} (group_handle, epoch, commit_key, created_at)
       values (:group, :epoch, :commitKey, :createdAt)`,
      { ...input },
      connection
    );
  }

  async getEpochCommitKey(
    group: string,
    epoch: number,
    connection?: Conn
  ): Promise<string | null> {
    const row = await this.one<{ commit_key: string }>(
      `select commit_key from ${E2EE_GROUP_EPOCHS_TABLE}
       where group_handle = :group and epoch = :epoch`,
      { group, epoch },
      connection
    );
    return row?.commit_key ?? null;
  }

  async updateGroupHead(
    input: {
      readonly group: string;
      readonly epoch: number;
      readonly commitKey: string;
      readonly lastSeq: number;
      readonly updatedAt: number;
    },
    connection: Conn
  ): Promise<void> {
    await this.write(
      `update ${E2EE_GROUPS_TABLE}
       set epoch = :epoch, commit_key = :commitKey, last_seq = :lastSeq,
           updated_at = :updatedAt
       where group_handle = :group`,
      { ...input },
      connection
    );
  }

  // ----------------------------------------------------------------- roster

  async getCurrentRoster(
    group: string,
    connection?: Conn
  ): Promise<E2eeRosterRow[]> {
    return this.many<E2eeRosterRow>(
      `select * from ${E2EE_GROUP_ROSTER_TABLE}
       where group_handle = :group and removed_epoch is null
       order by id`,
      { group },
      connection
    );
  }

  async getDeviceWindows(
    group: string,
    deviceKey: string,
    connection?: Conn
  ): Promise<E2eeRosterRow[]> {
    return this.many<E2eeRosterRow>(
      `select * from ${E2EE_GROUP_ROSTER_TABLE}
       where group_handle = :group and device_key = :deviceKey
       order by id`,
      { group, deviceKey },
      connection
    );
  }

  async insertRosterRows(
    rows: readonly Omit<
      E2eeRosterRow,
      'id' | 'removed_epoch' | 'removed_at' | 'removal_kind'
    >[],
    connection: Conn
  ): Promise<void> {
    if (!rows.length) return;
    const params: Record<string, unknown> = {};
    const values = rows.map((row, index) => {
      params[`g${index}`] = row.group_handle;
      params[`d${index}`] = row.device_key;
      params[`p${index}`] = row.profile_id;
      params[`j${index}`] = row.joined_epoch;
      params[`a${index}`] = row.added_at;
      return `(:g${index}, :d${index}, :p${index}, :j${index}, null, :a${index}, null, null)`;
    });
    await this.write(
      `insert into ${E2EE_GROUP_ROSTER_TABLE}
        (group_handle, device_key, profile_id, joined_epoch, removed_epoch, added_at, removed_at, removal_kind)
       values ${values.join(', ')}`,
      params,
      connection
    );
  }

  async removeFromRoster(
    input: {
      readonly group: string;
      readonly deviceKeys: readonly string[];
      readonly removedEpoch: number;
      readonly removedAt: number;
      readonly kind: E2eeRosterRemovalKind;
    },
    connection: Conn
  ): Promise<void> {
    if (!input.deviceKeys.length) return;
    await this.write(
      `update ${E2EE_GROUP_ROSTER_TABLE}
       set removed_epoch = :removedEpoch, removed_at = :removedAt,
           removal_kind = :kind
       where group_handle = :group and device_key in (:deviceKeys)
         and removed_epoch is null`,
      { ...input, deviceKeys: inList(input.deviceKeys) },
      connection
    );
  }

  /** Revocation: leave every roster at the group's current epoch. */
  async removeDeviceFromAllRosters(
    deviceKey: string,
    removedAt: number,
    connection: Conn
  ): Promise<void> {
    // Roster writers own the group before the profile. Revocation already
    // owns the profile, so it must never lock the group (including via an
    // UPDATE JOIN). Lock current windows, then read epochs without a lock.
    const windows = await this.many<Pick<E2eeRosterRow, 'id' | 'group_handle'>>(
      `select id, group_handle from ${E2EE_GROUP_ROSTER_TABLE}
       where device_key = :deviceKey and removed_epoch is null for update`,
      { deviceKey },
      connection
    );
    if (!windows.length) return;
    const heads = await this.many<Pick<E2eeGroupRow, 'group_handle' | 'epoch'>>(
      `select group_handle, epoch from ${E2EE_GROUPS_TABLE}
       where group_handle in (:groups)`,
      { groups: windows.map((row) => row.group_handle) },
      connection
    );
    const epochs = new Map(heads.map((row) => [row.group_handle, row.epoch]));
    const params: Record<string, unknown> = {
      ids: windows.map((row) => row.id),
      removedAt
    };
    // A login-grant transaction's snapshot can predate a new membership.
    // Close such a window at its start rather than leaving delivery active.
    const cases = windows.map((row, index) => {
      params[`id${index}`] = row.id;
      params[`epoch${index}`] = epochs.get(row.group_handle) ?? 0;
      return `when :id${index} then :epoch${index}`;
    });
    await this.write(
      `update ${E2EE_GROUP_ROSTER_TABLE}
       set removed_epoch = greatest(joined_epoch, case id ${cases.join(' ')} end),
           removed_at = :removedAt, removal_kind = 'revoke'
       where id in (:ids) and removed_epoch is null`,
      params,
      connection
    );
  }

  /** Every roster row of these devices or profiles in the group, oldest first. */
  async getRosterHistory(
    group: string,
    deviceKeys: readonly string[],
    profileIds: readonly string[],
    connection: Conn
  ): Promise<E2eeRosterRow[]> {
    if (!deviceKeys.length && !profileIds.length) return [];
    return this.many<E2eeRosterRow>(
      `select * from ${E2EE_GROUP_ROSTER_TABLE}
       where group_handle = :group
         and (device_key in (:deviceKeys) or profile_id in (:profileIds))
       order by id`,
      {
        group,
        deviceKeys: deviceKeys.length ? inList(deviceKeys) : [''],
        profileIds: profileIds.length ? inList(profileIds) : ['']
      },
      connection
    );
  }

  async getDeviceCurrentGroups(
    deviceKey: string,
    limit: number
  ): Promise<E2eeDeviceGroupRow[]> {
    return this.many<E2eeDeviceGroupRow>(
      `select g.group_handle, g.epoch, g.last_seq, r.joined_epoch, g.updated_at
       from ${E2EE_GROUP_ROSTER_TABLE} r
       join ${E2EE_GROUPS_TABLE} g on g.group_handle = r.group_handle
       where r.device_key = :deviceKey and r.removed_epoch is null
       order by g.updated_at desc, g.group_handle
       limit :limit`,
      { deviceKey, limit }
    );
  }

  /** Read both signals in one snapshot as the roster and Welcome change. */
  async getDeviceInboxState(
    profileId: string,
    deviceKey: string
  ): Promise<{ hasQueuedWelcomes: boolean; hasUnjoinedChats: boolean }> {
    const row = await this.one<{
      queued_welcomes: number;
      unjoined_chats: number;
    }>(
      `select exists (
           select 1 from ${E2EE_WELCOME_DELIVERIES_TABLE} d
           where d.device_key = :deviceKey and d.profile_id = :profileId
         ) as queued_welcomes,
         exists (
           select 1 from ${E2EE_GROUP_ROSTER_TABLE} mine
           where mine.profile_id = :profileId and mine.removed_epoch is null
             and not exists (
               select 1 from ${E2EE_GROUP_ROSTER_TABLE} joined
               where joined.device_key = :deviceKey
                 and joined.removed_epoch is null
                 and joined.group_handle = mine.group_handle
             )
         ) as unjoined_chats`,
      { profileId, deviceKey }
    );
    return {
      hasQueuedWelcomes: Number(row?.queued_welcomes ?? 0) === 1,
      hasUnjoinedChats: Number(row?.unjoined_chats ?? 0) === 1
    };
  }

  async hasRosterHistory(
    group: string,
    deviceKey: string,
    connection?: Conn
  ): Promise<boolean> {
    const row = await this.one<{ id: number }>(
      `select id from ${E2EE_GROUP_ROSTER_TABLE}
       where group_handle = :group and device_key = :deviceKey limit 1`,
      { group, deviceKey },
      connection
    );
    return row !== null;
  }

  /**
   * Whether a device of the profile was in the group's roster and not yet
   * removed at `atMs` (a blob's creation). After a ciphersuite move (D172) a
   * profile's new device keeps the history its earlier device decrypted, so
   * it may fetch that group's attachments. No lower bound: a blob created
   * before a device's roster row may still reach it (an upload that spans
   * an add, an outbox message sent after an add, a roster repair re-add),
   * and the device rule already lets any member read older blobs.
   */
  async hasProfileRosterHistory(
    group: string,
    profileId: string,
    atMs: number,
    connection?: Conn
  ): Promise<boolean> {
    const row = await this.one<{ id: number }>(
      `select id from ${E2EE_GROUP_ROSTER_TABLE}
       where group_handle = :group and profile_id = :profileId
         and (removed_at is null or removed_at >= :atMs)
       limit 1`,
      { group, profileId, atMs },
      connection
    );
    return row !== null;
  }

  /** Profiles in a current roster together with any current device of these. */
  async getProfilesSharingRosters(
    filter: { readonly profileId: string } | { readonly deviceKey: string },
    limit: number,
    connection?: Conn
  ): Promise<string[]> {
    const column = 'profileId' in filter ? 'profile_id' : 'device_key';
    const value = 'profileId' in filter ? filter.profileId : filter.deviceKey;
    const rows = await this.many<{ profile_id: string }>(
      `select distinct other.profile_id
       from ${E2EE_GROUP_ROSTER_TABLE} mine
       join ${E2EE_GROUP_ROSTER_TABLE} other
         on other.group_handle = mine.group_handle and other.removed_epoch is null
       where mine.${column} = :value and mine.removed_epoch is null
       limit :limit`,
      { value, limit },
      connection
    );
    return rows.map((row) => row.profile_id);
  }

  // -------------------------------------------------------------------- log

  async countProposals(
    group: string,
    epoch: number,
    connection: Conn
  ): Promise<number> {
    const row = await this.one<{ cnt: number }>(
      `select count(*) as cnt from ${E2EE_LOG_TABLE}
       where group_handle = :group and item_type = 'entry' and epoch = :epoch
         and kind = 2`,
      { group, epoch },
      connection
    );
    return Number(row?.cnt ?? 0);
  }

  async insertLogItem(row: E2eeLogInsert, connection: Conn): Promise<void> {
    await this.write(
      `insert into ${E2EE_LOG_TABLE} (
        group_handle, seq, item_type, epoch, kind, commit_epoch, data,
        padded_len, entry_hash, epoch_commitment, next_commit_key, signature,
        roster_add, roster_remove, epoch_fp, sender_device_key,
        sender_profile_id, created_at
      ) values (
        :group_handle, :seq, :item_type, :epoch, :kind, :commit_epoch, :data,
        :padded_len, :entry_hash, :epoch_commitment, :next_commit_key,
        :signature, :roster_add, :roster_remove, :epoch_fp,
        :sender_device_key, :sender_profile_id, :created_at
      )`,
      { ...row },
      connection
    );
  }

  /** Item metadata visible to a device with the given roster windows. */
  async getLogPageMeta(input: {
    readonly group: string;
    readonly afterSeq: number;
    readonly windows: readonly E2eeRosterWindow[];
    readonly limit: number;
  }): Promise<E2eeLogMetaRow[]> {
    if (!input.windows.length) return [];
    const params: Record<string, unknown> = {
      group: input.group,
      afterSeq: input.afterSeq,
      limit: input.limit
    };
    const conditions = input.windows.map((window, index) => {
      params[`joined${index}`] = window.joined_epoch;
      if (window.removed_epoch === null) return `(epoch >= :joined${index})`;
      params[`removed${index}`] = window.removed_epoch;
      return `(epoch >= :joined${index} and epoch < :removed${index})`;
    });
    return this.many<E2eeLogMetaRow>(
      `select group_handle, seq, item_type, epoch, kind, commit_epoch,
         padded_len, entry_hash, epoch_commitment, next_commit_key, signature,
         roster_add, roster_remove, epoch_fp, sender_device_key,
         sender_profile_id, created_at
       from ${E2EE_LOG_TABLE}
       where group_handle = :group and seq > :afterSeq
         and (${conditions.join(' or ')})
       order by seq
       limit :limit`,
      params
    );
  }

  async getLogData(
    group: string,
    seqs: readonly number[]
  ): Promise<Map<number, string>> {
    if (!seqs.length) return new Map();
    const rows = await this.many<{ seq: number; data_b64: string }>(
      `select seq, to_base64(data) as data_b64 from ${E2EE_LOG_TABLE}
       where group_handle = :group and seq in (:seqs)`,
      { group, seqs: [...seqs] }
    );
    return new Map(
      rows.map((row) => [Number(row.seq), fromMysqlBase64(row.data_b64)!])
    );
  }

  // --------------------------------------------------------------- welcomes

  async insertWelcome(
    row: E2eeWelcomeEntity,
    targets: readonly { device_key: string; profile_id: string }[],
    connection: Conn
  ): Promise<void> {
    await this.write(
      `insert into ${E2EE_WELCOMES_TABLE} (
        id, group_handle, epoch, data, ratchet_tree, added_by_profile_id,
        added_by_device_key, created_at
      ) values (
        :id, :group_handle, :epoch, :data, :ratchet_tree, :added_by_profile_id,
        :added_by_device_key, :created_at
      )`,
      { ...row },
      connection
    );
    if (!targets.length) return;
    const params: Record<string, unknown> = {
      welcomeId: row.id,
      createdAt: row.created_at
    };
    const values = targets.map((target, index) => {
      params[`d${index}`] = target.device_key;
      params[`p${index}`] = target.profile_id;
      return `(:welcomeId, :d${index}, :p${index}, :createdAt)`;
    });
    await this.write(
      `insert into ${E2EE_WELCOME_DELIVERIES_TABLE} (welcome_id, device_key, profile_id, created_at)
       values ${values.join(', ')}`,
      params,
      connection
    );
  }

  async getPendingWelcomeMeta(
    deviceKey: string,
    limit: number
  ): Promise<E2eeWelcomeMetaRow[]> {
    return this.many<E2eeWelcomeMetaRow>(
      `select w.id, w.group_handle, w.epoch, w.added_by_profile_id,
         w.added_by_device_key, w.created_at,
         length(w.data) + coalesce(length(w.ratchet_tree), 0) as byte_length
       from ${E2EE_WELCOME_DELIVERIES_TABLE} d
       join ${E2EE_WELCOMES_TABLE} w on w.id = d.welcome_id
       where d.device_key = :deviceKey
       order by d.created_at, d.welcome_id
       limit :limit`,
      { deviceKey, limit }
    );
  }

  async getWelcomeData(
    ids: readonly string[]
  ): Promise<Map<string, E2eeWelcomeDataRow>> {
    if (!ids.length) return new Map();
    const rows = await this.many<E2eeWelcomeDataRow>(
      `select id, to_base64(data) as data_b64,
         to_base64(ratchet_tree) as ratchet_tree_b64
       from ${E2EE_WELCOMES_TABLE} where id in (:ids)`,
      { ids: inList(ids) }
    );
    return new Map(
      rows.map((row) => [
        row.id,
        {
          id: row.id,
          data_b64: fromMysqlBase64(row.data_b64)!,
          ratchet_tree_b64: fromMysqlBase64(row.ratchet_tree_b64)
        }
      ])
    );
  }

  private async deleteOrphanWelcomes(
    ids: readonly string[],
    connection: Conn
  ): Promise<void> {
    if (!ids.length) return;
    await this.write(
      `delete from ${E2EE_WELCOMES_TABLE}
       where id in (:ids)
         and not exists (
           select 1 from ${E2EE_WELCOME_DELIVERIES_TABLE} d
           where d.welcome_id = ${E2EE_WELCOMES_TABLE}.id
         )`,
      { ids: inList(ids) },
      connection
    );
  }

  async deleteWelcomeDelivery(
    welcomeId: string,
    deviceKey: string,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `delete from ${E2EE_WELCOME_DELIVERIES_TABLE}
       where welcome_id = :welcomeId and device_key = :deviceKey`,
      { welcomeId, deviceKey },
      connection
    );
    await this.deleteOrphanWelcomes([welcomeId], connection);
  }

  async deleteWelcomeDeliveriesOfDevice(
    deviceKey: string,
    connection: Conn
  ): Promise<void> {
    const rows = await this.many<{ welcome_id: string }>(
      `select welcome_id from ${E2EE_WELCOME_DELIVERIES_TABLE}
       where device_key = :deviceKey`,
      { deviceKey },
      connection
    );
    await this.write(
      `delete from ${E2EE_WELCOME_DELIVERIES_TABLE} where device_key = :deviceKey`,
      { deviceKey },
      connection
    );
    await this.deleteOrphanWelcomes(
      rows.map((row) => row.welcome_id),
      connection
    );
  }

  // ------------------------------------------------------------------ blobs

  async insertBlob(row: E2eeBlobInsert, connection?: Conn): Promise<void> {
    await this.write(
      `insert into ${E2EE_BLOBS_TABLE} (
        blob_id, group_handle, uploader_device_key, uploader_profile_id, size,
        chunk_count, complete, created_at, completed_at, storage,
        storage_location
      ) values (
        :blob_id, :group_handle, :uploader_device_key, :uploader_profile_id,
        :size, :chunk_count, :complete, :created_at, :completed_at, :storage,
        :storage_location
      )`,
      {
        ...row,
        storage: row.storage ?? 'mysql',
        storage_location: row.storage_location ?? null
      },
      connection
    );
  }

  async getBlob(
    blobId: string,
    connection?: Conn
  ): Promise<E2eeBlobRow | null> {
    return this.one<E2eeBlobRow>(
      `select * from ${E2EE_BLOBS_TABLE} where blob_id = :blobId`,
      { blobId },
      connection
    );
  }

  async lockBlob(
    blobId: string,
    connection: Conn
  ): Promise<E2eeBlobRow | null> {
    return this.one<E2eeBlobRow>(
      `select * from ${E2EE_BLOBS_TABLE} where blob_id = :blobId for update`,
      { blobId },
      connection
    );
  }

  /**
   * `data` holds the chunk bytes for MySQL storage and is empty for blobs
   * stored elsewhere; `size` (default `data.length`) is always the chunk's
   * ciphertext size.
   */
  async upsertBlobChunk(
    input: {
      readonly blobId: string;
      readonly index: number;
      readonly data: Buffer;
      readonly size?: number;
      readonly createdAt: number;
    },
    connection: Conn
  ): Promise<void> {
    await this.write(
      `insert into ${E2EE_BLOB_CHUNKS_TABLE} (blob_id, chunk_index, data, size, created_at)
       values (:blobId, :index, :data, :size, :createdAt)
       as new_chunk
       on duplicate key update data = new_chunk.data, size = new_chunk.size,
         created_at = new_chunk.created_at`,
      {
        blobId: input.blobId,
        index: input.index,
        data: input.data,
        size: input.size ?? input.data.length,
        createdAt: input.createdAt
      },
      connection
    );
  }

  async getBlobChunkSizes(
    blobId: string,
    connection: Conn
  ): Promise<{ chunk_index: number; size: number }[]> {
    return this.many<{ chunk_index: number; size: number }>(
      `select chunk_index, size from ${E2EE_BLOB_CHUNKS_TABLE}
       where blob_id = :blobId order by chunk_index`,
      { blobId },
      connection
    );
  }

  async markBlobComplete(
    blobId: string,
    completedAt: number,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `update ${E2EE_BLOBS_TABLE} set complete = true, completed_at = :completedAt
       where blob_id = :blobId`,
      { blobId, completedAt },
      connection
    );
  }

  async getBlobChunkData(
    blobId: string,
    index: number
  ): Promise<string | null> {
    const row = await this.one<{ data_b64: string }>(
      `select to_base64(data) as data_b64 from ${E2EE_BLOB_CHUNKS_TABLE}
       where blob_id = :blobId and chunk_index = :index`,
      { blobId, index }
    );
    return row ? fromMysqlBase64(row.data_b64) : null;
  }

  // ---------------------------------------------------------------- reports

  async insertReport(row: E2eeReportEntity): Promise<void> {
    await this.write(
      `insert into ${E2EE_REPORTS_TABLE} (
        id, group_handle, epoch, body, signature, sender_device_key,
        sender_profile_id, reporter_device_key, reporter_profile_id, reason,
        notes, verified, created_at, on_hold
      ) values (
        :id, :group_handle, :epoch, :body, :signature, :sender_device_key,
        :sender_profile_id, :reporter_device_key, :reporter_profile_id,
        :reason, :notes, :verified, :created_at, :on_hold
      )`,
      { ...row }
    );
  }

  /** Newest first, for trust and safety review; bodies as base64. */
  /**
   * Newest first by (created_at, id). The cursor is the last row of the
   * previous page; with only `beforeMs`, rows created before that time.
   */
  async listReportsForReview(
    cursor: { beforeMs: number; beforeId: string | null } | null,
    limit: number
  ): Promise<E2eeReviewReportRow[]> {
    let where = '';
    if (cursor?.beforeId) {
      where =
        'where created_at < :beforeMs or (created_at = :beforeMs and id < :beforeId)';
    } else if (cursor) {
      where = 'where created_at < :beforeMs';
    }
    return this.many<E2eeReviewReportRow>(
      `select ${REVIEW_REPORT_COLUMNS} from ${E2EE_REPORTS_TABLE}
       ${where}
       order by created_at desc, id desc limit :limit`,
      {
        beforeMs: cursor?.beforeMs ?? null,
        beforeId: cursor?.beforeId ?? null,
        limit
      }
    );
  }

  async getReportForReview(
    id: string,
    connection?: Conn
  ): Promise<E2eeReviewReportRow | null> {
    return this.one<E2eeReviewReportRow>(
      `select ${REVIEW_REPORT_COLUMNS} from ${E2EE_REPORTS_TABLE}
       where id = :id`,
      { id },
      connection
    );
  }

  /** Returns false when the report does not exist. */
  async setReportHold(
    id: string,
    onHold: boolean,
    connection?: Conn
  ): Promise<boolean> {
    const rows = await this.many<{ id: string }>(
      `select id from ${E2EE_REPORTS_TABLE} where id = :id for update`,
      { id },
      connection
    );
    if (!rows.length) return false;
    await this.write(
      `update ${E2EE_REPORTS_TABLE} set on_hold = :onHold where id = :id`,
      { id, onHold },
      connection
    );
    return true;
  }

  async insertReportAccess(
    row: Omit<E2eeReportAccessEntity, 'id'>,
    connection?: Conn
  ) {
    await this.write(
      `insert into ${E2EE_REPORT_ACCESS_LOG_TABLE}
         (viewer_profile_id, action, report_ids, created_at)
       values (:viewer_profile_id, :action, :report_ids, :created_at)`,
      { ...row },
      connection
    );
  }

  async listReportAccess(): Promise<E2eeReportAccessEntity[]> {
    return this.many<E2eeReportAccessEntity>(
      `select id, viewer_profile_id, action, report_ids, created_at
       from ${E2EE_REPORT_ACCESS_LOG_TABLE} order by id`,
      {}
    );
  }

  // ------------------------------------------------------- throttle, limits

  /**
   * Claims a content-free wake per (profile, group) at most once per 60 s.
   * Returns the profiles whose wake may be sent now.
   */
  /** Undoes a claim whose wake was never queued (only rows still at it). */
  async releasePushWakes(
    group: string,
    profileIds: readonly string[],
    claimedAtMs: number
  ): Promise<void> {
    const ids = inList(profileIds);
    if (!ids.length) return;
    await this.write(
      `update ${E2EE_PUSH_THROTTLE_TABLE} set last_sent_at = 0
       where group_handle = :group and profile_id in (:ids)
         and last_sent_at = :claimedAtMs`,
      { group, ids, claimedAtMs }
    );
  }

  async claimPushWakes(
    group: string,
    profileIds: readonly string[],
    nowMs: number
  ): Promise<string[]> {
    // A stable order keeps concurrent claimers from deadlocking.
    const ids = inList(profileIds).sort((a, b) => a.localeCompare(b));
    if (!ids.length) return [];
    const params: Record<string, unknown> = { group };
    const values = ids.map((profileId, index) => {
      params[`p${index}`] = profileId;
      return `(:p${index}, :group, 0)`;
    });
    await this.write(
      `insert ignore into ${E2EE_PUSH_THROTTLE_TABLE} (profile_id, group_handle, last_sent_at)
       values ${values.join(', ')}`,
      params
    );
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const rows = await this.many<{
        profile_id: string;
        last_sent_at: number;
      }>(
        `select profile_id, last_sent_at from ${E2EE_PUSH_THROTTLE_TABLE}
         where group_handle = :group and profile_id in (:ids)
         for update`,
        { group, ids },
        connection
      );
      const eligible = rows
        .filter(
          (row) => Number(row.last_sent_at) <= nowMs - E2EE_PUSH_THROTTLE_MS
        )
        .map((row) => row.profile_id);
      if (eligible.length) {
        await this.write(
          `update ${E2EE_PUSH_THROTTLE_TABLE} set last_sent_at = :nowMs
           where group_handle = :group and profile_id in (:eligible)`,
          { group, eligible, nowMs },
          connection
        );
      }
      return eligible;
    });
  }

  /** Increments fixed-window counters and returns the new hit counts. */
  async hitRateCounters(
    keys: readonly {
      readonly key: string;
      readonly windowStart: number;
      /** Units to add; 1 for request counts, bytes for byte budgets. */
      readonly amount?: number;
    }[]
  ): Promise<Map<string, number>> {
    if (!keys.length) return new Map();
    // A stable lock order keeps concurrent multi-key hits from deadlocking.
    const sorted = [...keys].sort((a, b) => a.key.localeCompare(b.key));
    const params: Record<string, unknown> = {};
    const values = sorted.map((entry, index) => {
      params[`k${index}`] = entry.key;
      params[`w${index}`] = entry.windowStart;
      params[`n${index}`] = Math.max(0, Math.floor(entry.amount ?? 1));
      return `(:k${index}, :w${index}, :n${index})`;
    });
    return this.executeNativeQueriesInTransaction(async (connection) => {
      await this.write(
        `insert into ${E2EE_RATE_COUNTERS_TABLE} (counter_key, window_start, hits)
         values ${values.join(', ')}
         as new_hit
         on duplicate key update
           hits = if(${E2EE_RATE_COUNTERS_TABLE}.window_start = new_hit.window_start,
                     ${E2EE_RATE_COUNTERS_TABLE}.hits + new_hit.hits, new_hit.hits),
           window_start = new_hit.window_start`,
        params,
        connection
      );
      const rows = await this.many<{ counter_key: string; hits: number }>(
        `select counter_key, hits from ${E2EE_RATE_COUNTERS_TABLE}
         where counter_key in (:keys)`,
        { keys: sorted.map((entry) => entry.key) },
        connection
      );
      return new Map(rows.map((row) => [row.counter_key, Number(row.hits)]));
    });
  }

  // ------------------------------------------- post-quantum device approval

  /** Every device row of a profile, revoked ones too, in registration order. */
  async getDevicesOfProfile(
    profileId: string,
    connection?: Conn,
    lockForUpdate = false
  ): Promise<E2eeDeviceRow[]> {
    return this.many<E2eeDeviceRow>(
      `select * from ${E2EE_DEVICES_TABLE}
       where profile_id = :profileId
       order by created_at, device_key
       ${lockForUpdate ? 'for update' : ''}`,
      { profileId },
      connection
    );
  }

  /**
   * Stores a device's approval-key announcement once; returns false when the
   * device already has one (or is gone or revoked).
   */
  async announcePqApprovalKey(
    input: {
      readonly deviceKey: string;
      readonly publicKey: string;
      readonly signature: string;
      readonly atMs: number;
    },
    connection: Conn
  ): Promise<boolean> {
    const affected = await this.write(
      `update ${E2EE_DEVICES_TABLE} set
        pq_approval_public_key = :publicKey,
        pq_approval_key_signature = :signature,
        pq_approval_announced_at = :atMs
       where device_key = :deviceKey and revoked_at is null
         and pq_approval_public_key is null`,
      { ...input },
      connection
    );
    return affected === 1;
  }

  async getPqEnrolment(
    id: string,
    connection?: Conn
  ): Promise<E2eePqEnrolmentRow | null> {
    return this.one<E2eePqEnrolmentRow>(
      `select * from ${E2EE_PQ_ENROLMENTS_TABLE} where id = :id`,
      { id },
      connection
    );
  }

  async getPqEnrolmentByNonce(
    nonce: string,
    connection?: Conn
  ): Promise<E2eePqEnrolmentRow | null> {
    return this.one<E2eePqEnrolmentRow>(
      `select * from ${E2EE_PQ_ENROLMENTS_TABLE} where nonce = :nonce`,
      { nonce },
      connection
    );
  }

  private async pqRequestGuardGeneration(
    connection?: Conn
  ): Promise<string[] | null> {
    const tables = await this.many<{ name: string }>(
      `select table_name as name from information_schema.tables
       where table_schema = database() and table_name in (:names) and engine = 'InnoDB'`,
      {
        names: [
          E2EE_PQ_REQUESTS_TABLE,
          E2EE_PQ_IDENTITY_REVISIONS_TABLE,
          PROFILES_TABLE,
          IDENTITIES_TABLE,
          ADDRESS_CONSOLIDATION_KEY
        ]
      },
      connection
    );
    if (tables.length !== 5) return null;
    const rows = await this.many<{
      name: string;
      source_table: string;
      event_name: string;
      timing: string;
      body: string;
      installed: string | null;
    }>(
      `select trigger_name as name, event_object_table as source_table,
              event_manipulation as event_name, action_timing as timing, action_statement as body, cast(unix_timestamp(created) as char) as installed
       from information_schema.triggers
       where trigger_schema = database() and event_object_table in (:sources)`,
      {
        sources: [
          E2EE_PQ_IDENTITY_REVISIONS_TABLE,
          PROFILES_TABLE,
          IDENTITIES_TABLE,
          ADDRESS_CONSOLIDATION_KEY
        ]
      },
      connection
    );
    if (rows.length !== PQ_REQUEST_GUARDS.length) return null;
    const generation: string[] = [];
    for (const guard of PQ_REQUEST_GUARDS) {
      const row = rows.find((r) => r.name === guard.name);
      if (
        !row?.installed ||
        pqGuardUpperBoundMs(row.installed) === null ||
        row.timing !== 'AFTER' ||
        row.source_table !== guard.table ||
        row.event_name !== guard.event ||
        row.body !== guard.body
      )
        return null;
      generation.push(row.installed);
    }
    return generation;
  }

  async hasPqRequestGuards(connection?: Conn): Promise<boolean> {
    return (await this.pqRequestGuardGeneration(connection)) !== null;
  }

  private async pqWriterClockMicros(connection?: Conn): Promise<number> {
    const sample = await this.one<{ clock_us: string }>(
      `select cast(timestampdiff(microsecond, '1970-01-01', utc_timestamp(6)) as char) as clock_us`,
      {},
      connection
    );
    const micros = Number(sample?.clock_us);
    if (!Number.isSafeInteger(micros) || micros <= 0)
      throw new Error('Missing PQ writer timestamp');
    return micros;
  }

  async getPqRequestNow(connection?: Conn): Promise<number> {
    return Math.floor((await this.pqWriterClockMicros(connection)) / 1000);
  }

  async hasPendingPqRequest(
    profileId: string,
    connection?: Conn
  ): Promise<boolean> {
    const table = await this.one<{ present: number }>(
      `select 1 as present from information_schema.tables where table_schema=database() and table_name=:table`,
      { table: E2EE_PQ_REQUESTS_TABLE },
      connection
    );
    if (!table) return false;
    return !!(await this.one<{ pending: number }>(
      `select 1 as pending from ${E2EE_PQ_REQUESTS_TABLE}
       where profile_id=:profileId and status='pending' and expires_at>:nowMs limit 1`,
      { profileId, nowMs: await this.getPqRequestNow(connection) },
      connection
    ));
  }

  /** Acquire source locks in mirror order before taking the profile lock. */
  async getPqRequestSnapshot(
    profileId: string,
    connection: Conn
  ): Promise<E2eePqRequestSnapshot | null> {
    const identities = await this.many<{
      primary_address: string;
      consolidation_key: string;
    }>(
      `select primary_address,consolidation_key from ${IDENTITIES_TABLE}
       where profile_id=:profileId for share`,
      { profileId },
      connection
    );
    const identity = identities[0];
    const key = identity?.consolidation_key;
    if (
      identities.length !== 1 ||
      !key ||
      !(await this.hasPqRequestGuards(connection))
    ) {
      await this.lockProfile(profileId, connection);
      return null;
    }
    // Lock the current key rows before their revision counters, as writes
    // to those rows fire the guards. Repeat the key read after the fence.
    await this.many(
      `select address from ${ADDRESS_CONSOLIDATION_KEY} where consolidation_key=:key for share`,
      { key },
      connection
    );
    const profileScope = pqRevisionKey('profile', ':profileId');
    const membershipScope = pqRevisionKey('membership', ':key');
    // A missing membership counter may have had revision zero, so merely
    // recreating it with zero could reproduce a previous fingerprint. Check
    // both rows under lock before allowing any observation to carry over.
    const existingScopes = await this.many<{ scope_id: string }>(
      `select scope_id from ${E2EE_PQ_IDENTITY_REVISIONS_TABLE}
       where scope_id in (${profileScope},${membershipScope}) order by scope_id for update`,
      { profileId, key },
      connection
    );
    // Materialize both counters for profiles predating the guard migration. This
    // also fences inserts into the membership set at READ COMMITTED.
    await this.write(
      `insert into ${E2EE_PQ_IDENTITY_REVISIONS_TABLE} (scope_id,revision)
      values (${profileScope},0),(${membershipScope},0)
      on duplicate key update revision = revision`,
      { profileId, key },
      connection
    );
    const versions = await this.many<{
      scope_id: string;
      revision: string;
      profile_scope: number;
      observed_primary_hash: string | null;
      primary_observed_revision: string | null;
      primary_observed_at_ms: string | null;
      observed_revision: string | null;
      observed_at_ms: string | null;
    }>(
      `select scope_id,cast(revision as char) as revision,scope_id=${profileScope} as profile_scope,
              observed_revision,cast(observed_at_ms as char) as observed_at_ms,
              observed_primary_hash,primary_observed_revision,cast(primary_observed_at_ms as char) as primary_observed_at_ms
       from ${E2EE_PQ_IDENTITY_REVISIONS_TABLE}
       where scope_id in (${profileScope},${membershipScope}) order by scope_id for share`,
      { profileId, key },
      connection
    );
    if (versions.length !== 2) throw new Error('Missing PQ scope');
    // Read the complete set after acquiring the membership fence, including
    // inserts committed between locking the primary and taking the fence.
    const members = await this.many<{ address: string }>(
      `select address from ${ADDRESS_CONSOLIDATION_KEY} where consolidation_key = :key for share`,
      { key },
      connection
    );
    await this.lockProfile(profileId, connection);
    const profiles = await this.many<{ primary_wallet: string }>(
      `select primary_wallet from ${PROFILES_TABLE} where external_id=:profileId for update`,
      { profileId },
      connection
    );
    const primary_wallet = profiles[0]?.primary_wallet?.toLowerCase();
    if (
      profiles.length !== 1 ||
      !primary_wallet ||
      identity.primary_address?.toLowerCase() !== primary_wallet
    )
      return null;
    // Every protected source now has a transaction metadata lock.
    const generation = await this.pqRequestGuardGeneration(connection);
    if (!generation) return null;
    const wallets = members
      .map((w) => w.address.toLowerCase())
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (
      !wallets.includes(primary_wallet) ||
      wallets.some((w) => !/^0x[0-9a-f]{40}$/.test(w)) ||
      new Set(wallets).size !== wallets.length
    )
      return null;
    const profile = versions.find((v) => Number(v.profile_scope) === 1);
    if (!profile) return null;
    const micros = await this.pqWriterClockMicros(connection);
    const nowMs = Math.floor(micros / 1000);
    const primaryFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          'pq-primary-v1',
          profileId,
          primary_wallet,
          profile.scope_id,
          profile.revision,
          generation
        ])
      )
      .digest('hex');
    const primaryHash = createHash('sha256')
      .update(primary_wallet)
      .digest('hex');
    const primaryObservation = await this.observePqMembership(
      {
        scope_id: profile.scope_id,
        observed_revision:
          profile.observed_primary_hash === primaryHash
            ? profile.primary_observed_revision
            : null,
        observed_at_ms: profile.primary_observed_at_ms
      },
      primaryFingerprint,
      generation,
      connection,
      micros,
      primaryHash
    );
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          'pq-first-membership-v2',
          profileId,
          generation,
          versions.map((v) => [v.scope_id, v.revision]),
          key,
          primary_wallet,
          wallets
        ])
      )
      .digest('hex');
    const observation = await this.observePqMembership(
      existingScopes.length === 2
        ? profile
        : {
            scope_id: profile.scope_id,
            observed_revision: null,
            observed_at_ms: null
          },
      fingerprint,
      generation,
      connection,
      micros,
      null
    );
    // Include the fixed observation, never the advancing clock or age.
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          fingerprint,
          observation.start,
          primaryObservation.start
        ])
      )
      .digest('hex');
    const rows = await this.many<E2eePqRequestSnapshot['devices'][number]>(
      `select device_key,wallet,created_at,expires_at_seconds from ${E2EE_DEVICES_TABLE}
       where profile_id=:profileId and revoked_at is null and created_at <= :nowMs
       order by device_key for share`,
      { profileId, nowMs },
      connection
    );
    const unrevoked_devices = rows.map((d) => ({
      device_key: d.device_key,
      wallet: d.wallet.toLowerCase(),
      created_at: Number(d.created_at),
      expires_at_seconds: Number(d.expires_at_seconds)
    }));
    // Derive both views from one locked read and the same writer timestamp.
    const nowSeconds = Math.floor(nowMs / 1000);
    const devices = unrevoked_devices.filter(
      (device) => device.expires_at_seconds > nowSeconds
    );
    return {
      primary_wallet,
      wallets,
      unrevoked_devices,
      wallet_history_ms: observation.age,
      primary_history_ms: primaryObservation.age,
      revision,
      devices,
      device_keys: devices.map((d) => d.device_key)
    };
  }

  /**
   * A trigger timestamp may precede commit by an arbitrary interval. Only
   * start the clock on the first locking read of the committed source rows
   * and both counters. The writer's clock is sampled after those locks.
   * A missing, replaced or reset scope cannot inherit an older observation.
   */
  private async observePqMembership(
    profile: {
      scope_id: string;
      observed_revision: string | null;
      observed_at_ms: string | null;
    },
    fingerprint: string,
    generation: string[],
    connection: Conn,
    micros: number,
    primaryHash: string | null
  ): Promise<{ start: number | null; age: number }> {
    const observed = Number(profile.observed_at_ms);
    const same =
      profile.observed_revision === fingerprint &&
      Number.isSafeInteger(observed) &&
      observed > 0;
    const cold = { start: same ? observed : null, age: 0 };
    const now = Math.floor(micros / 1000);
    const latest = Math.ceil(micros / 1000);
    let installed = 0;
    for (const stamp of generation) {
      const upper = pqGuardUpperBoundMs(stamp);
      if (upper === null || upper - 1000 > now) return cold;
      installed = Math.max(installed, upper);
    }
    if (!same) {
      const assignment = primaryHash
        ? 'primary_observed_revision=:fingerprint, primary_observed_at_ms=:latest, observed_primary_hash=:primaryHash'
        : 'observed_revision=:fingerprint, observed_at_ms=:latest';
      const changed = await this.write(
        `update ${E2EE_PQ_IDENTITY_REVISIONS_TABLE}
         set ${assignment}
         where scope_id=:scopeId`,
        { fingerprint, latest, primaryHash, scopeId: profile.scope_id },
        connection
      );
      if (changed !== 1)
        throw new Error('Unable to record PQ membership observation');
      return { start: latest, age: 0 };
    }
    return {
      start: observed,
      age: Math.max(0, now - Math.max(observed, installed))
    };
  }

  async getLatestPqRequest(
    profileId: string,
    connection: Conn
  ): Promise<E2eePqRequestRow | null> {
    const row = await this.one<E2eePqRequestRow>(
      `select * from ${E2EE_PQ_REQUESTS_TABLE} where profile_id=:profileId
       order by created_at desc, id desc limit 1 for update`,
      { profileId },
      connection
    );
    return (
      row && {
        ...row,
        created_at: Number(row.created_at),
        ready_at: Number(row.ready_at),
        expires_at: Number(row.expires_at),
        confirmed_at:
          row.confirmed_at === null ? null : Number(row.confirmed_at)
      }
    );
  }

  async countPqRequestsSince(
    profileId: string,
    sinceMs: number,
    connection: Conn
  ): Promise<number> {
    const row = await this.one<{ n: number }>(
      `select count(*) as n from ${E2EE_PQ_REQUESTS_TABLE}
       where profile_id=:profileId and created_at >= :sinceMs`,
      { profileId, sinceMs },
      connection
    );
    return Number(row?.n ?? 0);
  }

  async insertPqRequest(
    row: E2eePqRequestRow,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `insert into ${E2EE_PQ_REQUESTS_TABLE}
      (id,profile_id,request_json,snapshot_json,created_at,ready_at,expires_at,status,notice_json,objection_json,confirmed_at)
      values (:id,:profile_id,:request_json,:snapshot_json,:created_at,:ready_at,:expires_at,:status,:notice_json,:objection_json,:confirmed_at)`,
      { ...row },
      connection
    );
  }

  async updatePqRequest(
    row: E2eePqRequestRow,
    connection: Conn
  ): Promise<void> {
    const count = await this.write(
      `update ${E2EE_PQ_REQUESTS_TABLE} set
       status=:status,ready_at=:ready_at,confirmed_at=:confirmed_at,notice_json=:notice_json,
       objection_json=coalesce(objection_json,:objection_json)
       where id=:id and profile_id=:profile_id and status='pending'`,
      { ...row },
      connection
    );
    if (count !== 1) throw new Error('PQ request is no longer pending');
  }

  /** The profile's current (not superseded) enrolment, or null. */
  async getCurrentPqEnrolment(
    profileId: string,
    connection?: Conn
  ): Promise<E2eePqEnrolmentRow | null> {
    return this.one<E2eePqEnrolmentRow>(
      `select * from ${E2EE_PQ_ENROLMENTS_TABLE}
       where profile_id = :profileId and superseded_at is null
       order by created_at desc
       limit 1`,
      { profileId },
      connection
    );
  }

  async getCurrentPqEnrolments(
    profileIds: readonly string[],
    connection?: Conn
  ): Promise<E2eePqEnrolmentRow[]> {
    if (!profileIds.length) return [];
    return this.many<E2eePqEnrolmentRow>(
      `select * from ${E2EE_PQ_ENROLMENTS_TABLE}
       where profile_id in (:profileIds) and superseded_at is null`,
      { profileIds: inList(profileIds) },
      connection
    );
  }

  /** Superseded enrolments of a profile, oldest first. */
  async getPreviousPqEnrolments(
    profileId: string,
    connection?: Conn
  ): Promise<E2eePqEnrolmentRow[]> {
    return this.many<E2eePqEnrolmentRow>(
      `select * from ${E2EE_PQ_ENROLMENTS_TABLE}
       where profile_id = :profileId and superseded_at is not null
       order by created_at, id`,
      { profileId },
      connection
    );
  }

  async insertPqEnrolment(
    row: E2eePqEnrolmentRow,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `insert into ${E2EE_PQ_ENROLMENTS_TABLE} (
        id, profile_id, wallet, key_type, root_key_hash, control_key_hash,
        previous_root_key_hash, device_set, nonce, device_keys,
        issued_at_seconds, wallet_signature, verified_via, created_at,
        superseded_at, reset_of
      ) values (
        :id, :profile_id, :wallet, :key_type, :root_key_hash,
        :control_key_hash, :previous_root_key_hash, :device_set, :nonce,
        :device_keys, :issued_at_seconds, :wallet_signature, :verified_via,
        :created_at, :superseded_at, :reset_of
      )`,
      { ...row },
      connection
    );
  }

  async getPqGrant(
    id: string,
    connection?: Conn
  ): Promise<E2eePqGrantRow | null> {
    return this.one<E2eePqGrantRow>(
      `select * from ${E2EE_PQ_GRANTS_TABLE} where id = :id`,
      { id },
      connection
    );
  }

  /**
   * A profile's grants under one enrolment in server order, without
   * signatures (replaying K needs none).
   */
  async getPqGrantMetasOfEnrolment(
    profileId: string,
    enrolmentId: string,
    connection?: Conn
  ): Promise<E2eePqGrantMetaRow[]> {
    return this.many<E2eePqGrantMetaRow>(
      `select ${PQ_GRANT_META_COLUMNS}
       from ${E2EE_PQ_GRANTS_TABLE}
       where profile_id = :profileId and enrolment_id = :enrolmentId
       order by seq`,
      { profileId, enrolmentId },
      connection
    );
  }

  /** The same grants with their signatures, for clients to verify. */
  async getPqGrantsOfEnrolment(
    profileId: string,
    enrolmentId: string,
    connection?: Conn
  ): Promise<E2eePqGrantRow[]> {
    return this.many<E2eePqGrantRow>(
      `select * from ${E2EE_PQ_GRANTS_TABLE}
       where profile_id = :profileId and enrolment_id = :enrolmentId
       order by seq`,
      { profileId, enrolmentId },
      connection
    );
  }

  /**
   * The latest created_at of any key grant of the profile, or null. A
   * locking read (the latest committed rows, not the transaction's
   * snapshot): revocations call it under the profile lock to keep revoked_at
   * after every stored grant.
   */
  async getLatestPqGrantCreatedAt(
    profileId: string,
    connection: Conn
  ): Promise<number | null> {
    const row = await this.one<{ latest: number | string | null }>(
      `select max(created_at) as latest from ${E2EE_PQ_GRANTS_TABLE}
       where profile_id = :profileId
       for share`,
      { profileId },
      connection
    );
    return row?.latest === null || row?.latest === undefined
      ? null
      : Number(row.latest);
  }

  async insertPqGrant(
    row: Omit<E2eePqGrantRow, 'seq'>,
    connection: Conn
  ): Promise<void> {
    await this.write(
      `insert into ${E2EE_PQ_GRANTS_TABLE} (
        id, profile_id, enrolment_id, device_key, approval_key_hash,
        ciphersuites, issued_at_seconds, expires_at_seconds, signer_key_hash,
        signer_public_key, signature, created_at
      ) values (
        :id, :profile_id, :enrolment_id, :device_key, :approval_key_hash,
        :ciphersuites, :issued_at_seconds, :expires_at_seconds,
        :signer_key_hash, :signer_public_key, :signature, :created_at
      )`,
      { ...row },
      connection
    );
  }

  /**
   * The grants naming these devices under their profile's current
   * enrolment, without signatures, in server order (the caller keeps each
   * device's latest).
   */
  async getCurrentPqGrantsOfDevices(
    deviceKeys: readonly string[],
    connection?: Conn
  ): Promise<E2eePqGrantMetaRow[]> {
    if (!deviceKeys.length) return [];
    const columns = PQ_GRANT_META_COLUMNS.split(',')
      .map((column) => `g.${column.trim()}`)
      .join(', ');
    return this.many<E2eePqGrantMetaRow>(
      `select ${columns}
       from ${E2EE_PQ_GRANTS_TABLE} g
       join ${E2EE_PQ_ENROLMENTS_TABLE} e
         on e.id = g.enrolment_id and e.profile_id = g.profile_id
        and e.superseded_at is null
       where g.device_key in (:deviceKeys)
       order by g.seq`,
      { deviceKeys: inList(deviceKeys) },
      connection
    );
  }

  /**
   * Profiles with a device seen (or, never seen, registered) since
   * `seenSinceMs`, and how many of them have a current enrolment.
   */
  async getPqEnrolmentCensus(seenSinceMs: number): Promise<E2eePqCensusRow> {
    const row = await this.one<E2eePqCensusRow>(
      `select count(distinct d.profile_id) as active_profiles,
              count(distinct e.profile_id) as enrolled_profiles
       from ${E2EE_DEVICES_TABLE} d
       left join ${E2EE_PQ_ENROLMENTS_TABLE} e
         on e.profile_id = d.profile_id and e.superseded_at is null
       where coalesce(d.last_seen_at, d.created_at) >= :seenSinceMs`,
      { seenSinceMs }
    );
    return {
      active_profiles: Number(row?.active_profiles ?? 0),
      enrolled_profiles: Number(row?.enrolled_profiles ?? 0)
    };
  }

  // -------------------------------------------------------------- retention

  /**
   * Deletes the rows of blobs whose bytes are gone, in one transaction, but
   * only while each row still names the storage and location the bytes were
   * deleted from (the S3 migration may have moved a blob meanwhile; its new
   * copy must not lose its row).
   */
  private async deleteBlobRowsStoredAt(
    blobs: readonly E2eeExpiredBlobRow[]
  ): Promise<number> {
    if (!blobs.length) return 0;
    const placeOf = (row: {
      storage: string;
      storage_location: string | null;
    }) => `${row.storage}|${row.storage_location ?? ''}`;
    const expected = new Map(blobs.map((row) => [row.blob_id, placeOf(row)]));
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const current = await this.many<E2eeExpiredBlobRow>(
        `select blob_id, chunk_count, storage, storage_location
         from ${E2EE_BLOBS_TABLE} where blob_id in (:ids) for update`,
        { ids: Array.from(expected.keys()) },
        connection
      );
      const ids = current
        .filter((row) => expected.get(row.blob_id) === placeOf(row))
        .map((row) => row.blob_id);
      if (!ids.length) return 0;
      await this.write(
        `delete from ${E2EE_BLOB_CHUNKS_TABLE} where blob_id in (:ids)`,
        { ids },
        connection
      );
      await this.write(
        `delete from ${E2EE_BLOBS_TABLE} where blob_id in (:ids)`,
        { ids },
        connection
      );
      return ids.length;
    });
  }

  /** Expired blobs (complete after 365 days, incomplete after 24 h). */
  private async selectExpiredBlobs(
    nowMs: number,
    limit: number,
    mysqlStorage: boolean
  ): Promise<E2eeExpiredBlobRow[]> {
    const storageCondition = mysqlStorage
      ? `storage = 'mysql'`
      : `storage <> 'mysql'`;
    return this.many<E2eeExpiredBlobRow>(
      `select blob_id, chunk_count, storage, storage_location from (
         (select blob_id, chunk_count, storage, storage_location, created_at
          from ${E2EE_BLOBS_TABLE}
          where complete = true and created_at < :completeCutoff
            and ${storageCondition}
          order by created_at limit :limit)
         union all
         (select blob_id, chunk_count, storage, storage_location, created_at
          from ${E2EE_BLOBS_TABLE}
          where complete = false and created_at < :incompleteCutoff
            and ${storageCondition}
          order by created_at limit :limit)
       ) expired
       order by created_at
       limit :limit`,
      {
        completeCutoff: nowMs - E2EE_RETENTION.blobsMs,
        incompleteCutoff: nowMs - E2EE_RETENTION.incompleteBlobsMs,
        limit
      }
    );
  }

  /**
   * Deletes blobs past retention (complete: 365 days) and abandoned uploads
   * (incomplete after 24 h), oldest first, up to `limit` MySQL blobs and
   * `limit` blobs in external stores per pass (so a failing store cannot
   * stall MySQL retention). Stored bytes go first (`deleteBytes`, e.g. S3
   * objects); only blobs whose bytes are gone, and whose row still names the
   * same place, lose their rows, so nothing is orphaned in a store.
   */
  async pruneExpiredBlobs(
    nowMs: number,
    limit: number,
    deleteBytes: E2eeBlobBytesDeleter
  ): Promise<number> {
    let deleted = 0;
    for (const mysqlStorage of [true, false]) {
      const rows = await this.selectExpiredBlobs(nowMs, limit, mysqlStorage);
      if (!rows.length) continue;
      const gone = new Set(await deleteBytes(rows));
      deleted += await this.deleteBlobRowsStoredAt(
        rows.filter((row) => gone.has(row.blob_id))
      );
    }
    return deleted;
  }

  // ------------------------------------------------------ storage migration

  /** Blob counts and declared bytes per storage, for the migration report. */
  async getBlobStorageInventory(): Promise<E2eeBlobStorageInventoryRow[]> {
    const rows = await this.many<E2eeBlobStorageInventoryRow>(
      `select storage, complete, count(*) as blobs,
         coalesce(sum(size), 0) as bytes
       from ${E2EE_BLOBS_TABLE}
       group by storage, complete
       order by storage, complete`,
      {}
    );
    return rows.map((row) => ({
      storage: row.storage,
      complete: !!row.complete,
      blobs: Number(row.blobs),
      bytes: Number(row.bytes)
    }));
  }

  /**
   * Complete MySQL blobs after `afterBlobId`, in id order, created after
   * `minCreatedAt` (blobs close to their retention cutoff are left to
   * retention instead of being copied).
   */
  async getMigratableBlobs(
    afterBlobId: string,
    limit: number,
    minCreatedAt: number
  ): Promise<E2eeMigratableBlobRow[]> {
    const rows = await this.many<E2eeMigratableBlobRow>(
      `select blob_id, size, chunk_count from ${E2EE_BLOBS_TABLE}
       where storage = 'mysql' and complete = true and blob_id > :afterBlobId
         and created_at > :minCreatedAt
       order by blob_id
       limit :limit`,
      { afterBlobId, limit, minCreatedAt }
    );
    return rows.map((row) => ({
      blob_id: row.blob_id,
      size: Number(row.size),
      chunk_count: Number(row.chunk_count)
    }));
  }

  async getBlobChunkBytes(blobId: string): Promise<E2eeBlobChunkBytesRow[]> {
    const rows = await this.many<E2eeBlobChunkBytesRow>(
      `select chunk_index, size, to_base64(data) as data_b64
       from ${E2EE_BLOB_CHUNKS_TABLE}
       where blob_id = :blobId
       order by chunk_index`,
      { blobId }
    );
    return rows.map((row) => ({
      chunk_index: Number(row.chunk_index),
      size: Number(row.size),
      data_b64: fromMysqlBase64(row.data_b64)
    }));
  }

  /**
   * Marks a copied blob as stored at the S3 `location` and drops its MySQL
   * bytes, in one transaction. `expectedSizes` are the verified chunk sizes
   * by index: the switch happens only if the blob is still a complete MySQL
   * blob created after `minCreatedAt` with exactly those chunks. Returns
   * `gone` when the blob was deleted or is about to expire, and `changed`
   * when it no longer matches.
   */
  async switchBlobToS3(
    blobId: string,
    expectedSizes: readonly number[],
    location: string,
    minCreatedAt: number
  ): Promise<'switched' | 'gone' | 'changed'> {
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const blob = await this.lockBlob(blobId, connection);
      if (!blob || Number(blob.created_at) <= minCreatedAt) return 'gone';
      if (blob.storage !== 'mysql' || !blob.complete) return 'changed';
      const chunks = await this.getBlobChunkSizes(blobId, connection);
      const matches =
        chunks.length === expectedSizes.length &&
        chunks.every(
          (chunk, position) =>
            Number(chunk.chunk_index) === position &&
            Number(chunk.size) === expectedSizes[position]
        );
      if (!matches) return 'changed';
      await this.write(
        `update ${E2EE_BLOB_CHUNKS_TABLE} set data = :empty where blob_id = :blobId`,
        { blobId, empty: Buffer.alloc(0) },
        connection
      );
      await this.write(
        `update ${E2EE_BLOBS_TABLE} set storage = 's3', storage_location = :location
         where blob_id = :blobId and storage = 'mysql'`,
        { blobId, location },
        connection
      );
      return 'switched';
    });
  }

  /** Declared bytes of a profile's live blobs, total and created since. */
  async getBlobUsage(
    profileId: string,
    sinceMs: number,
    connection: Conn
  ): Promise<{ liveBytes: number; recentBytes: number }> {
    const row = await this.one<{ live_bytes: number; recent_bytes: number }>(
      `select coalesce(sum(size), 0) as live_bytes,
         coalesce(sum(case when created_at > :sinceMs then size else 0 end), 0)
           as recent_bytes
       from ${E2EE_BLOBS_TABLE}
       where uploader_profile_id = :profileId`,
      { profileId, sinceMs },
      connection
    );
    return {
      liveBytes: Number(row?.live_bytes ?? 0),
      recentBytes: Number(row?.recent_bytes ?? 0)
    };
  }

  private async pruneWelcomes(nowMs: number, limit: number): Promise<void> {
    await this.write(
      `delete from ${E2EE_WELCOME_DELIVERIES_TABLE}
       where created_at < :cutoff limit :limit`,
      { cutoff: nowMs - E2EE_RETENTION.welcomeDeliveriesMs, limit }
    );
    const orphans = await this.many<{ id: string }>(
      `select w.id from ${E2EE_WELCOMES_TABLE} w
       where not exists (
         select 1 from ${E2EE_WELCOME_DELIVERIES_TABLE} d where d.welcome_id = w.id
       )
       limit :limit`,
      { limit }
    );
    if (orphans.length) {
      await this.executeNativeQueriesInTransaction((connection) =>
        this.deleteOrphanWelcomes(
          orphans.map((row) => row.id),
          connection
        )
      );
    }
  }

  /** Small bounded deletes for section 7.2 retention. */
  async pruneExpired(
    nowMs: number,
    deleteBlobBytes: E2eeBlobBytesDeleter
  ): Promise<void> {
    const limit = E2EE_RETENTION.batchSize;
    const nowSeconds = Math.floor(nowMs / 1000);
    await this.write(
      `delete from ${E2EE_LOG_TABLE}
       where item_type = 'message' and created_at < :cutoff limit :limit`,
      { cutoff: nowMs - E2EE_RETENTION.messagesMs, limit }
    );
    await this.write(
      `delete from ${E2EE_LOG_TABLE}
       where item_type = 'entry' and created_at < :cutoff limit :limit`,
      { cutoff: nowMs - E2EE_RETENTION.entriesMs, limit }
    );
    await this.pruneWelcomes(nowMs, limit);
    await this.pruneExpiredBlobs(
      nowMs,
      E2EE_RETENTION.blobBatchSize,
      deleteBlobBytes
    );
    await this.write(
      `delete from ${E2EE_KEY_PACKAGES_TABLE}
       where expires_at_seconds <= :nowSeconds limit :limit`,
      { nowSeconds, limit }
    );
    // A revoked device whose approval key a key grant bound stays: its
    // revocation time decides which later grants that key could sign, and
    // clients replay the chain (D258(b) section 3).
    await this.write(
      `delete from ${E2EE_DEVICES_TABLE}
       where revoked_at is not null and revoked_at < :cutoff
         and not exists (
           select 1 from ${E2EE_PQ_GRANTS_TABLE} g
           where g.device_key = ${E2EE_DEVICES_TABLE}.device_key
             and g.approval_key_hash <> :zero
         )
       limit :limit`,
      {
        cutoff: nowMs - E2EE_RETENTION.revokedDevicesMs,
        limit,
        zero: E2EE_ZERO_32
      }
    );
    await this.write(
      `delete from ${E2EE_RATE_COUNTERS_TABLE}
       where window_start < :cutoff limit :limit`,
      { cutoff: nowMs - E2EE_RETENTION.rateCountersMs, limit }
    );
    await this.write(
      `delete from ${E2EE_PUSH_THROTTLE_TABLE}
       where last_sent_at < :cutoff limit :limit`,
      { cutoff: nowMs - E2EE_RETENTION.pushThrottleMs, limit }
    );
    await this.pruneExpiredReports(nowMs, limit);
  }

  /** Reports older than the retention window and not on hold. */
  async pruneExpiredReports(nowMs: number, limit: number): Promise<number> {
    return this.write(
      `delete from ${E2EE_REPORTS_TABLE}
       where on_hold = false and created_at < :cutoff limit :limit`,
      { cutoff: nowMs - E2EE_RETENTION.reportsMs, limit }
    );
  }
}

export const e2eeDb = new E2eeDb(dbSupplier);
