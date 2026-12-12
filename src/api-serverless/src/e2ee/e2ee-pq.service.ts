import {
  E2eeServiceDeps,
  enforceE2eeRateLimit,
  isActiveDevice,
  nowSeconds,
  requireOwnActiveDevice
} from '@/api/e2ee/e2ee-context';
import {
  toApiE2eePqEnrolment,
  toApiE2eePqGrant,
  toApiE2eePqPreviousEnrolment,
  toApiE2eePqProfileDevice
} from '@/api/e2ee/e2ee.mappers';
import { maybeRecordE2eePqCensus } from '@/api/e2ee/e2ee-pq-metrics';
import {
  loadE2eePqDeviceStates,
  toApiE2eeDevicesWithPq,
  wasE2eePqApprovedWhenRevoked
} from '@/api/e2ee/e2ee-pq-state';
import { ApiE2eeDevice } from '@/api/generated/models/ApiE2eeDevice';
import { ApiE2eePqApprovalKeyRequest } from '@/api/generated/models/ApiE2eePqApprovalKeyRequest';
import { ApiE2eePqEnrolment } from '@/api/generated/models/ApiE2eePqEnrolment';
import { ApiE2eePqEnrolmentRequest } from '@/api/generated/models/ApiE2eePqEnrolmentRequest';
import { ApiE2eePqGrant } from '@/api/generated/models/ApiE2eePqGrant';
import { ApiE2eePqGrantRequest } from '@/api/generated/models/ApiE2eePqGrantRequest';
import { ApiE2eePqProfile } from '@/api/generated/models/ApiE2eePqProfile';
import {
  E2EE_MAX_DEVICE_GROUPS,
  E2EE_PQ_MAX_GRANTS_PER_DEVICE,
  E2EE_PQ_MAX_GRANTS_PER_ENROLMENT,
  E2EE_PQ_ROOT_GRANT_RESERVE,
  E2EE_PQ_RESET_SEEN_WINDOW_MS,
  E2EE_RATE_LIMITS
} from '@/e2ee/e2ee.constants';
import {
  E2eeDeviceRow,
  E2eePqEnrolmentRow,
  E2eePqGrantMetaRow,
  E2eePqGrantRow
} from '@/e2ee/e2ee.db';
import { verifyE2eeEd25519 } from '@/e2ee/e2ee-digests';
import { isDuplicateKeyError } from '@/e2ee/e2ee-encoding';
import { e2eeErrors } from '@/e2ee/e2ee-errors';
import {
  computeE2eePqEnrolmentId,
  computeE2eePqGrantId,
  E2EE_PQ_GRANT_VERSION,
  e2eePqAnnouncementDigest,
  E2eePqDeviceFacts,
  E2eePqEnrolmentFields,
  E2eePqGrantFields,
  E2eePqGrantInput,
  e2eePqKeyHash,
  E2eePqSignatureVerifier,
  evaluateE2eePqGrants,
  findE2eePqDeviceSetProblem,
  findE2eePqEnrolmentProblem,
  findE2eePqGrantFieldProblem,
  sortE2eePqDeviceKeys,
  verifyE2eePqEnrolment,
  verifyE2eePqSignature
} from '@/e2ee/e2ee-pq';
import {
  currentE2eePqCutoffMs,
  isE2eePqEnrolmentEnabled,
  isE2eePqWalletResetEnabled
} from '@/e2ee/e2ee-pq-policy';
import {
  decodeE2eeSuiteSet,
  encodeE2eeSuiteSet
} from '@/e2ee/e2ee-suite-policy';
import { ConnectionWrapper } from '@/sql-executor';
import { Logger } from '@/logging';

const logger = Logger.get('E2EE_PQ');

// Post-quantum device approval (D258(b), contract v1.2 sections 2-4, 7 and
// 10): approval-key announcements, wallet-signed enrolments and SLH-DSA key
// grants. The server verifies and stores; clients decide whom to trust.

type Conn = ConnectionWrapper<unknown>;

/** The suites a device's wallet grant registered: v2 its set, v1 its one. */
function registeredSuites(row: E2eeDeviceRow): number[] {
  return Number(row.grant_version ?? 1) === 2
    ? (decodeE2eeSuiteSet(row.ciphersuites) ?? [])
    : [Number(row.ciphersuite)];
}

function toDeviceFacts(row: E2eeDeviceRow): E2eePqDeviceFacts {
  return {
    device_key: row.device_key,
    revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
    approval_public_key: row.pq_approval_public_key ?? null
  };
}

/** A stored grant as the validity algorithm replays it (already verified). */
function toStoredGrantInput(row: E2eePqGrantMetaRow): E2eePqGrantInput {
  return {
    seq: Number(row.seq),
    fields: {
      version: E2EE_PQ_GRANT_VERSION,
      profile: row.profile_id,
      enrolment: row.enrolment_id,
      device_key: row.device_key,
      approval_key_hash: row.approval_key_hash,
      ciphersuites: decodeE2eeSuiteSet(row.ciphersuites) ?? [],
      issued_at: Number(row.issued_at_seconds),
      expires_at: Number(row.expires_at_seconds),
      signer_key_hash: row.signer_key_hash
    },
    signer_public_key: row.signer_public_key,
    created_at: Number(row.created_at),
    verified: true
  };
}

export class E2eePqService {
  constructor(
    private readonly deps: E2eeServiceDeps,
    /** SLH-DSA verification; injectable for tests. */
    private readonly verifySignature: E2eePqSignatureVerifier = verifyE2eePqSignature
  ) {}

  private get db() {
    return this.deps.db;
  }

  /** E2EE_PQ_CHANGED to the profile and the profiles sharing rosters with it. */
  private async notifyChanged(profileId: string): Promise<void> {
    try {
      const recipients = await this.db.getProfilesSharingRosters(
        { profileId },
        E2EE_MAX_DEVICE_GROUPS
      );
      await this.deps.events.pqChanged([profileId, ...recipients], {
        profile_id: profileId
      });
    } catch {
      // A best-effort wake must never turn a committed write into a failure.
      logger.warn('Post-quantum device update notification failed');
    }
  }

  // ------------------------------------------------------- announcements

  /** Section 2.3: write-once; the same key again is idempotent. */
  async announceApprovalKey(
    callerProfileId: string,
    deviceKey: string,
    request: ApiE2eePqApprovalKeyRequest
  ): Promise<ApiE2eeDevice> {
    await requireOwnActiveDevice(this.deps, callerProfileId, deviceKey);
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.pqWritesPerProfile,
      callerProfileId
    );
    const publicKey = request.approval_public_key;
    const digest = e2eePqAnnouncementDigest({
      deviceKey,
      approvalKeyHash: e2eePqKeyHash(publicKey)
    });
    if (!verifyE2eeEd25519(deviceKey, digest, request.signature)) {
      throw e2eeErrors.badSignature('approval key announcement');
    }
    const { device, changed } = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const locked = await this.db.lockDevice(deviceKey, connection);
        const now = this.deps.now();
        const atSeconds = Math.floor(now / 1000);
        if (
          locked?.profile_id !== callerProfileId ||
          !isActiveDevice(locked, atSeconds)
        ) {
          throw e2eeErrors.notYourDevice();
        }
        if (locked.pq_approval_public_key) {
          if (locked.pq_approval_public_key !== publicKey) {
            throw e2eeErrors.pqConflict(
              'approval_key_announced',
              'The device already announced another approval key'
            );
          }
          return { device: locked, changed: false };
        }
        await this.db.announcePqApprovalKey(
          {
            deviceKey,
            publicKey,
            signature: request.signature,
            atMs: now
          },
          connection
        );
        return {
          device: (await this.db.getDevice(deviceKey, connection))!,
          changed: true
        };
      }
    );
    if (changed) await this.notifyChanged(callerProfileId);
    const [apiDevice] = await toApiE2eeDevicesWithPq(
      this.db,
      [device],
      this.deps.now()
    );
    return apiDevice;
  }

  // ----------------------------------------------------------- enrolments

  /** Section 2.1: every listed key an active own device; the control key announced by one. */
  private async requireEnrolmentDevices(
    callerProfileId: string,
    deviceKeys: readonly string[],
    controlKeyHash: string,
    connection: Conn
  ): Promise<void> {
    const devices = await this.db.getDevices(deviceKeys, connection);
    const byKey = new Map(devices.map((device) => [device.device_key, device]));
    const atSeconds = nowSeconds(this.deps);
    for (const key of deviceKeys) {
      const device = byKey.get(key);
      if (
        device?.profile_id !== callerProfileId ||
        !isActiveDevice(device, atSeconds)
      ) {
        throw e2eeErrors.badPqEnrolment('device_not_active');
      }
    }
    // The set MUST include the enrolling device, whose approval key is the
    // control key: one listed device must have announced that key.
    const listsEnrollingDevice = devices.some(
      (device) =>
        !!device.pq_approval_public_key &&
        e2eePqKeyHash(device.pq_approval_public_key) === controlKeyHash
    );
    if (!listsEnrollingDevice) {
      throw e2eeErrors.badPqEnrolment('control_key_not_listed');
    }
  }

  /**
   * Section 4: a second enrolment is refused while E2EE_PQ_WALLET_RESET is
   * off; when on, it is a reset, refused while a device approved under the
   * current enrolment was seen in the last 7 days, or (v1.2 10.5) a device
   * that was approved when it was revoked was revoked in the last 7 days, so
   * revoking the approved devices does not open the way to a wallet reset.
   */
  private async requireResetAllowed(
    callerProfileId: string,
    connection: Conn
  ): Promise<void> {
    if (!isE2eePqWalletResetEnabled()) {
      throw e2eeErrors.pqConflict(
        'enrolled',
        'The profile already has a post-quantum enrolment'
      );
    }
    const devices = await this.db.getDevicesOfProfile(
      callerProfileId,
      connection,
      true
    );
    const now = this.deps.now();
    const states = await loadE2eePqDeviceStates(
      this.db,
      devices,
      now,
      connection
    );
    const since = now - E2EE_PQ_RESET_SEEN_WINDOW_MS;
    const blocks = (device: E2eeDeviceRow): boolean => {
      const state = states.get(device.device_key);
      if (state?.approved) {
        return Number(device.last_seen_at ?? device.created_at) >= since;
      }
      return (
        device.revoked_at !== null &&
        Number(device.pq_revoked_at ?? device.revoked_at) >= since &&
        wasE2eePqApprovedWhenRevoked(state, device)
      );
    };
    if (devices.some(blocks)) {
      throw e2eeErrors.pqConflict(
        'reset_blocked',
        'A device approved under the current enrolment was used or revoked in the last 7 days; approve new devices from an approved device or with the recovery code'
      );
    }
  }

  private async verifyEnrolment(
    callerProfileId: string,
    request: ApiE2eePqEnrolmentRequest
  ) {
    const fields: E2eePqEnrolmentFields = { ...request.enrolment };
    if (fields.profile !== callerProfileId) {
      throw e2eeErrors.badPqEnrolment('profile');
    }
    const setProblem = findE2eePqDeviceSetProblem(fields, request.device_keys);
    if (setProblem) throw e2eeErrors.badPqEnrolment(setProblem);
    const signature = request.wallet_signature.toLowerCase();
    const verification = await verifyE2eePqEnrolment({
      fields,
      signature,
      nowSeconds: nowSeconds(this.deps),
      contractWalletVerifier: this.deps.contractWalletVerifier
    });
    if ('reason' in verification) {
      throw e2eeErrors.badPqEnrolment(verification.reason);
    }
    if (
      (await this.deps.resolveWalletProfileId(fields.wallet)) !==
      callerProfileId
    ) {
      throw e2eeErrors.badPqEnrolment('wallet_not_in_profile');
    }
    return { fields, signature, ...verification };
  }

  private enrolmentConflict() {
    return e2eeErrors.pqConflict(
      'enrolled',
      'The profile already has a different post-quantum enrolment'
    );
  }

  private async findStoredEnrolment(
    callerProfileId: string,
    request: ApiE2eePqEnrolmentRequest
  ): Promise<E2eePqEnrolmentRow | null> {
    const fields = request.enrolment;
    if (
      fields.profile !== callerProfileId ||
      findE2eePqEnrolmentProblem(fields, fields.issued_at) ||
      findE2eePqDeviceSetProblem(fields, request.device_keys)
    ) {
      return null;
    }
    const row = await this.db.getPqEnrolment(computeE2eePqEnrolmentId(fields));
    return row?.profile_id === callerProfileId &&
      row.wallet_signature === request.wallet_signature.toLowerCase()
      ? row
      : null;
  }

  /** Sections 2.1 and 4. Idempotent on the enrolment id. */
  async createEnrolment(
    callerProfileId: string,
    request: ApiE2eePqEnrolmentRequest
  ): Promise<ApiE2eePqEnrolment> {
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.pqWritesPerProfile,
      callerProfileId
    );
    // An exact retry is a read, even if the original freshness window
    // elapsed. Invalid inputs still go through the normal field checks.
    const retry = await this.findStoredEnrolment(callerProfileId, request);
    if (retry) {
      // A replica can still show the old enrolment. Serialize the retry
      // with any reset before acknowledging it as the current root.
      return this.db.executeNativeQueriesInTransaction(async (connection) => {
        await this.db.lockProfile(callerProfileId, connection);
        const current = await this.db.getCurrentPqEnrolment(
          callerProfileId,
          connection
        );
        if (current?.id !== retry.id) throw this.enrolmentConflict();
        return toApiE2eePqEnrolment(current);
      });
    }
    const verified = await this.verifyEnrolment(callerProfileId, request);
    const { fields } = verified;
    const deviceKeys = sortE2eePqDeviceKeys(request.device_keys);
    const { row, created } = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        await this.db.lockProfile(callerProfileId, connection);
        const existing = await this.db.getPqEnrolment(
          verified.enrolmentId,
          connection
        );
        if (existing) {
          if (existing.superseded_at !== null) throw this.enrolmentConflict();
          return { row: existing, created: false };
        }
        const current = await this.db.getCurrentPqEnrolment(
          callerProfileId,
          connection
        );
        // Only gate first enrolment, after locking and reading the actual
        // profile state. This also covers older callers without a backup id.
        if (!current && !isE2eePqEnrolmentEnabled()) {
          throw e2eeErrors.pqConflict(
            'enrolment_disabled',
            'First post-quantum enrolment is currently disabled'
          );
        }
        // A first enrolment raced by another wallet must never silently
        // become a reset, even if the owner later enables wallet resets.
        const expected = request.expected_backup_id;
        if (current && expected !== undefined) throw this.enrolmentConflict();
        if (await this.db.getPqEnrolmentByNonce(fields.nonce, connection)) {
          throw e2eeErrors.badPqEnrolment('nonce_reused');
        }
        await this.requireEnrolmentDevices(
          callerProfileId,
          deviceKeys,
          fields.control_key_hash,
          connection
        );
        if (current)
          await this.requireResetAllowed(callerProfileId, connection);
        const activeBackupId = await this.db.getActivePqBackupId(
          callerProfileId,
          connection
        );
        if (expected !== undefined && expected !== activeBackupId) {
          throw e2eeErrors.pqConflict(
            'backup_changed',
            'The backup changed. Verify the current backup before enrolling.'
          );
        }
        if (!activeBackupId) {
          throw e2eeErrors.badPqEnrolment('backup_required');
        }
        const now = this.deps.now();
        const problem = findE2eePqEnrolmentProblem(
          fields,
          Math.floor(now / 1000)
        );
        if (problem) throw e2eeErrors.badPqEnrolment(problem);
        if (current) {
          await this.db.supersedePqEnrolment(current.id, now, connection);
        }
        const inserted: E2eePqEnrolmentRow = {
          id: verified.enrolmentId,
          profile_id: callerProfileId,
          wallet: fields.wallet,
          key_type: fields.key_type,
          root_key_hash: fields.root_key_hash,
          control_key_hash: fields.control_key_hash,
          previous_root_key_hash: fields.previous_root_key_hash,
          device_set: fields.device_set,
          nonce: fields.nonce,
          device_keys: deviceKeys.join(','),
          issued_at_seconds: fields.issued_at,
          wallet_signature: verified.signature,
          verified_via: verified.verifiedVia,
          created_at: now,
          superseded_at: null,
          reset_of: current?.id ?? null
        };
        try {
          await this.db.insertPqEnrolment(inserted, connection);
        } catch (error) {
          // The same id is the same profile, serialized by its lock, so a
          // unique-key collision here is another profile's enrolment that
          // took the nonce meanwhile (e2ee_pq_enrolments_nonce_uq).
          if (isDuplicateKeyError(error)) {
            throw e2eeErrors.badPqEnrolment('nonce_reused');
          }
          throw error;
        }
        return { row: inserted, created: true };
      }
    );
    if (created) {
      await this.notifyChanged(callerProfileId);
      await maybeRecordE2eePqCensus(this.deps);
    }
    return toApiE2eePqEnrolment(row);
  }

  // --------------------------------------------------------------- grants

  /**
   * Format and time checks that need no stored state. Expiry is checked by
   * the caller after looking the grant up, so a stored grant posted again
   * after it expired is returned rather than refused.
   */
  private checkGrantRequest(
    callerProfileId: string,
    request: ApiE2eePqGrantRequest
  ): { fields: E2eePqGrantFields; grantId: string } {
    const fields: E2eePqGrantFields = {
      ...request.grant,
      ciphersuites: [...request.grant.ciphersuites]
    };
    if (fields.profile !== callerProfileId) {
      throw e2eeErrors.badPqGrant('profile');
    }
    const problem = findE2eePqGrantFieldProblem(fields, nowSeconds(this.deps));
    if (problem) throw e2eeErrors.badPqGrant(problem);
    return { fields, grantId: computeE2eePqGrantId(fields) };
  }

  /**
   * Contract v1.4 section 12: at most E2EE_PQ_MAX_GRANTS_PER_DEVICE grants
   * per device key, whoever signs them, and E2EE_PQ_MAX_GRANTS_PER_ENROLMENT
   * per enrolment, with E2EE_PQ_ROOT_GRANT_RESERVE more for grants signed by
   * the root key.
   */
  private checkGrantCaps(
    fields: E2eePqGrantFields,
    enrolment: E2eePqEnrolmentRow,
    stored: readonly E2eePqGrantMetaRow[]
  ): void {
    // Nothing is uncapped: the root key has a reserve above the enrolment
    // cap (so the recovery code still works there) and the per-device cap.
    const byRoot = fields.signer_key_hash === enrolment.root_key_hash;
    const enrolmentCap =
      E2EE_PQ_MAX_GRANTS_PER_ENROLMENT +
      (byRoot ? E2EE_PQ_ROOT_GRANT_RESERVE : 0);
    if (stored.length >= enrolmentCap) {
      throw e2eeErrors.badPqGrant('too_many_grants');
    }
    const ofDevice = stored.filter(
      (grant) => grant.device_key === fields.device_key
    ).length;
    if (ofDevice >= E2EE_PQ_MAX_GRANTS_PER_DEVICE) {
      throw e2eeErrors.badPqGrant('too_many_device_grants');
    }
  }

  /** Section 3 with the new grant appended, against the stored chain. */
  private async validateNewGrant(
    callerProfileId: string,
    input: {
      readonly fields: E2eePqGrantFields;
      readonly grantId: string;
      readonly request: ApiE2eePqGrantRequest;
      readonly signatureValid: boolean;
      readonly createdAt: number;
    },
    connection: Conn
  ): Promise<void> {
    const { fields, request } = input;
    const enrolment = await this.db.getCurrentPqEnrolment(
      callerProfileId,
      connection
    );
    if (!enrolment) throw e2eeErrors.badPqGrant('not_enrolled');
    if (fields.enrolment !== enrolment.id) {
      throw e2eeErrors.badPqGrant('enrolment');
    }
    // Locked so a revocation of the signer's device cannot interleave.
    const devices = await this.db.getDevicesOfProfile(
      callerProfileId,
      connection,
      true
    );
    const device = devices.find((row) => row.device_key === fields.device_key);
    if (!device || device.revoked_at !== null) {
      throw e2eeErrors.notYourDevice();
    }
    const stored = await this.db.getPqGrantMetasOfEnrolment(
      callerProfileId,
      enrolment.id,
      connection
    );
    this.checkGrantCaps(fields, enrolment, stored);
    const evaluation = evaluateE2eePqGrants({
      profileId: callerProfileId,
      enrolment,
      nowMs: input.createdAt,
      devices: devices.map(toDeviceFacts),
      grants: [
        // Stored grants are replayed without their suites compared (10.2).
        ...stored.map(toStoredGrantInput),
        {
          seq: Number.MAX_SAFE_INTEGER,
          fields,
          signer_public_key: request.signer_public_key,
          signature: request.signature,
          created_at: input.createdAt,
          // The grant being posted names its device's registered suites.
          registered_suites: registeredSuites(device)
        }
      ],
      // Only the new grant is unverified; its signature was checked before
      // the transaction.
      verify: (publicKey, digest) =>
        input.signatureValid &&
        publicKey === request.signer_public_key &&
        digest === input.grantId
    });
    const verdict = evaluation.grants[evaluation.grants.length - 1];
    if (!verdict.valid) {
      throw e2eeErrors.badPqGrant(verdict.reason ?? 'invalid');
    }
    // A revocation committed before this grant (both hold the profile lock)
    // retires the signer even if another API instance's clock put its
    // revoked_at after this grant's created_at.
    const signerDevice = evaluation.keys.get(fields.signer_key_hash);
    if (signerDevice) {
      const signerRow = devices.find((row) => row.device_key === signerDevice);
      if (!signerRow || signerRow.revoked_at !== null) {
        throw e2eeErrors.badPqGrant('signer_revoked');
      }
    }
  }

  private async requireCurrentGrant(
    callerProfileId: string,
    grant: E2eePqGrantRow,
    connection: Conn
  ): Promise<void> {
    const current = await this.db.getCurrentPqEnrolment(
      callerProfileId,
      connection
    );
    if (
      grant.profile_id !== callerProfileId ||
      current?.id !== grant.enrolment_id
    ) {
      throw e2eeErrors.badPqGrant('enrolment');
    }
  }

  /** Section 2.2 and 7: validated against the chain; idempotent on the id. */
  async createGrant(
    callerProfileId: string,
    request: ApiE2eePqGrantRequest
  ): Promise<ApiE2eePqGrant> {
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.pqWritesPerProfile,
      callerProfileId
    );
    const { fields, grantId } = this.checkGrantRequest(
      callerProfileId,
      request
    );
    // Before the expiry check: a stored grant posted again is returned.
    const existing = await this.db.getPqGrant(grantId);
    if (existing) {
      return this.db.executeNativeQueriesInTransaction(async (connection) => {
        await this.db.lockProfile(callerProfileId, connection);
        const stored = await this.db.getPqGrant(grantId, connection);
        if (!stored) throw e2eeErrors.badPqGrant('enrolment');
        await this.requireCurrentGrant(callerProfileId, stored, connection);
        return toApiE2eePqGrant(stored);
      });
    }
    if (fields.expires_at <= nowSeconds(this.deps)) {
      throw e2eeErrors.badPqGrant('expired');
    }
    if (e2eePqKeyHash(request.signer_public_key) !== fields.signer_key_hash) {
      throw e2eeErrors.badPqGrant('signer_key_hash');
    }
    // SLH-DSA verification (a few ms) outside the profile lock.
    const signatureValid = this.verifySignature(
      request.signer_public_key,
      grantId,
      request.signature
    );
    if (!signatureValid) throw e2eeErrors.badPqGrant('signature');
    const { row, created } = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        await this.db.lockProfile(callerProfileId, connection);
        const again = await this.db.getPqGrant(grantId, connection);
        if (again) {
          await this.requireCurrentGrant(callerProfileId, again, connection);
          return { row: again, created: false };
        }
        const createdAt = this.deps.now();
        await this.validateNewGrant(
          callerProfileId,
          { fields, grantId, request, signatureValid, createdAt },
          connection
        );
        if (fields.expires_at <= nowSeconds(this.deps)) {
          throw e2eeErrors.badPqGrant('expired');
        }
        await this.db.insertPqGrant(
          {
            id: grantId,
            profile_id: callerProfileId,
            enrolment_id: fields.enrolment,
            device_key: fields.device_key,
            approval_key_hash: fields.approval_key_hash,
            ciphersuites: encodeE2eeSuiteSet(fields.ciphersuites),
            issued_at_seconds: fields.issued_at,
            expires_at_seconds: fields.expires_at,
            signer_key_hash: fields.signer_key_hash,
            signer_public_key: request.signer_public_key,
            signature: request.signature,
            created_at: createdAt
          },
          connection
        );
        return {
          row: (await this.db.getPqGrant(
            grantId,
            connection
          )) as E2eePqGrantRow,
          created: true
        };
      }
    );
    if (created) {
      await this.notifyChanged(callerProfileId);
      await maybeRecordE2eePqCensus(this.deps);
    }
    return toApiE2eePqGrant(row);
  }

  // ---------------------------------------------------------------- reads

  /** Section 7: everything a client needs to run section 3 for a profile. */
  async getProfilePq(profileId: string): Promise<ApiE2eePqProfile> {
    const { enrolment, previous, devices, grants } =
      await this.db.executeNativeQueriesInTransaction(
        async (connection) => {
          const enrolment = await this.db.getCurrentPqEnrolment(
            profileId,
            connection
          );
          const previous = await this.db.getPreviousPqEnrolments(
            profileId,
            connection
          );
          const devices = await this.db.getDevicesOfProfile(
            profileId,
            connection
          );
          const grants = enrolment
            ? await this.db.getPqGrantsOfEnrolment(
                profileId,
                enrolment.id,
                connection
              )
            : [];
          return { enrolment, previous, devices, grants };
        },
        { isolationLevel: 'REPEATABLE READ' }
      );
    // Only the devices the chain needs (contract v1.5 section 13): active
    // ones (unrevoked and unexpired: pending approvals, announcements) and
    // those a grant names (their revocation times decide which signatures
    // count). The recent-device limit does not bound idle, active devices
    // or the number of historical enrolments.
    const atSeconds = nowSeconds(this.deps);
    const granted = new Set(grants.map((grant) => grant.device_key));
    const listed = devices.filter(
      (device) =>
        isActiveDevice(device, atSeconds) || granted.has(device.device_key)
    );
    return {
      profile_id: profileId,
      enrolment: enrolment ? toApiE2eePqEnrolment(enrolment) : null,
      previous_enrolments: previous.map(toApiE2eePqPreviousEnrolment),
      grants: grants.map(toApiE2eePqGrant),
      devices: listed.map(toApiE2eePqProfileDevice),
      cutoff_at: currentE2eePqCutoffMs()
    };
  }
}
