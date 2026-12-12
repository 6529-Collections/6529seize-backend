import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { HDNodeWallet, keccak256, Wallet } from 'ethers';
import { E2eeServiceDeps } from '@/api/e2ee/e2ee-context';
import { directMessageAdmissionService } from '@/api/direct-messages/direct-message-admission.instance';
import { E2eeEventPublisher } from '@/api/e2ee/e2ee-events';
import { createE2eeServices } from '@/api/e2ee/e2ee.handlers';
import {
  E2EE_DEVICES_TABLE,
  E2EE_PQ_GRANTS_TABLE,
  IDENTITIES_TABLE,
  PROFILES_TABLE
} from '@/constants/db-tables';
import { E2EE_RETENTION } from '@/e2ee/e2ee.constants';
import { E2eeDb } from '@/e2ee/e2ee.db';
import { createE2eeBlobStores } from '@/e2ee/e2ee-blob-stores';
import {
  E2eeEntryKind,
  e2eeEntryDigest,
  e2eeRevokeDigest,
  e2eeRosterDigest
} from '@/e2ee/e2ee-digests';
import { E2eeApiException } from '@/e2ee/e2ee-errors';
import { buildE2eeGrantTypedData, E2eeDeviceGrant } from '@/e2ee/e2ee-grant';
import {
  buildE2eePqEnrolmentTypedData,
  E2EE_PQ_ENROLMENT_TYPES,
  E2eePqEnrolmentFields
} from '@/e2ee/e2ee-pq';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  e2eeKeyFromSeed,
  E2eeTestKey,
  randomE2eeGroupHandle,
  randomE2eeKey
} from '@/tests/fixtures/e2ee.fixture';
import {
  E2EE_PQ_VECTOR_NOW_MS,
  E2EE_PQ_VECTORS as V
} from '@/tests/fixtures/e2ee-pq.fixture';
import { anIdentity } from '@/tests/fixtures/identity.fixture';
import { aProfile as aProfileRow } from '@/tests/fixtures/profile.fixture';

const START = E2EE_PQ_VECTOR_NOW_MS + 60_000;
const DAY = 24 * 60 * 60 * 1000;
const SUITE = 0x004e;
const P = V.keys.profile;
const [DEVICE_1, DEVICE_2, DEVICE_3] = V.keys.devices.map(
  (device) => device.device_key
);

interface Profile {
  readonly id: string;
  readonly wallet: HDNodeWallet | Wallet;
}

async function insertRow(table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  await sqlExecutor.execute(
    `insert into ${table} (${columns.join(', ')}) values (${columns
      .map((column) => `:${column}`)
      .join(', ')})`,
    row
  );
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

const sortedKeys = (keys: string[]) =>
  [...keys].sort((a, b) => a.localeCompare(b));

describeWithSeed('E2EE post-quantum device approval (D258(b))', [], () => {
  let now: number;
  let events: { method: keyof E2eeEventPublisher; args: unknown[] }[];
  let walletProfiles: Map<string, string>;
  let db: E2eeDb;
  let services: ReturnType<typeof createE2eeServices>;
  const originalEnv = { ...process.env };
  const vectorProfile: Profile = {
    id: P,
    wallet: new Wallet(V.keys.wallet_private_key)
  };

  beforeEach(() => {
    now = START;
    events = [];
    walletProfiles = new Map();
    db = new E2eeDb(() => sqlExecutor);
    const record =
      (method: keyof E2eeEventPublisher) =>
      async (...args: unknown[]) => {
        events.push({ method, args });
      };
    const deps: E2eeServiceDeps = {
      db,
      events: {
        groupEvent: record('groupEvent'),
        welcomes: record('welcomes'),
        deviceAdded: record('deviceAdded'),
        deviceRevoked: record('deviceRevoked'),
        rosterChanged: record('rosterChanged'),
        pqChanged: record('pqChanged'),
        notifyMessage: record('notifyMessage'),
        wake: record('wake')
      },
      contractWalletVerifier: {
        hasCode: async () => false,
        isValidSignature: async () => false
      },
      resolveWalletProfileId: async (wallet) =>
        walletProfiles.get(wallet) ?? null,
      now: () => now,
      random: () => 1,
      randomHex: (bytes) => `0x${randomBytes(bytes).toString('hex')}`,
      attachmentsEnabled: () => true,
      admission: directMessageAdmissionService,
      loginGrants: {
        findGrant: async () => null,
        revokeGrant: async () => undefined
      },
      blobStores: createE2eeBlobStores({ rows: db, env: () => ({}) })
    };
    services = createE2eeServices(deps);
    delete process.env.E2EE_PQ_CUTOFF;
    delete process.env.E2EE_PQ_WALLET_RESET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const nowSeconds = () => Math.floor(now / 1000);

  async function persistProfile(profile: Profile) {
    const wallet = profile.wallet.address.toLowerCase();
    const handle = `h${profile.id.replace(/-/g, '')}`.slice(0, 30);
    walletProfiles.set(wallet, profile.id);
    await insertRow(PROFILES_TABLE, {
      ...aProfileRow({
        external_id: profile.id,
        handle,
        primary_wallet: wallet
      })
    });
    await insertRow(IDENTITIES_TABLE, {
      ...anIdentity(
        {},
        {
          consolidation_key: wallet,
          profile_id: profile.id,
          primary_address: wallet,
          handle
        }
      )
    });
  }

  /** A wallet-granted device for 0x004E (grant v2). */
  async function registerDevice(profile: Profile, deviceKey: string) {
    const issuedAt = nowSeconds();
    const grant: E2eeDeviceGrant = {
      version: 2,
      ciphersuites: [SUITE],
      ciphersuite: SUITE,
      wallet: profile.wallet.address.toLowerCase(),
      device_key: deviceKey,
      issued_at: issuedAt,
      expires_at: Math.floor(issuedAt / 60) * 60 + 180 * 86400,
      origin: 'staging.6529.io'
    };
    const typed = buildE2eeGrantTypedData(grant);
    await services.devices.registerDevice(profile.id, {
      grant,
      wallet_signature: await profile.wallet.signTypedData(
        typed.domain,
        typed.types,
        typed.message
      ),
      platform: 'web' as never
    });
  }

  async function uploadLastResort(profile: Profile, deviceKey: string) {
    const data = Buffer.concat([
      Buffer.from([0x00, 0x01, SUITE >> 8, SUITE & 0xff]),
      Buffer.from(`last-resort-${deviceKey}`)
    ]).toString('base64');
    await services.devices.uploadKeyPackages(profile.id, deviceKey, {
      key_packages: [
        { data, last_resort: true, expires_at: nowSeconds() + 90 * 86400 }
      ]
    });
  }

  async function newProfileWithDevice(): Promise<{
    profile: Profile;
    device: E2eeTestKey;
  }> {
    const profile = {
      id: `profile-${randomBytes(6).toString('hex')}`,
      wallet: Wallet.createRandom()
    };
    const device = randomE2eeKey();
    await persistProfile(profile);
    await registerDevice(profile, device.publicKey);
    await uploadLastResort(profile, device.publicKey);
    return { profile, device };
  }

  /** The vector profile with its three devices, keys announced by 1 and 2. */
  async function setUpVectorProfile() {
    await persistProfile(vectorProfile);
    for (const key of [DEVICE_1, DEVICE_2, DEVICE_3]) {
      await registerDevice(vectorProfile, key);
      await uploadLastResort(vectorProfile, key);
    }
    for (const announcement of V.announcements) {
      await services.pq.announceApprovalKey(P, announcement.device_key, {
        approval_public_key: announcement.approval_public_key,
        signature: announcement.signature
      });
    }
  }

  const enrol = () =>
    services.pq.createEnrolment(P, {
      enrolment: { ...V.enrolment.fields },
      device_keys: [...V.enrolment.device_keys],
      wallet_signature: V.enrolment.wallet_signature
    });

  const postGrant = (index: number) => {
    const grant = V.grants[index];
    return services.pq.createGrant(P, {
      grant: { ...grant.fields, ciphersuites: [...grant.fields.ciphersuites] },
      signer_public_key: grant.signer_public_key,
      signature: grant.signature
    });
  };

  async function claimed(
    claimer: { profile: Profile; device: E2eeTestKey },
    pqAware?: boolean,
    targets: string[] = [P]
  ) {
    const response = await services.devices.claimKeyPackages(
      claimer.profile.id,
      {
        targets: targets.map((profileId) => ({ profile_id: profileId })),
        claimer_device_key: claimer.device.publicKey,
        ciphersuite: SUITE,
        ...(pqAware === undefined ? {} : { pq_aware: pqAware })
      }
    );
    return new Map(
      response.results.map(
        (result) =>
          [
            result.profile_id,
            sortedKeys(
              result.key_packages.map(
                (keyPackage) => keyPackage.device.device_key
              )
            )
          ] as const
      )
    );
  }

  it('announces, enrols, grants, serves the chain and filters claims', async () => {
    await setUpVectorProfile();
    const claimer = await newProfileWithDevice();
    // Not enrolled yet: every device for every claimer.
    expect((await claimed(claimer)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_2, DEVICE_3])
    );

    const enrolment = await enrol();
    expect(enrolment).toMatchObject({
      id: V.enrolment.id,
      profile_id: P,
      verified_via: 'eoa',
      device_keys: sortedKeys([...V.enrolment.device_keys]),
      reset_of: null
    });
    // The same enrolment again is the stored one.
    expect(await enrol()).toEqual(enrolment);

    const first = await postGrant(0);
    const third = await postGrant(2);
    expect(third.seq).toBeGreaterThan(first.seq);
    expect(await postGrant(0)).toEqual(first);

    const profile = await services.pq.getProfilePq(P);
    expect(profile.enrolment).toEqual(enrolment);
    expect(profile.grants.map((grant) => grant.id)).toEqual([
      V.grants[0].id,
      V.grants[2].id
    ]);
    expect(profile.grants[0].signature).toBe(V.grants[0].signature);
    expect(
      profile.devices.map((device) => [
        device.device_key,
        device.approval_public_key,
        device.approval_key_signature
      ])
    ).toEqual(
      expect.arrayContaining([
        [DEVICE_1, V.keys.approval_1_public_key, V.announcements[0].signature],
        [DEVICE_2, V.keys.approval_2_public_key, V.announcements[1].signature],
        [DEVICE_3, null, null]
      ])
    );
    expect((await services.devices.getMe(P)).pq_enrolment_id).toBe(
      V.enrolment.id
    );

    const lookup = await services.devices.lookupDevices({
      device_keys: [DEVICE_1, DEVICE_2, DEVICE_3]
    });
    const verdicts = new Map(
      lookup.devices.map(
        (device) => [device.device_key, device.pq?.approved ?? null] as const
      )
    );
    expect(verdicts).toEqual(
      new Map([
        [DEVICE_1, true],
        [DEVICE_2, null],
        [DEVICE_3, true]
      ])
    );

    // Device 2 has no grant: left out unless the claimer is pq_aware.
    expect((await claimed(claimer)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_3])
    );
    expect((await claimed(claimer, true)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_2, DEVICE_3])
    );
    await postGrant(1);
    expect((await claimed(claimer)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_2, DEVICE_3])
    );

    expect(events.filter((event) => event.method === 'pqChanged').length).toBe(
      2 + 1 + 3
    );
  });

  it('refuses a second wallet enrolment while wallet resets are off', async () => {
    await setUpVectorProfile();
    await enrol();
    const fields: E2eePqEnrolmentFields = {
      ...V.enrolment.fields,
      nonce: `0x${'5a'.repeat(32)}`,
      issued_at: nowSeconds()
    };
    const typed = buildE2eePqEnrolmentTypedData(fields);
    await expectE2eeError(
      services.pq.createEnrolment(P, {
        enrolment: fields,
        device_keys: [...V.enrolment.device_keys],
        wallet_signature: await vectorProfile.wallet.signTypedData(
          typed.domain,
          E2EE_PQ_ENROLMENT_TYPES,
          typed.message
        )
      }),
      'E2EE_PQ_CONFLICT',
      'enrolled'
    );
    expect((await services.pq.getProfilePq(P)).previous_enrolments).toEqual([]);
  });

  it('after the cutoff refuses roster_add of a device without an approval', async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    const creator = await newProfileWithDevice();
    const walletOnly = await newProfileWithDevice();
    // The vectors date from 2026-11-30; cutoffs start at 2026-12-07.
    now = Date.UTC(2026, 11, 20);
    process.env.E2EE_PQ_CUTOFF = '2026-12-10T00:00:00Z';
    const group = randomE2eeGroupHandle();
    const commitKey = randomE2eeKey();
    await services.groups.createGroup(creator.profile.id, {
      group,
      commit_key: commitKey.publicKey,
      creator_device_key: creator.device.publicKey
    });
    const commitAdding = (deviceKey: string) => {
      const data = randomBytes(2048);
      const entryHash = keccak256(data);
      const epochCommitment = keccak256(randomBytes(32));
      const nextCommitKey = randomE2eeKey().publicKey;
      return services.groups.submitEntry(creator.profile.id, group, {
        kind: 'commit' as never,
        epoch: 0,
        data: data.toString('base64'),
        entry_hash: entryHash,
        epoch_commitment: epochCommitment,
        next_commit_key: nextCommitKey,
        signature: commitKey.sign(
          e2eeEntryDigest({
            group,
            epoch: 0,
            kind: E2eeEntryKind.COMMIT,
            entryHash,
            epochCommitment,
            nextCommitKey,
            paddedLen: data.length
          })
        ),
        sender_device_key: creator.device.publicKey,
        roster_add: [deviceKey]
      });
    };
    const refused = await expectE2eeError(
      commitAdding(walletOnly.device.publicKey),
      'E2EE_BAD_REQUEST'
    );
    expect(refused.message).toContain('post-quantum approval');
    await expectE2eeError(commitAdding(DEVICE_2), 'E2EE_BAD_REQUEST');
    // Claims leave the same devices out, for every claimer.
    const claims = await claimed(creator, true, [P, walletOnly.profile.id]);
    expect(claims.get(P)).toEqual([DEVICE_1]);
    expect(claims.get(walletOnly.profile.id)).toEqual([]);
    const item = await commitAdding(DEVICE_1);
    expect(item.roster_add).toEqual([DEVICE_1]);
  });

  it("after the cutoff refuses repairs that add other people's unapproved devices (v1.2 10.7)", async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    const creator = await newProfileWithDevice();
    const walletOnly = await newProfileWithDevice();
    now = Date.UTC(2026, 11, 20);
    process.env.E2EE_PQ_CUTOFF = '2026-12-10T00:00:00Z';
    const group = randomE2eeGroupHandle();
    const commitKey = randomE2eeKey();
    await services.groups.createGroup(creator.profile.id, {
      group,
      commit_key: commitKey.publicKey,
      creator_device_key: creator.device.publicKey
    });
    const repair = (deviceKeys: string[]) =>
      services.groups.repairRoster(creator.profile.id, group, {
        epoch: 0,
        device_keys: deviceKeys,
        requester_device_key: creator.device.publicKey,
        signature: commitKey.sign(
          e2eeRosterDigest({ group, epoch: 0, deviceKeys })
        )
      });
    const refused = await expectE2eeError(
      repair([creator.device.publicKey, walletOnly.device.publicKey]),
      'E2EE_BAD_REQUEST'
    );
    expect(refused.message).toContain('post-quantum approval');
    await expectE2eeError(
      repair([creator.device.publicKey, DEVICE_2]),
      'E2EE_BAD_REQUEST'
    );
    // The requester's own devices, approved or not, and approved devices of
    // other people.
    const ownSecond = randomE2eeKey();
    await registerDevice(creator.profile, ownSecond.publicKey);
    const wanted = [creator.device.publicKey, ownSecond.publicKey, DEVICE_1];
    const repaired = await repair(wanted);
    expect(sortedKeys(repaired.roster.map((row) => row.device_key))).toEqual(
      sortedKeys(wanted)
    );
  });

  it('revokes after the latest grant, and an approved device only from an approved one (v1.2 10.3, 10.4)', async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    await postGrant(2);
    // Grant 3 (the root key's, for device 3) was stored by an API instance
    // whose clock runs a minute ahead.
    await sqlExecutor.execute(
      `update ${E2EE_PQ_GRANTS_TABLE} set created_at = :createdAt where id = :id`,
      { createdAt: START + 60_000, id: V.grants[2].id }
    );
    now = START + 1000;
    const revocation = (target: string, revokerIndex: number) => {
      const revoker = e2eeKeyFromSeed(
        V.keys.devices[revokerIndex].ed25519_seed
      );
      const revokedAt = nowSeconds();
      return {
        revoker_device_key: revoker.publicKey,
        revoked_at: revokedAt,
        signature: revoker.sign(
          e2eeRevokeDigest({
            targetDeviceKey: target,
            revokerDeviceKey: revoker.publicKey,
            revokedAtSeconds: revokedAt
          })
        )
      };
    };
    // Device 2 has no grant: it cannot revoke approved device 1.
    await expectE2eeError(
      services.devices.revokeDevice(P, DEVICE_1, revocation(DEVICE_1, 1)),
      'E2EE_NOT_YOUR_DEVICE',
      'revoker_not_approved'
    );
    expect((await db.getDevice(DEVICE_1))!.revoked_at).toBeNull();
    // Device 3 is approved (by the root key).
    const request = revocation(DEVICE_1, 2);
    const revoked = await services.devices.revokeDevice(P, DEVICE_1, request);
    expect(revoked.revoked_at).toBe(START + 60_001);
    expect(revoked.revocation).toEqual({
      revoker_device_key: DEVICE_3,
      revoked_at: request.revoked_at,
      signature: request.signature
    });
    // A later revocation still lands after the fast-clock grant.
    now += 1000;
    expect(
      (
        await services.devices.revokeDevice(
          P,
          DEVICE_2,
          revocation(DEVICE_2, 2)
        )
      ).revoked_at
    ).toBe(START + 60_001);
  });

  it('keeps a revoked device whose approval key a grant bound when pruning', async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    await postGrant(2);
    const longAgo = now - E2EE_RETENTION.revokedDevicesMs - DAY;
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set revoked_at = :longAgo
       where device_key in (:keys)`,
      { longAgo, keys: [DEVICE_1, DEVICE_3] }
    );
    await db.pruneExpired(now, async () => []);
    expect(await db.getDevice(DEVICE_1)).not.toBeNull();
    expect(await db.getDevice(DEVICE_3)).toBeNull();
  });

  it('counts enrolled profiles among those seen in the last 30 days', async () => {
    await setUpVectorProfile();
    await newProfileWithDevice();
    expect(await db.getPqEnrolmentCensus(now - 30 * DAY)).toEqual({
      active_profiles: 2,
      enrolled_profiles: 0
    });
    await enrol();
    expect(await db.getPqEnrolmentCensus(now - 30 * DAY)).toEqual({
      active_profiles: 2,
      enrolled_profiles: 1
    });
    expect(await db.getPqEnrolmentCensus(now + DAY)).toEqual({
      active_profiles: 0,
      enrolled_profiles: 0
    });
  });

  it('uses the vector devices as the device set lists them', () => {
    // Guards the fixture: the device set is sorted and matches the seeds.
    expect([...V.enrolment.device_keys]).toEqual(
      sortedKeys([...V.enrolment.device_keys])
    );
    expect(e2eeKeyFromSeed(V.keys.devices[0].ed25519_seed).publicKey).toBe(
      DEVICE_1
    );
  });
});
