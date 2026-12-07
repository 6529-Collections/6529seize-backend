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
import { ApiE2eePqGrantRequest } from '@/api/generated/models/ApiE2eePqGrantRequest';
import { E2EE_PQ_MAX_GRANTS_PER_ENROLMENT } from '@/e2ee/e2ee.constants';
import { ApiE2eePqGrantFields } from '@/api/generated/models/ApiE2eePqGrantFields';
import { DirectMessageAdmission } from '@/direct-messages/direct-message-admission';
import {
  E2eeClaimedKeyPackageRow,
  E2eeDb,
  E2eeDeviceRow,
  E2eePqEnrolmentRow,
  E2eePqGrantRow
} from '@/e2ee/e2ee.db';
import { E2eeApiException } from '@/e2ee/e2ee-errors';
import {
  buildE2eePqEnrolmentTypedData,
  E2EE_PQ_ENROLMENT_TYPES,
  e2eePqAnnouncementDigest,
  e2eePqDeviceSetDigest,
  E2eePqEnrolmentFields,
  e2eePqKeyHash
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
  private seq = 0;

  async executeNativeQueriesInTransaction<T>(
    fn: (connection: unknown) => Promise<T>
  ): Promise<T> {
    return fn({});
  }
  async lockProfile(): Promise<void> {}
  async touchDevice(): Promise<void> {}
  async getProfilesSharingRosters(): Promise<string[]> {
    return [CLAIMER];
  }
  async getDevice(key: string) {
    const row = this.devices.get(key);
    return row ? { ...row } : null;
  }
  async lockDevice(key: string) {
    return this.getDevice(key);
  }
  async getDevices(keys: readonly string[]) {
    return keys
      .map((key) => this.devices.get(key))
      .filter((row): row is E2eeDeviceRow => !!row)
      .map((row) => ({ ...row }));
  }
  async getDevicesOfProfile(profileId: string) {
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
      throw new Error('duplicate nonce');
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
        }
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
            wallet_signature: V.enrolment.wallet_signature.replace(/1b$/, '1c')
          }),
        'signer_mismatch'
      ]
    ])('refuses %s', async (_name, run, reason) => {
      await announce(0);
      await expectE2eeError(run(), 'E2EE_BAD_PQ_ENROLMENT', reason);
    });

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

    it('refuses a second wallet enrolment while E2EE_PQ_WALLET_RESET is off (409)', async () => {
      await announce(0);
      await pq.createEnrolment(P, vectorEnrolmentRequest());
      for (const setting of [undefined, 'off', 'nonsense']) {
        if (setting === undefined) delete process.env.E2EE_PQ_WALLET_RESET;
        else process.env.E2EE_PQ_WALLET_RESET = setting;
        await expectE2eeError(
          pq.createEnrolment(P, await signedEnrolmentRequest({})),
          'E2EE_PQ_CONFLICT',
          'enrolled'
        );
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

    it(`stores at most ${E2EE_PQ_MAX_GRANTS_PER_ENROLMENT} grants per enrolment`, async () => {
      await enrolWithVectorChain([2]);
      const [root] = db.grants;
      for (
        let i = db.grants.length;
        i < E2EE_PQ_MAX_GRANTS_PER_ENROLMENT;
        i++
      ) {
        db.grants.push({
          ...root,
          id: `0x${i.toString(16).padStart(64, '0')}`
        });
      }
      await expectE2eeError(
        lenient.createGrant(
          P,
          fakeGrantRequest(
            { device_key: DEVICE_2, approval_key_hash: V.constants.zero32 },
            V.keys.root_public_key
          )
        ),
        'E2EE_BAD_PQ_GRANT',
        'too_many_grants'
      );
    });
  });

  describe('reads', () => {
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

    it('leaves unapproved devices of an enrolled profile out unless the claimer is pq_aware', async () => {
      await enrolWithVectorChain([0, 1]);
      expect(claimedKeys(await claim())).toEqual(sorted([DEVICE_1, DEVICE_2]));
      expect(claimedKeys(await claim(false))).toEqual(
        sorted([DEVICE_1, DEVICE_2])
      );
      const aware = await claim(true);
      expect(claimedKeys(aware)).toEqual(
        sorted([DEVICE_1, DEVICE_2, DEVICE_3])
      );
      const byKey = new Map(
        aware.results[0].key_packages.map(
          (keyPackage) =>
            [keyPackage.device.device_key, keyPackage.device.pq] as const
        )
      );
      expect(byKey.get(DEVICE_1)).toMatchObject({ approved: true });
      expect(byKey.get(DEVICE_3)).toBeNull();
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
