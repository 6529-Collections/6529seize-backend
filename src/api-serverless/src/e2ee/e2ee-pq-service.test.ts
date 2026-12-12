jest.mock('@/redis', () => ({
  getRedisClient: jest.fn().mockReturnValue(null)
}));

import { Wallet } from 'ethers';
import { E2eeServiceDeps } from '@/api/e2ee/e2ee-context';
import { E2eeDevicesService } from '@/api/e2ee/e2ee-devices.service';
import {
  maybeRecordE2eePqCensus,
  resetE2eePqCensusClock
} from '@/api/e2ee/e2ee-pq-metrics';
import { E2eePqService } from '@/api/e2ee/e2ee-pq.service';
import { e2eePqEnrolmentSchema } from '@/api/e2ee/e2ee.validation';
import { ApiE2eePqGrantRequest } from '@/api/generated/models/ApiE2eePqGrantRequest';
import {
  E2EE_PQ_MAX_GRANTS_PER_DEVICE,
  E2EE_PQ_MAX_GRANTS_PER_ENROLMENT,
  E2EE_PQ_ROOT_GRANT_RESERVE
} from '@/e2ee/e2ee.constants';
import { ApiE2eePqGrantFields } from '@/api/generated/models/ApiE2eePqGrantFields';
import { DirectMessageAdmission } from '@/direct-messages/direct-message-admission';
import {
  E2eeClaimedKeyPackageRow,
  E2eeDb,
  E2eeDeviceRow,
  E2eePqEnrolmentRow,
  E2eePqGrantRow
} from '@/e2ee/e2ee.db';
import { e2eeRevokeDigest, verifyE2eeEd25519 } from '@/e2ee/e2ee-digests';
import { E2eeApiException } from '@/e2ee/e2ee-errors';
import {
  buildE2eePqEnrolmentTypedData,
  E2EE_PQ_ENROLMENT_TYPES,
  E2EE_PQ_GRANT_VERSION,
  e2eePqAnnouncementDigest,
  e2eePqDeviceSetDigest,
  E2eePqEnrolmentFields,
  e2eePqKeyHash,
  evaluateE2eePqGrants
} from '@/e2ee/e2ee-pq';
import { e2eeKeyFromSeed } from '@/tests/fixtures/e2ee.fixture';
import {
  E2EE_PQ_VECTOR_NOW_MS,
  E2EE_PQ_VECTORS as V
} from '@/tests/fixtures/e2ee-pq.fixture';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = E2EE_PQ_VECTOR_NOW_MS + 60_000;
const P = V.keys.profile;
const CLAIMER = 'profile-claimer';
const WALLET_ONLY = 'profile-wallet-only';
const [DEVICE_1, DEVICE_2, DEVICE_3] = V.keys.devices.map(
  (device) => device.device_key
);
const deviceKeys = V.keys.devices.map((device) =>
  e2eeKeyFromSeed(device.ed25519_seed)
);
const CLAIMER_DEVICE = e2eeKeyFromSeed(`0x${'14'.repeat(32)}`).publicKey;
const WALLET_ONLY_DEVICE = e2eeKeyFromSeed(`0x${'15'.repeat(32)}`).publicKey;

function deviceRow(
  deviceKey: string,
  profileId: string,
  overrides: Partial<E2eeDeviceRow> = {}
): E2eeDeviceRow {
  return {
    device_key: deviceKey,
    profile_id: profileId,
    wallet: V.keys.wallet,
    ciphersuite: 78,
    grant_version: 2,
    ciphersuites: '78',
    issued_at_seconds: Math.floor((START - DAY_MS) / 1000),
    expires_at_seconds: Math.floor((START + 170 * DAY_MS) / 1000),
    origin: '6529.io',
    grant_id: `0x${'00'.repeat(32)}`,
    wallet_signature: '0x',
    verified_via: 'eoa',
    label: 'Device',
    platform: 'web',
    created_at: START - DAY_MS,
    updated_at: START - DAY_MS,
    last_seen_at: START - DAY_MS,
    revoked_at: null,
    revoker_device_key: null,
    revocation_signed_at_seconds: null,
    revocation_signature: null,
    grant_message: null,
    pq_approval_public_key: null,
    pq_approval_key_signature: null,
    pq_approval_announced_at: null,
    ...overrides
  };
}

/** The parts of E2eeDb the post-quantum paths touch, kept in memory. */
class FakePqDb {
  readonly devices = new Map<string, E2eeDeviceRow>();
  readonly enrolments: E2eePqEnrolmentRow[] = [];
  readonly grants: E2eePqGrantRow[] = [];
  readonly counters = new Map<string, { windowStart: number; hits: number }>();
  census = { active_profiles: 0, enrolled_profiles: 0 };
  /** Row locks in the order they were taken. */
  readonly lockLog: string[] = [];
  /** Runs while a profile lock is taken (another holder releasing it). */
  onLockProfile: () => void = () => undefined;
  private seq = 0;

  async executeNativeQueriesInTransaction<T>(
    fn: (connection: unknown) => Promise<T>
  ): Promise<T> {
    return fn({});
  }
  async lockProfile(profileId: string): Promise<void> {
    this.lockLog.push(`profile:${profileId}`);
    this.onLockProfile();
  }
  async lockPqProfiles(): Promise<void> {}
  activeBackupId: string | null = `0x${'aa'.repeat(16)}`;
  async getActivePqBackupId() {
    return this.activeBackupId;
  }
  async touchDevice(): Promise<void> {}
  async getProfilesSharingRosters(): Promise<string[]> {
    return [CLAIMER];
  }
  async getDevice(key: string) {
    const row = this.devices.get(key);
    return row ? { ...row } : null;
  }
  async lockDevice(key: string) {
    this.lockLog.push(`device:${key}`);
    return this.getDevice(key);
  }
  async getDevices(keys: readonly string[]) {
    return keys
      .map((key) => this.devices.get(key))
      .filter((row): row is E2eeDeviceRow => !!row)
      .map((row) => ({ ...row }));
  }
  async getDevicesOfProfile(
    profileId: string,
    _connection?: unknown,
    lockForUpdate = false
  ) {
    if (lockForUpdate) this.lockLog.push(`devices:${profileId}`);
    return Array.from(this.devices.values())
      .filter((row) => row.profile_id === profileId)
      .sort((a, b) => a.created_at - b.created_at)
      .map((row) => ({ ...row }));
  }
  async getListableDevicesOfProfile(profileId: string) {
    return this.getDevicesOfProfile(profileId);
  }
  async getListableDevicesOfProfiles(profileIds: readonly string[]) {
    return Array.from(this.devices.values()).filter((row) =>
      profileIds.includes(row.profile_id)
    );
  }
  async getKeyPackageStatuses() {
    return [];
  }
  async announcePqApprovalKey(input: {
    deviceKey: string;
    publicKey: string;
    signature: string;
    atMs: number;
  }) {
    const row = this.devices.get(input.deviceKey);
    if (!row || row.revoked_at !== null || row.pq_approval_public_key) {
      return false;
    }
    this.devices.set(input.deviceKey, {
      ...row,
      pq_approval_public_key: input.publicKey,
      pq_approval_key_signature: input.signature,
      pq_approval_announced_at: input.atMs
    });
    return true;
  }
  async getPqEnrolment(id: string) {
    return this.enrolments.find((row) => row.id === id) ?? null;
  }
  async getPqEnrolmentByNonce(nonce: string) {
    return this.enrolments.find((row) => row.nonce === nonce) ?? null;
  }
  async getCurrentPqEnrolment(profileId: string) {
    return (
      this.enrolments.find(
        (row) => row.profile_id === profileId && row.superseded_at === null
      ) ?? null
    );
  }
  async getCurrentPqEnrolments(profileIds: readonly string[]) {
    return this.enrolments.filter(
      (row) => profileIds.includes(row.profile_id) && row.superseded_at === null
    );
  }
  async getPreviousPqEnrolments(profileId: string) {
    return this.enrolments.filter(
      (row) => row.profile_id === profileId && row.superseded_at !== null
    );
  }
  async insertPqEnrolment(row: E2eePqEnrolmentRow) {
    if (this.enrolments.some((other) => other.nonce === row.nonce)) {
      // As MySQL reports e2ee_pq_enrolments_nonce_uq.
      throw Object.assign(new Error('Duplicate entry for key nonce_uq'), {
        code: 'ER_DUP_ENTRY',
        errno: 1062
      });
    }
    this.enrolments.push({ ...row });
  }
  async supersedePqEnrolment(id: string, atMs: number) {
    const index = this.enrolments.findIndex((row) => row.id === id);
    this.enrolments[index] = { ...this.enrolments[index], superseded_at: atMs };
  }
  async getPqGrant(id: string) {
    return this.grants.find((row) => row.id === id) ?? null;
  }
  async getPqGrantsOfEnrolment(profileId: string, enrolmentId: string) {
    return this.grants.filter(
      (row) => row.profile_id === profileId && row.enrolment_id === enrolmentId
    );
  }
  async getPqGrantMetasOfEnrolment(profileId: string, enrolmentId: string) {
    return this.getPqGrantsOfEnrolment(profileId, enrolmentId);
  }
  async insertPqGrant(row: Omit<E2eePqGrantRow, 'seq'>) {
    this.grants.push({ ...row, seq: ++this.seq });
  }
  async getLatestPqGrantCreatedAt(profileId: string) {
    const times = this.grants
      .filter((grant) => grant.profile_id === profileId)
      .map((grant) => Number(grant.created_at));
    return times.length ? Math.max(...times) : null;
  }
  // Revocations.
  async markDeviceRevoked(input: {
    effectiveAtMs: number;
    deviceKey: string;
    revokedAtMs: number;
    revokerDeviceKey: string;
    signedAtSeconds: number;
    signature: string;
  }) {
    const row = this.devices.get(input.deviceKey)!;
    if (row.revocation_signature !== null) return;
    this.devices.set(input.deviceKey, {
      ...row,
      pq_revoked_at: row.pq_revoked_at ?? row.revoked_at ?? input.effectiveAtMs,
      revoked_at: row.revoked_at ?? input.revokedAtMs,
      revoker_device_key: input.revokerDeviceKey,
      revocation_signed_at_seconds: input.signedAtSeconds,
      revocation_signature: input.signature
    });
  }
  async getUnrevokedDeviceOfLoginGrant(grantId: string) {
    return (
      Array.from(this.devices.values()).find(
        (row) =>
          row.grant_id === grantId &&
          row.grant_message !== null &&
          row.revoked_at === null
      ) ?? null
    );
  }
  async markDeviceRevokedByGrant(input: {
    effectiveAtMs: number;
    deviceKey: string;
    revokedAtMs: number;
  }) {
    const row = this.devices.get(input.deviceKey)!;
    if (row.revoked_at !== null) return;
    this.devices.set(input.deviceKey, {
      ...row,
      pq_revoked_at: input.effectiveAtMs,
      revoked_at: input.revokedAtMs
    });
  }
  async removeDeviceFromAllRosters(): Promise<void> {}
  async deleteKeyPackagesOfDevice(): Promise<void> {}
  async deleteWelcomeDeliveriesOfDevice(): Promise<void> {}
  async getCurrentPqGrantsOfDevices(keys: readonly string[]) {
    return this.grants.filter(
      (grant) =>
        keys.includes(grant.device_key) &&
        this.enrolments.some(
          (row) =>
            row.id === grant.enrolment_id &&
            row.profile_id === grant.profile_id &&
            row.superseded_at === null
        )
    );
  }
  async hitRateCounters(
    keys: readonly { key: string; windowStart: number; amount?: number }[]
  ) {
    const result = new Map<string, number>();
    for (const { key, windowStart, amount } of keys) {
      const current = this.counters.get(key);
      const hits =
        current?.windowStart === windowStart
          ? current.hits + (amount ?? 1)
          : (amount ?? 1);
      this.counters.set(key, { windowStart, hits });
      result.set(key, hits);
    }
    return result;
  }
  async getPqEnrolmentCensus() {
    return this.census;
  }
  // Claims.
  async getActiveDevicesOfProfiles(
    profileIds: readonly string[],
    atSeconds: number
  ) {
    return Array.from(this.devices.values()).filter(
      (row) =>
        profileIds.includes(row.profile_id) &&
        row.revoked_at === null &&
        row.expires_at_seconds > atSeconds
    );
  }
  async getActiveDeviceSuiteCounts(
    profileIds: readonly string[],
    atSeconds: number
  ) {
    const active = await this.getActiveDevicesOfProfiles(profileIds, atSeconds);
    return profileIds.map((profileId) => ({
      profile_id: profileId,
      grant_version: 2,
      ciphersuite: 78,
      ciphersuites: '78',
      cnt: active.filter((row) => row.profile_id === profileId).length
    }));
  }
  async claimOneTimeKeyPackages() {
    return new Map();
  }
  async getLastResortKeyPackages(keys: readonly string[]) {
    return new Map<string, E2eeClaimedKeyPackageRow>(
      keys.map((key, index) => [
        key,
        { id: index + 1, device_key: key, data_b64: 'AAE=', last_resort: true }
      ])
    );
  }
}

async function expectE2eeError(
  promise: Promise<unknown>,
  code: string,
  reason?: string
): Promise<E2eeApiException> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(E2eeApiException);
  const error = caught as E2eeApiException;
  expect(error.code).toBe(code);
  if (reason !== undefined) expect(error.details).toEqual({ reason });
  return error;
}

describe('E2EE post-quantum device approval service (D258(b))', () => {
  let now: number;
  let db: FakePqDb;
  let walletProfiles: Map<string, string>;
  let pqEvents: unknown[][];
  let deps: E2eeServiceDeps;
  let pq: E2eePqService;
  /** Accepts any SLH-DSA signature, to reach the chain rules. */
  let lenient: E2eePqService;
  let devices: E2eeDevicesService;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    now = START;
    db = new FakePqDb();
    walletProfiles = new Map([[V.keys.wallet, P]]);
    pqEvents = [];
    for (const key of [DEVICE_1, DEVICE_2, DEVICE_3]) {
      db.devices.set(key, deviceRow(key, P));
    }
    db.devices.set(CLAIMER_DEVICE, deviceRow(CLAIMER_DEVICE, CLAIMER));
    deps = {
      db: db as unknown as E2eeDb,
      events: {
        pqChanged: async (...args: unknown[]) => {
          pqEvents.push(args);
        },
        deviceRevoked: async () => undefined
      } as unknown as E2eeServiceDeps['events'],
      contractWalletVerifier: {
        hasCode: async () => false,
        isValidSignature: async () => false
      },
      resolveWalletProfileId: async (wallet) =>
        walletProfiles.get(wallet) ?? null,
      now: () => now,
      random: () => 1,
      randomHex: () => '0x00',
      attachmentsEnabled: () => true,
      blobStores: {} as E2eeServiceDeps['blobStores'],
      admission: {
        evaluate: async (_caller, ids) =>
          new Map<string, DirectMessageAdmission>(
            ids.map((id) => [id, { allowed: true, recipientProfileId: id }])
          )
      },
      loginGrants: {
        findGrant: async () => null,
        revokeGrant: async () => undefined
      }
    };
    pq = new E2eePqService(deps);
    lenient = new E2eePqService(deps, () => true);
    devices = new E2eeDevicesService(deps);
    process.env.E2EE_PQ_ENROLMENT_ENABLED = 'true';
    delete process.env.E2EE_PQ_CUTOFF;
    delete process.env.E2EE_PQ_WALLET_RESET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const announce = (index: number) => {
    const announcement = V.announcements[index];
    return pq.announceApprovalKey(P, announcement.device_key, {
      approval_public_key: announcement.approval_public_key,
      signature: announcement.signature
    });
  };

  const vectorEnrolmentRequest = () => ({
    enrolment: { ...V.enrolment.fields },
    device_keys: [...V.enrolment.device_keys],
    wallet_signature: V.enrolment.wallet_signature
  });

  /** A fresh enrolment signed by the vector wallet. */
  async function signedEnrolmentRequest(
    changes: Partial<E2eePqEnrolmentFields>,
    keys: readonly string[] = V.enrolment.device_keys
  ) {
    const enrolment: E2eePqEnrolmentFields = {
      ...V.enrolment.fields,
      device_set: e2eePqDeviceSetDigest(keys),
      nonce: `0x${'5a'.repeat(32)}`,
      issued_at: Math.floor(now / 1000),
      ...changes
    };
    const typed = buildE2eePqEnrolmentTypedData(enrolment);
    const walletSignature = await new Wallet(
      V.keys.wallet_private_key
    ).signTypedData(typed.domain, E2EE_PQ_ENROLMENT_TYPES, typed.message);
    return {
      enrolment,
      device_keys: [...keys],
      wallet_signature: walletSignature
    };
  }

  const vectorGrantRequest = (index: number): ApiE2eePqGrantRequest => {
    const grant = V.grants[index];
    return {
      grant: { ...grant.fields, ciphersuites: [...grant.fields.ciphersuites] },
      signer_public_key: grant.signer_public_key,
      signature: grant.signature
    };
  };

  /** A grant with a placeholder signature (for the lenient service). */
  function fakeGrantRequest(
    changes: Partial<ApiE2eePqGrantFields>,
    signerPublicKey: string
  ): ApiE2eePqGrantRequest {
    const issuedAt = Math.floor(now / 1000);
    return {
      grant: {
        ...V.grants[0].fields,
        ciphersuites: [78],
        issued_at: issuedAt,
        expires_at: Math.floor(issuedAt / 60) * 60 + 180 * 86400,
        signer_key_hash: e2eePqKeyHash(signerPublicKey),
        ...changes
      },
      signer_public_key: signerPublicKey,
      signature: `${'A'.repeat(10474)}==`
    };
  }

  async function enrolWithVectorChain(grantIndexes = [0, 1, 2]) {
    await announce(0);
    await announce(1);
    await pq.createEnrolment(P, vectorEnrolmentRequest());
    for (const index of grantIndexes) {
      await pq.createGrant(P, vectorGrantRequest(index));
    }
  }

  /** Vector device `target` revoked, signed by vector device `revoker`. */
  function revocationRequest(target: number, revoker: number) {
    const revokedAt = Math.floor(now / 1000);
    const revokerKey = deviceKeys[revoker];
    return {
      revoker_device_key: revokerKey.publicKey,
      revoked_at: revokedAt,
      signature: revokerKey.sign(
        e2eeRevokeDigest({
          targetDeviceKey: V.keys.devices[target].device_key,
          revokerDeviceKey: revokerKey.publicKey,
          revokedAtSeconds: revokedAt
        })
      )
    };
  }

  const revoke = (target: number, revoker: number) =>
    devices.revokeDevice(
      P,
      V.keys.devices[target].device_key,
      revocationRequest(target, revoker)
    );

  /** A client's section 3 replay of GET /e2ee/profiles/{id}/pq (SLH-DSA). */
  async function replayAsClient() {
    const profile = await pq.getProfilePq(P);
    const enrolment = profile.enrolment!;
    return evaluateE2eePqGrants({
      profileId: P,
      enrolment: {
        id: enrolment.id,
        profile_id: enrolment.profile_id,
        root_key_hash: enrolment.root_key_hash,
        control_key_hash: enrolment.control_key_hash
      },
      grants: profile.grants.map((grant) => ({
        seq: grant.seq,
        fields: {
          version: E2EE_PQ_GRANT_VERSION,
          profile: grant.profile_id,
          enrolment: grant.enrolment_id,
          device_key: grant.device_key,
          approval_key_hash: grant.approval_key_hash,
          ciphersuites: grant.ciphersuites,
          issued_at: grant.issued_at,
          expires_at: grant.expires_at,
          signer_key_hash: grant.signer_key_hash
        },
        signer_public_key: grant.signer_public_key,
        signature: grant.signature,
        created_at: grant.created_at
      })),
      devices: profile.devices.map((device) => ({
        device_key: device.device_key,
        revoked_at: device.revoked_at,
        approval_public_key: device.approval_public_key
      })),
      nowMs: now
    });
  }

  describe('approval-key announcements (2.3)', () => {
    it('stores the announcement once and tells the profile and its chat partners', async () => {
      const device = await announce(0);
      expect(device).toMatchObject({
        device_key: DEVICE_1,
        approval_public_key: V.keys.approval_1_public_key,
        pq: null
      });
      expect(db.devices.get(DEVICE_1)).toMatchObject({
        pq_approval_public_key: V.keys.approval_1_public_key,
        pq_approval_key_signature: V.announcements[0].signature,
        pq_approval_announced_at: START
      });
      expect(pqEvents).toEqual([[[P, CLAIMER], { profile_id: P }]]);
      // The same values again: the device, no new event.
      expect((await announce(0)).approval_public_key).toBe(
        V.keys.approval_1_public_key
      );
      expect(pqEvents).toHaveLength(1);
    });

    it('refuses a different key once one is announced (409)', async () => {
      await announce(0);
      const approvalKeyHash = V.keys.approval_2_key_hash;
      const signature = deviceKeys[0].sign(
        e2eePqAnnouncementDigest({ deviceKey: DEVICE_1, approvalKeyHash })
      );
      await expectE2eeError(
        pq.announceApprovalKey(P, DEVICE_1, {
          approval_public_key: V.keys.approval_2_public_key,
          signature
        }),
        'E2EE_PQ_CONFLICT',
        'approval_key_announced'
      );
    });

    it('refuses a signature by another device key', async () => {
      await expectE2eeError(
        pq.announceApprovalKey(P, DEVICE_1, {
          approval_public_key: V.keys.approval_1_public_key,
          signature: V.announcements[1].signature
        }),
        'E2EE_BAD_SIGNATURE'
      );
    });

    it('refuses a device of another profile or a revoked device', async () => {
      await expectE2eeError(
        pq.announceApprovalKey(CLAIMER, DEVICE_1, {
          approval_public_key: V.keys.approval_1_public_key,
          signature: V.announcements[0].signature
        }),
        'E2EE_NOT_YOUR_DEVICE'
      );
      db.devices.set(DEVICE_1, deviceRow(DEVICE_1, P, { revoked_at: START }));
      await expectE2eeError(announce(0), 'E2EE_NOT_YOUR_DEVICE');
    });
  });

  describe('enrolments (2.1, 4)', () => {
    it('validates the optional recovery generation outside the signed fields', () => {
      const validate = (id: unknown) =>
        e2eePqEnrolmentSchema.validate({
          ...vectorEnrolmentRequest(),
          expected_backup_id: id
        }).error;
      expect(validate(undefined)).toBeUndefined();
      expect(validate(db.activeBackupId)).toBeUndefined();
      for (const id of ['', '0xaa', '0x' + 'A'.repeat(32), null, 0]) {
        expect(validate(id)).toBeDefined();
      }
    });

    it('rechecks the launch gate after waiting for the profile lock', async () => {
      await announce(0);
      expect((await devices.getMe(P)).pq_enrolment_enabled).toBe(true);
      db.onLockProfile = () => {
        delete process.env.E2EE_PQ_ENROLMENT_ENABLED;
      };
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_PQ_CONFLICT',
        'enrolment_disabled'
      );
      expect((await devices.getMe(P)).pq_enrolment_enabled).toBe(false);
      expect(db.enrolments).toHaveLength(0);
      expect(pqEvents).toHaveLength(1);
    });

    it('stores the vector enrolment, idempotently', async () => {
      await announce(0);
      const enrolment = await pq.createEnrolment(P, vectorEnrolmentRequest());
      expect(enrolment).toEqual({
        id: V.enrolment.id,
        profile_id: P,
        wallet: V.keys.wallet,
        key_type: 8,
        root_key_hash: V.keys.root_key_hash,
        control_key_hash: V.keys.approval_1_key_hash,
        previous_root_key_hash: V.constants.zero32,
        device_set: V.enrolment.fields.device_set,
        nonce: V.enrolment.fields.nonce,
        device_keys: [...V.enrolment.device_keys].sort((a, b) =>
          a.localeCompare(b)
        ),
        issued_at: V.enrolment.fields.issued_at,
        wallet_signature: V.enrolment.wallet_signature,
        verified_via: 'eoa',
        created_at: START,
        reset_of: null
      });
      expect(pqEvents).toHaveLength(2);
      now += 1000;
      expect(await pq.createEnrolment(P, vectorEnrolmentRequest())).toEqual(
        enrolment
      );
      expect(db.enrolments).toHaveLength(1);
      expect(pqEvents).toHaveLength(2);
    });

    it('permits only exact stored retries past the freshness window', async () => {
      await announce(0);
      const stored = await pq.createEnrolment(P, vectorEnrolmentRequest());
      now += 2 * DAY_MS;
      expect(await pq.createEnrolment(P, vectorEnrolmentRequest())).toEqual(
        stored
      );
      await expectE2eeError(
        pq.createEnrolment(P, {
          ...vectorEnrolmentRequest(),
          wallet_signature: '0x00'
        }),
        'E2EE_BAD_PQ_ENROLMENT',
        'issued_too_long_ago'
      );
      expect(db.enrolments).toHaveLength(1);
    });

    it('rechecks signed enrolment freshness after waiting for the profile lock', async () => {
      await announce(0);
      db.onLockProfile = () => {
        now += 2 * DAY_MS;
      };
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'issued_too_long_ago'
      );
      expect(db.enrolments).toHaveLength(0);
    });

    it('keeps committed writes successful if notification lookup is unavailable', async () => {
      jest
        .spyOn(db, 'getProfilesSharingRosters')
        .mockRejectedValue(new Error('offline'));
      await enrolWithVectorChain([0]);
      expect(db.enrolments).toHaveLength(1);
      expect(db.grants).toHaveLength(1);
    });

    it('needs the enrolling device (holder of the control key) in the set', async () => {
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'control_key_not_listed'
      );
      // Device 2 announced, but its key is not the control key.
      await announce(1);
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'control_key_not_listed'
      );
    });

    it('refuses a listed device that is not an active device of the caller', async () => {
      await announce(0);
      db.devices.set(DEVICE_3, deviceRow(DEVICE_3, P, { revoked_at: START }));
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'device_not_active'
      );
      db.devices.set(DEVICE_3, deviceRow(DEVICE_3, CLAIMER));
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'device_not_active'
      );
    });

    it.each([
      [
        'another profile',
        () => pq.createEnrolment(CLAIMER, vectorEnrolmentRequest()),
        'profile'
      ],
      [
        'a device list that does not hash to device_set',
        () =>
          pq.createEnrolment(P, {
            ...vectorEnrolmentRequest(),
            device_keys: [DEVICE_1, DEVICE_2]
          }),
        'device_set'
      ],
      [
        'a signature by another wallet',
        () =>
          pq.createEnrolment(P, {
            ...vectorEnrolmentRequest(),
            // The other recovery id (v 27 <-> 28) recovers another address.
            wallet_signature: V.enrolment.wallet_signature.replace(
              /(1b|1c)$/,
              (v) => (v === '1b' ? '1c' : '1b')
            )
          }),
        'signer_mismatch'
      ]
    ])('refuses %s', async (_name, run, reason) => {
      await announce(0);
      await expectE2eeError(run(), 'E2EE_BAD_PQ_ENROLMENT', reason);
    });

    it.each([
      ['invalid', 'signer_mismatch'],
      ['hasCode', 'contract_wallet_unavailable'],
      ['isValidSignature', 'contract_wallet_unavailable']
    ])(
      'distinguishes EIP-1271 rejection from %s failure',
      async (failure, reason) => {
        await announce(0);
        const verifier = {
          hasCode: jest.fn(async () => true),
          isValidSignature: jest.fn(async () => false)
        };
        if (failure === 'hasCode' || failure === 'isValidSignature') {
          verifier[failure].mockRejectedValueOnce(new Error('RPC offline'));
        }
        const service = new E2eePqService({
          ...deps,
          contractWalletVerifier: verifier
        });
        const error = await expectE2eeError(
          service.createEnrolment(P, {
            ...vectorEnrolmentRequest(),
            wallet_signature: '0xabcd'
          }),
          'E2EE_BAD_PQ_ENROLMENT',
          reason
        );
        expect(error.getStatusCode()).toBe(400);
        expect(verifier.hasCode).toHaveBeenCalledTimes(1);
        expect(verifier.isValidSignature).toHaveBeenCalledTimes(
          failure === 'hasCode' ? 0 : 1
        );
        expect(db.enrolments).toHaveLength(0);
      }
    );

    it('refuses a wallet that does not belong to the caller', async () => {
      await announce(0);
      walletProfiles.set(V.keys.wallet, CLAIMER);
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'wallet_not_in_profile'
      );
    });

    it('refuses an enrolment issued more than a day ago', async () => {
      await announce(0);
      now = E2EE_PQ_VECTOR_NOW_MS + DAY_MS + 1000;
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'issued_too_long_ago'
      );
    });

    it('never accepts a nonce twice', async () => {
      await announce(0);
      await pq.createEnrolment(P, vectorEnrolmentRequest());
      process.env.E2EE_PQ_WALLET_RESET = 'on';
      await expectE2eeError(
        pq.createEnrolment(
          P,
          await signedEnrolmentRequest({ nonce: V.enrolment.fields.nonce })
        ),
        'E2EE_BAD_PQ_ENROLMENT',
        'nonce_reused'
      );
    });

    it('reports a nonce another profile took meanwhile (unique key) as nonce_reused', async () => {
      await announce(0);
      // Another profile's enrolment with the same nonce committed between
      // the lookup and the insert.
      db.enrolments.push({
        id: `0x${'ee'.repeat(32)}`,
        profile_id: CLAIMER,
        wallet: `0x${'11'.repeat(20)}`,
        key_type: 8,
        root_key_hash: `0x${'21'.repeat(32)}`,
        control_key_hash: `0x${'22'.repeat(32)}`,
        previous_root_key_hash: V.constants.zero32,
        device_set: `0x${'23'.repeat(32)}`,
        nonce: V.enrolment.fields.nonce,
        device_keys: CLAIMER_DEVICE,
        issued_at_seconds: V.enrolment.fields.issued_at,
        wallet_signature: '0x',
        verified_via: 'eoa',
        created_at: START,
        superseded_at: null,
        reset_of: null
      });
      jest.spyOn(db, 'getPqEnrolmentByNonce').mockResolvedValueOnce(null);
      await expectE2eeError(
        pq.createEnrolment(P, vectorEnrolmentRequest()),
        'E2EE_BAD_PQ_ENROLMENT',
        'nonce_reused'
      );
      expect(await db.getCurrentPqEnrolment(P)).toBeNull();
    });

    it('refuses a second wallet enrolment while E2EE_PQ_WALLET_RESET is off (409)', async () => {
      await announce(0);
      await pq.createEnrolment(P, vectorEnrolmentRequest());
      const second = await signedEnrolmentRequest({});
      expect(second.enrolment.previous_root_key_hash).toBe(V.constants.zero32);
      for (const setting of [undefined, 'off', 'nonsense']) {
        if (setting === undefined) delete process.env.E2EE_PQ_WALLET_RESET;
        else process.env.E2EE_PQ_WALLET_RESET = setting;
        const error = await expectE2eeError(
          pq.createEnrolment(P, second),
          'E2EE_PQ_CONFLICT',
          'enrolled'
        );
        expect(error.getStatusCode()).toBe(409);
      }
      expect(db.enrolments).toHaveLength(1);
    });

    it('with resets on, refuses a reset while an approved device was seen in the last 7 days', async () => {
      await enrolWithVectorChain([0]);
      process.env.E2EE_PQ_WALLET_RESET = 'on';
      db.devices.set(
        DEVICE_1,
        deviceRow(DEVICE_1, P, {
          ...db.devices.get(DEVICE_1),
          last_seen_at: START - 7 * DAY_MS + 1000
        })
      );
      await expectE2eeError(
        pq.createEnrolment(P, await signedEnrolmentRequest({})),
        'E2EE_PQ_CONFLICT',
        'reset_blocked'
      );
    });

    it('with resets on, accepts a reset once no approved device was seen for 7 days', async () => {
      await enrolWithVectorChain([0]);
      process.env.E2EE_PQ_WALLET_RESET = 'on';
      // Device 2 was seen today but is not approved; device 1 is approved
      // and idle for more than 7 days.
      db.devices.set(
        DEVICE_1,
        deviceRow(DEVICE_1, P, {
          ...db.devices.get(DEVICE_1),
          last_seen_at: START - 8 * DAY_MS
        })
      );
      db.devices.set(
        DEVICE_2,
        deviceRow(DEVICE_2, P, {
          ...db.devices.get(DEVICE_2),
          last_seen_at: START
        })
      );
      now += 1000;
      const reset = await pq.createEnrolment(
        P,
        await signedEnrolmentRequest({})
      );
      expect(reset.reset_of).toBe(V.enrolment.id);
      const profile = await pq.getProfilePq(P);
      expect(profile.enrolment!.id).toBe(reset.id);
      expect(profile.previous_enrolments).toEqual([
        {
          id: V.enrolment.id,
          root_key_hash: V.keys.root_key_hash,
          created_at: START,
          superseded_at: START + 1000
        }
      ]);
      // Grants under the superseded enrolment approve nothing.
      expect(profile.grants).toEqual([]);
      const lookup = await devices.lookupDevices({ device_keys: [DEVICE_1] });
      expect(lookup.devices[0].pq).toBeNull();
    });

    describe('with resets on, a device approved when it was revoked (v1.2 10.5)', () => {
      /** A reset from device 2, with device 1 (the old control key) gone. */
      const resetRequest = () =>
        signedEnrolmentRequest(
          { control_key_hash: V.keys.approval_2_key_hash },
          [DEVICE_2, DEVICE_3]
        );

      beforeEach(async () => {
        await enrolWithVectorChain([0]);
        process.env.E2EE_PQ_WALLET_RESET = 'on';
      });

      it('blocks a reset for 7 days after its revocation', async () => {
        db.devices.set(
          DEVICE_1,
          deviceRow(DEVICE_1, P, {
            ...db.devices.get(DEVICE_1),
            last_seen_at: START,
            revoked_at: START + DAY_MS
          })
        );
        now = START + 8 * DAY_MS - 1000;
        await expectE2eeError(
          pq.createEnrolment(P, await resetRequest()),
          'E2EE_PQ_CONFLICT',
          'reset_blocked'
        );
        now = START + 8 * DAY_MS + 1000;
        const reset = await pq.createEnrolment(P, await resetRequest());
        expect(reset.reset_of).toBe(V.enrolment.id);
      });

      it('keeps the reset blocker if ordering pushed revoked_at past expiry', async () => {
        const expiry = START + DAY_MS;
        db.grants[0] = {
          ...db.grants[0],
          expires_at_seconds: Math.floor(expiry / 1000),
          created_at: expiry - 1
        };
        now = expiry - 1;
        expect((await revoke(0, 0)).revoked_at).toBe(expiry);
        now += DAY_MS;
        await expectE2eeError(
          pq.createEnrolment(P, await resetRequest()),
          'E2EE_PQ_CONFLICT',
          'reset_blocked'
        );
      });

      it('does not count a device whose approval had expired when it was revoked', async () => {
        const [grant] = db.grants;
        db.grants[0] = {
          ...grant,
          expires_at_seconds: Math.floor((START + DAY_MS) / 1000)
        };
        db.devices.set(
          DEVICE_1,
          deviceRow(DEVICE_1, P, {
            ...db.devices.get(DEVICE_1),
            last_seen_at: START,
            revoked_at: START + 2 * DAY_MS
          })
        );
        now = START + 3 * DAY_MS;
        const reset = await pq.createEnrolment(P, await resetRequest());
        expect(reset.reset_of).toBe(V.enrolment.id);
      });
    });
  });

  describe('key grants (2.2, 3)', () => {
    it('stores the vector chain in server order, idempotently', async () => {
      await announce(0);
      await announce(1);
      await pq.createEnrolment(P, vectorEnrolmentRequest());
      const stored = [];
      for (const index of [0, 1, 2]) {
        stored.push(await pq.createGrant(P, vectorGrantRequest(index)));
      }
      expect(stored.map((grant) => [grant.id, grant.seq])).toEqual([
        [V.grants[0].id, 1],
        [V.grants[1].id, 2],
        [V.grants[2].id, 3]
      ]);
      expect(stored[0]).toEqual({
        id: V.grants[0].id,
        seq: 1,
        profile_id: P,
        enrolment_id: V.enrolment.id,
        device_key: DEVICE_1,
        approval_key_hash: V.keys.approval_1_key_hash,
        ciphersuites: [78],
        issued_at: V.grants[0].fields.issued_at,
        expires_at: V.grants[0].fields.expires_at,
        signer_key_hash: V.keys.approval_1_key_hash,
        signer_public_key: V.keys.approval_1_public_key,
        signature: V.grants[0].signature,
        created_at: START
      });
      const eventsBefore = pqEvents.length;
      expect(await pq.createGrant(P, vectorGrantRequest(1))).toEqual(stored[1]);
      expect(db.grants).toHaveLength(3);
      expect(pqEvents).toHaveLength(eventsBefore);
    });

    it('refuses the invalid vector (another grant signature)', async () => {
      await enrolWithVectorChain([0]);
      const [invalid] = V.invalid_grants;
      await expectE2eeError(
        pq.createGrant(P, {
          grant: {
            ...invalid.fields,
            ciphersuites: [...invalid.fields.ciphersuites]
          },
          signer_public_key: invalid.signer_public_key,
          signature: invalid.signature
        }),
        'E2EE_BAD_PQ_GRANT',
        'signature'
      );
    });

    it('refuses a grant before the profile is enrolled', async () => {
      await announce(0);
      await expectE2eeError(
        pq.createGrant(P, vectorGrantRequest(0)),
        'E2EE_BAD_PQ_GRANT',
        'not_enrolled'
      );
    });

    it('refuses a grant chained to another enrolment', async () => {
      await enrolWithVectorChain([]);
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { enrolment: `0x${'ab'.repeat(32)}` },
            V.keys.root_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'enrolment'
      );
    });

    it('refuses a correctly signed grant for another profile’s device', async () => {
      await enrolWithVectorChain([]);
      db.devices.set(DEVICE_3, deviceRow(DEVICE_3, CLAIMER));
      const error = await expectE2eeError(
        pq.createGrant(P, vectorGrantRequest(2)),
        'E2EE_NOT_YOUR_DEVICE'
      );
      expect(error.getStatusCode()).toBe(403);
      expect(db.grants).toHaveLength(0);
    });

    it('refuses a grant whose submitted signer key does not match its hash', async () => {
      await enrolWithVectorChain([]);
      const error = await expectE2eeError(
        pq.createGrant(P, {
          ...vectorGrantRequest(0),
          signer_public_key: V.keys.approval_2_public_key
        }),
        'E2EE_BAD_PQ_GRANT',
        'signer_key_hash'
      );
      expect(error.getStatusCode()).toBe(400);
      expect(db.grants).toHaveLength(0);
    });

    it('refuses a grant of another profile, an expired one, and one for a revoked device', async () => {
      await enrolWithVectorChain([]);
      await expectE2eeError(
        lenient.createGrant(
          CLAIMER,
          fakeGrantRequest({}, V.keys.root_public_key)
        ),
        'E2EE_BAD_PQ_GRANT',
        'profile'
      );
      const issuedAt = Math.floor(now / 1000) - 120;
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            {
              issued_at: issuedAt,
              expires_at: Math.floor(issuedAt / 60) * 60 + 60
            },
            V.keys.root_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'expired'
      );
      db.devices.set(
        DEVICE_3,
        deviceRow(DEVICE_3, P, { revoked_at: START - 1000 })
      );
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
            V.keys.root_public_key
          )
        ),
        'E2EE_NOT_YOUR_DEVICE'
      );
    });

    it('refuses a grant signed by the key of a device revoked before it', async () => {
      await enrolWithVectorChain([0]);
      db.devices.set(
        DEVICE_1,
        deviceRow(DEVICE_1, P, {
          ...db.devices.get(DEVICE_1),
          revoked_at: START + 500
        })
      );
      now = START + 1000;
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
            V.keys.approval_1_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'signer_revoked'
      );
      // The root key still approves.
      const byRoot = await lenient.createGrant(
        P,
        fakeGrantRequest(
          { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
          V.keys.root_public_key
        )
      );
      expect(byRoot.seq).toBe(2);
    });

    it('refuses a grant signed by the key of a device revoked with a clock ahead of this instance (the signer_revoked guard)', async () => {
      await enrolWithVectorChain([0]);
      // Another API instance's clock ran ahead: the committed revocation's
      // revoked_at is after this grant's created_at, so section 3 alone
      // would still count the signer active. Only the guard refuses it.
      db.devices.set(
        DEVICE_1,
        deviceRow(DEVICE_1, P, {
          ...db.devices.get(DEVICE_1),
          revoked_at: START + 5000
        })
      );
      now = START + 1000;
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
            V.keys.approval_1_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'signer_revoked'
      );
    });

    it('refuses a suite set other than the device registered', async () => {
      await enrolWithVectorChain([]);
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            {
              device_key: DEVICE_3,
              approval_key_hash: V.constants.zero32,
              ciphersuites: [79]
            },
            V.keys.root_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'ciphersuites_mismatch'
      );
    });

    it('refuses an approval key already bound to another device', async () => {
      await enrolWithVectorChain([0]);
      // Device 3 announces device 1's approval key (it is public).
      const digest = e2eePqAnnouncementDigest({
        deviceKey: DEVICE_3,
        approvalKeyHash: V.keys.approval_1_key_hash
      });
      await pq.announceApprovalKey(P, DEVICE_3, {
        approval_public_key: V.keys.approval_1_public_key,
        signature: deviceKeys[2].sign(digest)
      });
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            {
              device_key: DEVICE_3,
              approval_key_hash: V.keys.approval_1_key_hash
            },
            V.keys.root_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'approval_key_bound'
      );
    });

    /** Copies of the stored grant at `index` until `count` grants are stored. */
    function padStoredGrants(index: number, count: number) {
      const template = db.grants[index];
      for (let i = db.grants.length; i < count; i++) {
        db.grants.push({
          ...template,
          id: `0x${(i + 1).toString(16).padStart(64, '0')}`
        });
      }
    }

    it(`stores at most ${E2EE_PQ_MAX_GRANTS_PER_ENROLMENT} grants per enrolment, root-signed ones ${E2EE_PQ_ROOT_GRANT_RESERVE} more`, async () => {
      expect(E2EE_PQ_MAX_GRANTS_PER_ENROLMENT).toBe(448);
      expect(E2EE_PQ_ROOT_GRANT_RESERVE).toBe(64);
      await enrolWithVectorChain([0, 2]);
      padStoredGrants(1, E2EE_PQ_MAX_GRANTS_PER_ENROLMENT);
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_2, approval_key_hash: V.constants.zero32 },
            V.keys.approval_1_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'too_many_grants'
      );
      // The recovery code still approves a device past the approval keys' cap.
      const byRoot = await lenient.createGrant(
        P,
        fakeGrantRequest(
          { device_key: DEVICE_2, approval_key_hash: V.constants.zero32 },
          V.keys.root_public_key
        )
      );
      expect(byRoot.device_key).toBe(DEVICE_2);
      expect(db.grants).toHaveLength(E2EE_PQ_MAX_GRANTS_PER_ENROLMENT + 1);
      // The last grant of the reserve is accepted ...
      const total =
        E2EE_PQ_MAX_GRANTS_PER_ENROLMENT + E2EE_PQ_ROOT_GRANT_RESERVE;
      padStoredGrants(1, total - 1);
      // (The padding copies device 3's grant; device 2 has one, so its own
      // cap is far off. A later clock gives this grant its own id.)
      now += 60_000;
      const last = await lenient.createGrant(
        P,
        fakeGrantRequest(
          { device_key: DEVICE_2, approval_key_hash: V.constants.zero32 },
          V.keys.root_public_key
        )
      );
      expect(last.device_key).toBe(DEVICE_2);
      expect(db.grants).toHaveLength(total);
      // ... and nothing is uncapped: the next one is refused.
      now += 60_000;
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
            V.keys.root_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'too_many_grants'
      );
    });

    it(`stores at most ${E2EE_PQ_MAX_GRANTS_PER_DEVICE} grants per device key, root-signed ones included (contract v1.4 section 12)`, async () => {
      await enrolWithVectorChain([0]);
      padStoredGrants(0, E2EE_PQ_MAX_GRANTS_PER_DEVICE);
      const renewal = (signer: string) =>
        lenient.createGrant(
          P,
          fakeGrantRequest(
            {
              device_key: DEVICE_1,
              approval_key_hash: V.keys.approval_1_key_hash
            },
            signer
          )
        );
      await expectE2eeError(
        renewal(V.keys.approval_1_public_key),
        'E2EE_BAD_PQ_GRANT',
        'too_many_device_grants'
      );
      // Another device is not held back by device 1's grants.
      const other = await lenient.createGrant(
        P,
        fakeGrantRequest(
          { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
          V.keys.approval_1_public_key
        )
      );
      expect(other.device_key).toBe(DEVICE_3);
      // The root key counts too; a new device (no grants) is always open to it.
      await expectE2eeError(
        renewal(V.keys.root_public_key),
        'E2EE_BAD_PQ_GRANT',
        'too_many_device_grants'
      );
    });

    it('fits 512 grants, 128 extra active devices and 32 prior enrolments within 6 MB', () => {
      // A stored grant as GET /e2ee/profiles/{id}/pq returns it, every field
      // at its longest (profile_id as long as its column allows).
      const word = `0x${'f'.repeat(64)}`;
      const grant = {
        id: word,
        seq: Number.MAX_SAFE_INTEGER,
        profile_id: 'p'.repeat(100),
        enrolment_id: word,
        device_key: word,
        approval_key_hash: word,
        ciphersuites: [65535, 65534, 65533, 65532],
        issued_at: Number.MAX_SAFE_INTEGER,
        expires_at: Number.MAX_SAFE_INTEGER,
        signer_key_hash: word,
        signer_public_key: word,
        signature: `${'A'.repeat(10474)}==`,
        created_at: Number.MAX_SAFE_INTEGER
      };
      const count =
        E2EE_PQ_MAX_GRANTS_PER_ENROLMENT + E2EE_PQ_ROOT_GRANT_RESERVE;
      // Listed devices: one per grant at most, plus the active ones. Active
      // devices are not hard-capped (renewals can keep unseen devices
      // unexpired); 128 models them here.
      const device = {
        device_key: word,
        created_at: Number.MAX_SAFE_INTEGER,
        revoked_at: Number.MAX_SAFE_INTEGER,
        approval_public_key: word,
        approval_key_signature: `0x${'f'.repeat(128)}`
      };
      const enrolment = {
        id: word,
        profile_id: 'p'.repeat(100),
        wallet: `0x${'f'.repeat(40)}`,
        key_type: 8,
        root_key_hash: word,
        control_key_hash: word,
        previous_root_key_hash: word,
        device_set: word,
        nonce: word,
        device_keys: Array.from({ length: 10 }, () => word),
        issued_at: Number.MAX_SAFE_INTEGER,
        wallet_signature: `0x${'f'.repeat(20000)}`,
        verified_via: 'eip1271',
        created_at: Number.MAX_SAFE_INTEGER,
        reset_of: word
      };
      const record = JSON.stringify({
        profile_id: 'p'.repeat(100),
        enrolment,
        previous_enrolments: Array.from({ length: 32 }, () => ({
          id: word,
          root_key_hash: word,
          created_at: Number.MAX_SAFE_INTEGER,
          superseded_at: Number.MAX_SAFE_INTEGER
        })),
        grants: Array.from({ length: count }, () => grant),
        devices: Array.from({ length: count + 128 }, () => device),
        cutoff_at: Number.MAX_SAFE_INTEGER
      });
      // The whole record, with room for the response wrapper, under the API's
      // 6,291,456-byte response limit.
      expect(Buffer.byteLength(record)).toBeLessThan(6_200_000);
    });

    it('refuses a grant signed by the unbound control key unless it binds it (v1.2 10.1)', async () => {
      await announce(0);
      await announce(1);
      await pq.createEnrolment(P, vectorEnrolmentRequest());
      // Vector grant 2 (approval key 1 introducing approval key 2) before
      // grant 1 bound approval key 1 to device 1.
      await expectE2eeError(
        pq.createGrant(P, vectorGrantRequest(1)),
        'E2EE_BAD_PQ_GRANT',
        'control_key_unbound'
      );
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_3, approval_key_hash: V.constants.zero32 },
            V.keys.approval_1_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'control_key_unbound'
      );
      expect(db.grants).toHaveLength(0);
      // The enrolling device's self-grant first, then the rest.
      expect((await pq.createGrant(P, vectorGrantRequest(0))).seq).toBe(1);
      expect((await pq.createGrant(P, vectorGrantRequest(1))).seq).toBe(2);
    });

    it('checks suites against the registration only when a grant is posted (v1.2 10.2)', async () => {
      await enrolWithVectorChain([0]);
      // Device 1 renews its wallet grant for two suites after its grant.
      db.devices.set(
        DEVICE_1,
        deviceRow(DEVICE_1, P, {
          ...db.devices.get(DEVICE_1),
          ciphersuites: '78.79'
        })
      );
      // The stored [78] grant still approves it and still binds its key.
      expect((await devices.getDevice(DEVICE_1)).pq).toMatchObject({
        grant_id: V.grants[0].id,
        approved: true
      });
      expect((await pq.createGrant(P, vectorGrantRequest(1))).seq).toBe(2);
      // A grant posted now names the registered suites.
      const renewal = (ciphersuites: number[]) =>
        lenient.createGrant(
          P,
          fakeGrantRequest(
            {
              device_key: DEVICE_1,
              approval_key_hash: V.keys.approval_1_key_hash,
              ciphersuites
            },
            V.keys.approval_1_public_key
          )
        );
      await expectE2eeError(
        renewal([78]),
        'E2EE_BAD_PQ_GRANT',
        'ciphersuites_mismatch'
      );
      expect((await renewal([78, 79])).ciphersuites).toEqual([78, 79]);
    });

    it('never stores a grant expiring while waiting for the profile lock', async () => {
      await enrolWithVectorChain([]);
      db.onLockProfile = () => {
        now = V.grants[0].fields.expires_at * 1000;
      };
      await expectE2eeError(
        pq.createGrant(P, vectorGrantRequest(0)),
        'E2EE_BAD_PQ_GRANT',
        'expired'
      );
      expect(db.grants).toHaveLength(0);
    });

    it('returns a stored grant posted again after it expired', async () => {
      await enrolWithVectorChain([0]);
      const [stored] = db.grants;
      now = (V.grants[0].fields.expires_at + 60) * 1000;
      const again = await pq.createGrant(P, vectorGrantRequest(0));
      expect(again.id).toBe(stored.id);
      expect(again.seq).toBe(stored.seq);
      expect(db.grants).toHaveLength(1);
    });
  });

  describe('revocations (v1.2 10.3, 10.4)', () => {
    it('locks the profile first and reads the time after the lock', async () => {
      await enrolWithVectorChain([0]);
      // A grant takes the profile, then the device rows.
      db.lockLog.length = 0;
      await pq.createGrant(P, vectorGrantRequest(2));
      expect(db.lockLog).toEqual([`profile:${P}`, `devices:${P}`]);
      now = START + 1000;
      // Waiting for the profile lock takes half a second.
      db.onLockProfile = () => {
        now += 500;
      };
      db.lockLog.length = 0;
      const revoked = await revoke(2, 2);
      expect(db.lockLog).toEqual([`profile:${P}`, `device:${DEVICE_3}`]);
      expect(revoked.revoked_at).toBe(START + 1500);
    });

    it('writes revoked_at after the latest grant whatever the clocks, keeping the signed time', async () => {
      await enrolWithVectorChain([0, 1]);
      // Grant 2 (signed by approval key 1) was stored by an API instance
      // whose clock runs a minute ahead.
      db.grants[1] = { ...db.grants[1], created_at: START + 60_000 };
      now = START + 1000;
      const request = revocationRequest(0, 0);
      const revoked = await devices.revokeDevice(P, DEVICE_1, request);
      expect(revoked.revoked_at).toBe(START + 60_001);
      // The Ed25519 signature covers the device's revoked_at, kept as signed.
      expect(revoked.revocation).toEqual({
        revoker_device_key: DEVICE_1,
        revoked_at: request.revoked_at,
        signature: request.signature
      });
      const { revocation } = revoked;
      expect(
        verifyE2eeEd25519(
          DEVICE_1,
          e2eeRevokeDigest({
            targetDeviceKey: DEVICE_1,
            revokerDeviceKey: revocation!.revoker_device_key,
            revokedAtSeconds: revocation!.revoked_at
          }),
          revocation!.signature
        )
      ).toBe(true);
      // Every stored grant stays valid for a client replaying the chain.
      const replay = await replayAsClient();
      expect(replay.grants.map((grant) => grant.reason)).toEqual([null, null]);
      expect(replay.approvals.get(DEVICE_1)!.approved).toBe(false);
      expect(replay.approvals.get(DEVICE_2)!.approved).toBe(true);
    });

    it('does the same for a revocation by the sign-in grant, which needs no approved device', async () => {
      const grantId = `0x${'9a'.repeat(32)}`;
      db.devices.set(
        DEVICE_3,
        deviceRow(DEVICE_3, P, {
          grant_id: grantId,
          grant_message: 'sign-in grant'
        })
      );
      await enrolWithVectorChain([0, 2]);
      db.grants[1] = { ...db.grants[1], created_at: START + 60_000 };
      now = START + 1000;
      db.lockLog.length = 0;
      await devices.revokeDeviceOfLoginGrant(grantId);
      expect(db.lockLog).toEqual([`profile:${P}`, `device:${DEVICE_3}`]);
      expect(db.devices.get(DEVICE_3)!.pq_revoked_at).toBe(START + 1000);
      expect(db.devices.get(DEVICE_3)!.revoked_at).toBe(START + 60_001);
      expect(db.devices.get(DEVICE_3)!.revocation_signature).toBeNull();
    });

    it('keeps an approved device from being revoked by a device that is not approved', async () => {
      await enrolWithVectorChain([0]);
      const error = await expectE2eeError(
        revoke(0, 1),
        'E2EE_FORBIDDEN',
        'revoker_not_approved'
      );
      expect(error.getStatusCode()).toBe(403);
      expect(db.devices.get(DEVICE_1)!.revoked_at).toBeNull();
    });

    it('lets an approved device revoke another approved device, and any device revoke itself', async () => {
      await enrolWithVectorChain([0, 2]);
      // In the same millisecond as the grants: one past the latest.
      expect((await revoke(0, 2)).revoked_at).toBe(START + 1);
      now += 1000;
      expect((await revoke(2, 2)).revoked_at).toBe(START + 1000);
    });

    it('lets any active own device revoke a device that is not approved', async () => {
      await enrolWithVectorChain([0]);
      now += 1000;
      expect((await revoke(1, 2)).revoked_at).toBe(START + 1000);
    });

    it('leaves revocations as they were before the profile enrols', async () => {
      expect((await revoke(0, 1)).revoked_at).toBe(START);
    });
  });

  describe('reads', () => {
    it('lists only active devices and devices a grant names', async () => {
      await enrolWithVectorChain([0]);
      // Revoked and never granted, expired and never granted: left out.
      db.devices.set(
        DEVICE_2,
        deviceRow(DEVICE_2, P, {
          ...db.devices.get(DEVICE_2),
          revoked_at: START - 1000
        })
      );
      db.devices.set(
        DEVICE_3,
        deviceRow(DEVICE_3, P, {
          expires_at_seconds: Math.floor((START - 1000) / 1000)
        })
      );
      // Revoked but named by a grant: kept (its revocation time counts).
      db.devices.set(
        DEVICE_1,
        deviceRow(DEVICE_1, P, {
          ...db.devices.get(DEVICE_1),
          revoked_at: START + 500
        })
      );
      now = START + 1000;
      const listed = (await pq.getProfilePq(P)).devices.map(
        (device) => device.device_key
      );
      expect(listed).toEqual([DEVICE_1]);
    });

    it('serves the profile record clients verify from', async () => {
      process.env.E2EE_PQ_CUTOFF = '2027-01-15T00:00:00Z';
      await enrolWithVectorChain();
      const profile = await pq.getProfilePq(P);
      expect(profile.profile_id).toBe(P);
      expect(profile.enrolment!.id).toBe(V.enrolment.id);
      expect(profile.previous_enrolments).toEqual([]);
      expect(profile.grants.map((grant) => grant.id)).toEqual(
        V.grants.map((grant) => grant.id)
      );
      expect(profile.grants.map((grant) => grant.signature)).toEqual(
        V.grants.map((grant) => grant.signature)
      );
      expect(profile.devices).toEqual([
        {
          device_key: DEVICE_1,
          created_at: START - DAY_MS,
          revoked_at: null,
          approval_public_key: V.keys.approval_1_public_key,
          approval_key_signature: V.announcements[0].signature
        },
        {
          device_key: DEVICE_2,
          created_at: START - DAY_MS,
          revoked_at: null,
          approval_public_key: V.keys.approval_2_public_key,
          approval_key_signature: V.announcements[1].signature
        },
        {
          device_key: DEVICE_3,
          created_at: START - DAY_MS,
          revoked_at: null,
          approval_public_key: null,
          approval_key_signature: null
        }
      ]);
      expect(profile.cutoff_at).toBe(Date.UTC(2027, 0, 15));
      expect(await pq.getProfilePq('nobody')).toEqual({
        profile_id: 'nobody',
        enrolment: null,
        previous_enrolments: [],
        grants: [],
        devices: [],
        cutoff_at: Date.UTC(2027, 0, 15)
      });
    });

    it('adds the approval key and the server verdict to device records', async () => {
      await enrolWithVectorChain([0, 2]);
      const listed = await devices.getProfileDevices(P, 78);
      expect(
        listed.map((device) => [
          device.device_key,
          device.approval_public_key,
          device.pq
        ])
      ).toEqual([
        [
          DEVICE_1,
          V.keys.approval_1_public_key,
          {
            grant_id: V.grants[0].id,
            approval_key_hash: V.keys.approval_1_key_hash,
            signer_key_hash: V.keys.approval_1_key_hash,
            issued_at: V.grants[0].fields.issued_at,
            expires_at: V.grants[0].fields.expires_at,
            approved: true
          }
        ],
        [DEVICE_2, V.keys.approval_2_public_key, null],
        [
          DEVICE_3,
          null,
          expect.objectContaining({ grant_id: V.grants[2].id, approved: true })
        ]
      ]);
      expect(JSON.stringify(listed)).not.toContain(V.grants[0].signature);
      // Expired: still the latest grant, no longer approved.
      now = V.grants[0].fields.expires_at * 1000;
      expect((await devices.getDevice(DEVICE_1)).pq).toMatchObject({
        grant_id: V.grants[0].id,
        approved: false
      });
    });

    it('tells the caller its enrolment and the cutoff in GET /e2ee/me', async () => {
      const before = await devices.getMe(P);
      expect(before.pq_enrolment_id).toBeNull();
      expect(before.pq_cutoff_at).toBeNull();
      process.env.E2EE_PQ_CUTOFF = String(Date.UTC(2027, 0, 15));
      await enrolWithVectorChain([]);
      const after = await devices.getMe(P);
      expect(after.pq_enrolment_id).toBe(V.enrolment.id);
      expect(after.pq_cutoff_at).toBe(Date.UTC(2027, 0, 15));
    });
  });

  describe('claims (section 6)', () => {
    const claim = (pqAware?: boolean, profiles: string[] = [P]) =>
      devices.claimKeyPackages(CLAIMER, {
        targets: profiles.map((profileId) => ({ profile_id: profileId })),
        claimer_device_key: CLAIMER_DEVICE,
        ciphersuite: 78,
        ...(pqAware === undefined ? {} : { pq_aware: pqAware })
      });
    const claimedKeys = (
      response: Awaited<ReturnType<typeof claim>>,
      profileId = P
    ) =>
      response.results
        .find((result) => result.profile_id === profileId)!
        .key_packages.map((keyPackage) => keyPackage.device.device_key)
        .sort((a, b) => a.localeCompare(b));
    const sorted = (keys: string[]) =>
      [...keys].sort((a, b) => a.localeCompare(b));

    it('returns every device of a profile that has not enrolled (before any cutoff)', async () => {
      expect(claimedKeys(await claim())).toEqual(
        sorted([DEVICE_1, DEVICE_2, DEVICE_3])
      );
    });

    it('filters unapproved devices after enrolment even for pq_aware clients', async () => {
      await enrolWithVectorChain([0, 1]);
      expect(claimedKeys(await claim())).toEqual(sorted([DEVICE_1, DEVICE_2]));
      expect(claimedKeys(await claim(false))).toEqual(
        sorted([DEVICE_1, DEVICE_2])
      );
      const aware = await claim(true);
      expect(claimedKeys(aware)).toEqual(sorted([DEVICE_1, DEVICE_2]));
      const byKey = new Map(
        aware.results[0].key_packages.map(
          (keyPackage) =>
            [keyPackage.device.device_key, keyPackage.device.pq] as const
        )
      );
      expect(byKey.get(DEVICE_1)).toMatchObject({ approved: true });
      expect(byKey.has(DEVICE_3)).toBe(false);
    });

    it('checks expiry after reading the approval and before consuming a package', async () => {
      await enrolWithVectorChain([0]);
      const load = db.getCurrentPqEnrolments.bind(db);
      jest
        .spyOn(db, 'getCurrentPqEnrolments')
        .mockImplementationOnce(async (ids) => {
          now = V.grants[0].fields.expires_at * 1000;
          return load(ids);
        });
      const pop = jest.spyOn(db, 'claimOneTimeKeyPackages');
      expect(claimedKeys(await claim(true))).toEqual([]);
      expect(pop).toHaveBeenCalledWith(
        [],
        78,
        Math.floor(now / 1000),
        expect.anything()
      );
    });

    it('fails closed on a grant belonging to a superseded enrolment', async () => {
      await enrolWithVectorChain([0]);
      jest
        .spyOn(db, 'getCurrentPqEnrolments')
        .mockResolvedValueOnce([
          { ...db.enrolments[0], id: `0x${'ac'.repeat(32)}` }
        ]);
      const pop = jest.spyOn(db, 'claimOneTimeKeyPackages');
      await expect(claim(true)).rejects.toThrow('grant and enrolment disagree');
      expect(pop).not.toHaveBeenCalled();
    });

    it('reports NO_DEVICES when every device is left out', async () => {
      await enrolWithVectorChain([]);
      const response = await claim();
      expect(response.results).toEqual([
        { profile_id: P, status: 'NO_DEVICES', key_packages: [] }
      ]);
    });

    it('leaves every device of a reset profile out for a claimer that is not pq_aware', async () => {
      await enrolWithVectorChain([0, 1, 2]);
      db.enrolments[0] = {
        ...db.enrolments[0],
        reset_of: `0x${'cd'.repeat(32)}`
      };
      expect(claimedKeys(await claim())).toEqual([]);
      expect(claimedKeys(await claim(true))).toEqual(
        sorted([DEVICE_1, DEVICE_2, DEVICE_3])
      );
    });

    it('after the cutoff gives every claimer only devices with an approval in force', async () => {
      db.devices.set(
        WALLET_ONLY_DEVICE,
        deviceRow(WALLET_ONLY_DEVICE, WALLET_ONLY, {
          created_at: START - 30 * DAY_MS
        })
      );
      await enrolWithVectorChain([0, 2]);
      // The vectors date from 2026-11-30, before any cutoff the server
      // accepts (from 2026-12-07 on); the grants are valid until May 2027.
      now = Date.UTC(2026, 11, 20);
      process.env.E2EE_PQ_CUTOFF = '2026-12-10T00:00:00Z';
      for (const pqAware of [undefined, true]) {
        const response = await claim(pqAware, [P, WALLET_ONLY]);
        expect(claimedKeys(response)).toEqual(sorted([DEVICE_1, DEVICE_3]));
        expect(claimedKeys(response, WALLET_ONLY)).toEqual([]);
      }
      // Before the cutoff the wallet-only profile's devices are claimable.
      process.env.E2EE_PQ_CUTOFF = '2026-12-25T00:00:00Z';
      expect(
        claimedKeys(await claim(undefined, [WALLET_ONLY]), WALLET_ONLY)
      ).toEqual([WALLET_ONLY_DEVICE]);
    });
  });

  describe('enrolled-share census', () => {
    it('emits at most once per UTC day across processes', async () => {
      resetE2eePqCensusClock();
      db.census = { active_profiles: 8, enrolled_profiles: 2 };
      const write = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      try {
        await maybeRecordE2eePqCensus(deps);
        resetE2eePqCensusClock();
        await maybeRecordE2eePqCensus(deps);
        const lines = write.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.includes('e2ee_pq_census'))
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({
          PqActiveProfiles: 8,
          PqEnrolledProfiles: 2,
          PqEnrolledShare: 25
        });
        now += DAY_MS;
        resetE2eePqCensusClock();
        await maybeRecordE2eePqCensus(deps);
        expect(
          write.mock.calls.filter(([line]) =>
            String(line).includes('e2ee_pq_census')
          )
        ).toHaveLength(2);
      } finally {
        write.mockRestore();
      }
    });
  });
});
