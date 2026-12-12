import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { HDNodeWallet, keccak256, TypedDataEncoder, Wallet } from 'ethers';
import { E2eeServiceDeps } from '@/api/e2ee/e2ee-context';
import { directMessageAdmissionService } from '@/api/direct-messages/direct-message-admission.instance';
import { E2eeEventPublisher } from '@/api/e2ee/e2ee-events';
import { createE2eeServices } from '@/api/e2ee/e2ee.handlers';
import {
  ADDRESS_CONSOLIDATION_KEY,
  E2EE_DEVICES_TABLE,
  E2EE_PQ_ENROLMENTS_TABLE,
  E2EE_PQ_GRANTS_TABLE,
  E2EE_PQ_IDENTITY_REVISIONS_TABLE,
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
  computeE2eePqEnrolmentId,
  E2EE_PQ_ENROLMENT_TYPES,
  E2eePqEnrolmentFields
} from '@/e2ee/e2ee-pq';
import { ApiE2eePqFirstNotice } from '@/api/generated/models/ApiE2eePqFirstNotice';
import { buildE2eePqFirstIntent } from '@/e2ee/e2ee-pq-first';
import {
  PQ_REQUEST_GUARDS,
  pqGuardUpperBoundMs
} from '@/e2ee/e2ee-pq-request-guards';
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

async function insertRow(
  table: string,
  row: Record<string, unknown>,
  connection?: Parameters<E2eeDb['getPqRequestSnapshot']>[1]
) {
  const columns = Object.keys(row);
  await sqlExecutor.execute(
    `insert into ${table} (${columns.join(', ')}) values (${columns
      .map((column) => `:${column}`)
      .join(', ')})`,
    row,
    connection ? { wrappedConnection: connection } : undefined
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

it('requires supported guard timestamps and bounds even fractional metadata conservatively', () => {
  expect(pqGuardUpperBoundMs('1700000000.01')).toBe(1700000001000);
  expect(pqGuardUpperBoundMs('1700000000')).toBe(1700000001000);
  for (const stamp of [
    '',
    '0',
    'NaN',
    '-1',
    '2026-01-01',
    '1700000000.1234567'
  ]) {
    expect(pqGuardUpperBoundMs(stamp)).toBeNull();
  }
});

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

  // Only the dedicated disposable Jest worker is allowed to install test DDL.
  const installed: string[] = [];
  beforeEach(async () => {
    const [worker] = await sqlExecutor.execute<{ db_name: string }>(
      'select database() as db_name'
    );
    if (!/_jest_worker_[0-9]+$/.test(worker.db_name))
      throw new Error('Expected a Jest worker database');
    for (const guard of PQ_REQUEST_GUARDS) {
      await sqlExecutor.execute(guard.sql);
      installed.push(guard.name);
    }
  });
  afterEach(async () => {
    for (const name of installed.splice(0)) {
      await sqlExecutor.execute(`drop trigger if exists ${name}`);
    }
  });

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
    process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'true';
    delete process.env.E2EE_PQ_CUTOFF;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const nowSeconds = () => Math.floor(now / 1000);

  async function persistProfile(profile: Profile) {
    const wallet = profile.wallet.address.toLowerCase();
    const handle = `h${profile.id.replace(/-/g, '')}`.slice(0, 30);
    walletProfiles.set(wallet, profile.id);
    await insertRow(ADDRESS_CONSOLIDATION_KEY, {
      address: wallet,
      consolidation_key: wallet
    });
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
  async function setUpVectorProfile(activate = true) {
    await persistProfile(vectorProfile);
    for (const key of [DEVICE_1, DEVICE_2, DEVICE_3]) {
      await registerDevice(vectorProfile, key);
      await uploadLastResort(vectorProfile, key);
    }
    const backup = await services.backups.createBackup(P, {
      device_key: DEVICE_1,
      backup_id: `0x${randomBytes(16).toString('hex')}`,
      envelope: randomBytes(64).toString('base64')
    });
    if (activate)
      await services.backups.activate(P, backup.backup_id, DEVICE_1);
    for (const announcement of V.announcements) {
      await services.pq.announceApprovalKey(P, announcement.device_key, {
        approval_public_key: announcement.approval_public_key,
        signature: announcement.signature
      });
    }
    return backup.backup_id;
  }

  const legacyEnrol = (expectedBackupId?: string) =>
    services.pq.createEnrolment(P, {
      expected_backup_id: expectedBackupId,
      enrolment: { ...V.enrolment.fields },
      device_keys: [...V.enrolment.device_keys],
      wallet_signature: V.enrolment.wallet_signature
    });

  // Already-protected users predate the new request protocol. Seed those
  // historical bindings directly for grant, roster and recovery regression tests.
  async function enrol(replace = false) {
    const fields = {
      ...V.enrolment.fields,
      ...(replace
        ? { nonce: `0x${'5a'.repeat(32)}`, issued_at: nowSeconds() }
        : {})
    };
    const data = buildE2eePqEnrolmentTypedData(fields);
    const signature = replace
      ? await vectorProfile.wallet.signTypedData(
          data.domain,
          E2EE_PQ_ENROLMENT_TYPES,
          data.message
        )
      : V.enrolment.wallet_signature;
    await db.executeNativeQueriesInTransaction(async (c) => {
      await db.lockProfile(P, c);
      const current = await db.getCurrentPqEnrolment(P, c);
      if (current && !replace) return;
      if (current) {
        // Reproduce an imported historical chain without a production reset path.
        await sqlExecutor.execute(
          `update ${E2EE_PQ_ENROLMENTS_TABLE} set superseded_at=:now where id=:id`,
          { now, id: current.id },
          { wrappedConnection: c }
        );
      }
      await db.insertPqEnrolment(
        {
          id: computeE2eePqEnrolmentId(fields),
          profile_id: P,
          wallet: fields.wallet,
          key_type: fields.key_type,
          root_key_hash: fields.root_key_hash,
          control_key_hash: fields.control_key_hash,
          previous_root_key_hash: fields.previous_root_key_hash,
          device_set: fields.device_set,
          nonce: fields.nonce,
          device_keys: sortedKeys([...V.enrolment.device_keys]).join(','),
          issued_at_seconds: fields.issued_at,
          wallet_signature: signature,
          verified_via: 'eoa',
          created_at: now,
          superseded_at: null,
          reset_of: current?.id ?? null
        },
        c
      );
    });
    const binding = (await services.pq.getProfilePq(P)).enrolment;
    if (!binding) throw new Error('Expected a historical binding');
    return binding;
  }

  async function linkWallet() {
    const wallet = Wallet.createRandom();
    const address = wallet.address.toLowerCase();
    walletProfiles.set(address, P);
    await insertRow(ADDRESS_CONSOLIDATION_KEY, {
      address,
      consolidation_key: V.enrolment.fields.wallet
    });
    return wallet;
  }

  // Keep vector time for historical grants. Simulate the database's
  // independently advancing UTC clock on a private Jest worker connection.
  // Each call still exercises the actual timestamp SQL and restores the session.
  async function membershipClock() {
    const [sample] = await sqlExecutor.execute<{
      seconds_now: number;
      db_name: string;
    }>('select unix_timestamp() as seconds_now, database() as db_name');
    if (!/_jest_worker_[0-9]+$/.test(sample.db_name))
      throw new Error('Expected a Jest worker database');
    const baseMs = (Number(sample.seconds_now) + 30) * 1000;
    let elapsed = 0;
    let tick = now;
    type Connection = Parameters<E2eeDb['getPqRequestSnapshot']>[1];
    const timed = async <T>(connection: Connection, read: () => Promise<T>) => {
      const options = { wrappedConnection: connection };
      await sqlExecutor.execute(
        'set session timestamp = :seconds',
        { seconds: (baseMs + elapsed + now - tick) / 1000 },
        options
      );
      try {
        return await read();
      } finally {
        await sqlExecutor.execute('set session timestamp = 0', {}, options);
      }
    };
    const snapshot = db.getPqRequestSnapshot.bind(db);
    jest
      .spyOn(db, 'getPqRequestSnapshot')
      .mockImplementation((profileId, c) =>
        timed(c, () => snapshot(profileId, c))
      );
    const clock = db.getPqRequestNow.bind(db);
    jest.spyOn(db, 'getPqRequestNow').mockImplementation((c) => {
      const read = (conn: Connection) => timed(conn, () => clock(conn));
      return c ? read(c) : db.executeNativeQueriesInTransaction(read);
    });
    // These devices are new at the 48h boundary. Tests explicitly age a
    // separate device when it should qualify as an independent witness.
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set created_at=:created where profile_id=:profile`,
      { created: baseMs + 2 * DAY - 1000, profile: P }
    );
    return (ms: number) => {
      elapsed = ms;
      tick = now;
    };
  }

  async function independentWallet() {
    const wallet = await linkWallet();
    const advance = await membershipClock();
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      false
    );
    advance(2 * DAY + 1000);
    return wallet;
  }

  async function proposal(id: string, other = false) {
    const fields = {
      ...V.enrolment.fields,
      issued_at: Math.floor((await db.getPqRequestNow()) / 1000),
      ...(other ? { nonce: `0x${'4b'.repeat(32)}` } : {})
    };
    const primary = fields.wallet;
    const typed = buildE2eePqEnrolmentTypedData(fields);
    const data = buildE2eePqFirstIntent(
      'request',
      P,
      {
        request_id: computeE2eePqEnrolmentId(fields),
        device_key: DEVICE_1,
        root_key_hash: fields.root_key_hash,
        primary_wallet: primary,
        expected_backup_id: id,
        challenge: fields.nonce
      },
      primary
    );
    return {
      version: 1,
      proposal: {
        enrolment: fields,
        device_keys: [...V.enrolment.device_keys],
        expected_backup_id: id,
        wallet_signature: await vectorProfile.wallet.signTypedData(
          typed.domain,
          E2EE_PQ_ENROLMENT_TYPES,
          typed.message
        )
      },
      device_key: DEVICE_1,
      signature: await vectorProfile.wallet.signTypedData(
        data.domain,
        data.types,
        data.message
      )
    };
  }

  async function request(id: string) {
    return services.pq.requestFirst(P, await proposal(id));
  }

  async function action(
    notice: ApiE2eePqFirstNotice,
    verb: 'acknowledge' | 'confirm' | 'cancel',
    wallet: HDNodeWallet | Wallet
  ) {
    const actor = wallet.address.toLowerCase();
    const challenge =
      verb === 'confirm'
        ? (notice.confirm_challenge ?? notice.challenge)
        : notice.challenge;
    const data = buildE2eePqFirstIntent(
      verb,
      P,
      { ...notice, challenge },
      actor
    );
    return {
      version: 1,
      request_id: notice.request_id,
      actor,
      challenge,
      action: verb,
      signature: await wallet.signTypedData(
        data.domain,
        data.types,
        data.message
      )
    };
  }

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
    expect(await legacyEnrol()).toEqual(enrolment);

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

    // Device 2 has no grant, including for an aware claimer.
    expect((await claimed(claimer)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_3])
    );
    expect((await claimed(claimer, true)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_3])
    );
    await postGrant(1);
    expect((await claimed(claimer)).get(P)).toEqual(
      sortedKeys([DEVICE_1, DEVICE_2, DEVICE_3])
    );

    expect(events.filter((event) => event.method === 'pqChanged').length).toBe(
      2 + 3
    );
  });

  async function alternateEnrolment() {
    const fields: E2eePqEnrolmentFields = {
      ...V.enrolment.fields,
      nonce: `0x${'5a'.repeat(32)}`,
      issued_at: nowSeconds()
    };
    const typed = buildE2eePqEnrolmentTypedData(fields);
    return services.pq.createEnrolment(P, {
      enrolment: fields,
      device_keys: [...V.enrolment.device_keys],
      wallet_signature: await vectorProfile.wallet.signTypedData(
        typed.domain,
        E2EE_PQ_ENROLMENT_TYPES,
        typed.message
      )
    });
  }

  it('requires the first enrolment protocol across runtime changes and older clients', async () => {
    delete process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED;
    const id = await setUpVectorProfile();
    const claimer = await newProfileWithDevice();
    expect(await services.devices.getMe(P)).toMatchObject({
      pq_enrolment_enabled: false,
      pq_enrolment_id: null
    });
    await expectE2eeError(
      legacyEnrol(),
      'E2EE_PQ_CONFLICT',
      'enrolment_disabled'
    );
    await expectE2eeError(
      legacyEnrol(id),
      'E2EE_PQ_CONFLICT',
      'enrolment_disabled'
    );
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'true';
    expect(await services.devices.getMe(P)).toMatchObject({
      pq_enrolment_enabled: false,
      pq_first_enrolment_enabled: true,
      pq_first_enrolment_version: 1
    });
    await expectE2eeError(
      legacyEnrol(id),
      'E2EE_PQ_CONFLICT',
      'first_enrolment_required'
    );
    const bound = await enrol();
    process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'false';
    expect(await services.devices.getMe(P)).toMatchObject({
      pq_enrolment_enabled: false,
      pq_enrolment_id: bound.id
    });
    expect(await legacyEnrol()).toEqual(bound);
    await expectE2eeError(
      alternateEnrolment(),
      'E2EE_PQ_CONFLICT',
      'enrolment_disabled'
    );
    await postGrant(0);
    expect((await claimed(claimer, true)).get(P)).toEqual([DEVICE_1]);
    await services.backups.deleteAll(P);
    expect((await postGrant(2)).device_key).toBe(DEVICE_3);
    expect(events.filter((event) => event.method === 'pqChanged')).toHaveLength(
      4
    );
  });

  it('requires an activated backup and preserves the binding after its deletion', async () => {
    const id = await setUpVectorProfile(false);
    await independentWallet();
    await expectE2eeError(request(id), 'E2EE_PQ_CONFLICT', 'backup_changed');
    await services.backups.activate(P, id, DEVICE_1);
    expect((await request(id)).request?.status).toBe('pending');
    const bound = await enrol();
    await services.backups.deleteAll(P);
    await expectE2eeError(alternateEnrolment(), 'E2EE_PQ_CONFLICT', 'enrolled');
    expect((await services.pq.getProfilePq(P)).enrolment).toEqual(bound);
    // Losing the active backup must not disable a saved recovery code.
    expect((await postGrant(2)).device_key).toBe(DEVICE_3);
  });

  it('refuses an in-flight enrolment when the backup rotated before the lock', async () => {
    const old = await setUpVectorProfile();
    await independentWallet();
    const next = await services.backups.createBackup(P, {
      device_key: DEVICE_1,
      backup_id: `0x${randomBytes(16).toString('hex')}`,
      envelope: randomBytes(64).toString('base64')
    });
    const lock = db.lockProfile.bind(db);
    jest.spyOn(db, 'lockProfile').mockImplementationOnce(async (...args) => {
      await services.backups.activate(P, next.backup_id, DEVICE_1);
      await lock(...args);
    });
    await expectE2eeError(request(old), 'E2EE_PQ_CONFLICT', 'backup_changed');
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    // A rejected precondition must not consume the nonce.
    expect((await request(next.backup_id)).request?.status).toBe('pending');
    const bound = await enrol();
    await services.backups.deleteAll(P);
    expect(await legacyEnrol(next.backup_id)).toEqual(bound);
    expect((await postGrant(2)).device_key).toBe(DEVICE_3);
  });

  it('refuses a guarded enrolment after deletion even with a pending generation', async () => {
    const pending = await setUpVectorProfile(false);
    await independentWallet();
    await expectE2eeError(
      request(pending),
      'E2EE_PQ_CONFLICT',
      'backup_changed'
    );
    await services.backups.deleteAll(P);
    await expectE2eeError(
      request(pending),
      'E2EE_PQ_CONFLICT',
      'backup_changed'
    );
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  it.each(['false', 'true'])(
    'blocks a wallet reset after eight days with enrollment enabled=%s',
    async (enabled) => {
      const id = await setUpVectorProfile();
      const original = await enrol();
      now += 8 * DAY;
      process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = enabled;
      const error = await expectE2eeError(
        alternateEnrolment(),
        'E2EE_PQ_CONFLICT',
        enabled === 'true' ? 'enrolled' : 'enrolment_disabled'
      );
      expect(error.getStatusCode()).toBe(409);
      expect(await legacyEnrol(id)).toEqual(original);
      const proof = await services.pq.getProfilePq(P);
      expect(proof.enrolment).toEqual(original);
      expect(proof.previous_enrolments).toEqual([]);
    }
  );

  it('never converts a delayed first enrolment into a wallet reset', async () => {
    const id = await setUpVectorProfile();
    const winner = await enrol(true);
    await expectE2eeError(legacyEnrol(id), 'E2EE_PQ_CONFLICT', 'enrolled');
    const proof = await services.pq.getProfilePq(P);
    expect(proof.enrolment).toEqual(winner);
    expect(proof.previous_enrolments).toEqual([]);
  });

  it('does not acknowledge superseded enrolments or grants on retry', async () => {
    const id = await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    now += 8 * DAY;
    const winner = await enrol(true);
    await expectE2eeError(legacyEnrol(id), 'E2EE_PQ_CONFLICT', 'enrolled');
    await expectE2eeError(postGrant(0), 'E2EE_BAD_PQ_GRANT', 'enrolment');
    const proof = await services.pq.getProfilePq(P);
    expect(proof.enrolment).toEqual(winner);
    expect(proof.grants).toEqual([]);
  });

  it('starts membership age only after complete installation and a committed observation', async () => {
    const id = await setUpVectorProfile();
    const guard = PQ_REQUEST_GUARDS[PQ_REQUEST_GUARDS.length - 1];
    await sqlExecutor.execute(`drop trigger ${guard.name}`);
    const witness = await linkWallet();
    expect(await db.hasPqRequestGuards()).toBe(false);
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      false
    );
    await sqlExecutor.execute(guard.sql);
    const advance = await membershipClock();
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      false
    );
    // Advancing the application clock cannot age a wallet.
    now += 3 * DAY;
    advance(0);
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      false
    );
    now -= 3 * DAY;
    advance(2 * DAY - 1);
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      false
    );
    await expectE2eeError(
      request(id),
      'E2EE_PQ_CONFLICT',
      'primary_too_recent'
    );
    advance(2 * DAY);
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      true
    );
    const pending = (await request(id)).request!;
    expect(pending.eligible_actors).toEqual([witness.address.toLowerCase()]);
    const row = await db.executeNativeQueriesInTransaction((c) =>
      db.getLatestPqRequest(P, c)
    );
    expect(JSON.parse(row!.snapshot_json).wallet_history_ms).toBe(2 * DAY);
    advance(2 * DAY + 1000);
    expect(
      (await services.pq.getFirstState(P)).request?.eligible_actors
    ).toEqual(pending.eligible_actors);
  });

  it.each(['linked', 're-linked', 'moved back', 'identity rekeyed'])(
    'a recently %s wallet cannot acknowledge or confirm, but may object',
    async (change) => {
      const id = await setUpVectorProfile();
      const advance = await membershipClock();
      await services.pq.getFirstState(P);
      if (change === 'linked') advance(3 * DAY);
      const witness = await linkWallet();
      const address = witness.address.toLowerCase();
      const primary = V.enrolment.fields.wallet;
      if (change !== 'linked') {
        await services.pq.getFirstState(P);
        advance(3 * DAY);
        expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
          true
        );
        if (change === 're-linked') {
          await sqlExecutor.execute(
            `delete from ${ADDRESS_CONSOLIDATION_KEY} where address=:address`,
            { address }
          );
          await insertRow(ADDRESS_CONSOLIDATION_KEY, {
            address,
            consolidation_key: primary
          });
        } else if (change === 'moved back') {
          const move = `update ${ADDRESS_CONSOLIDATION_KEY} set consolidation_key=:key where address=:address`;
          await sqlExecutor.execute(move, { key: address, address });
          await sqlExecutor.execute(move, { key: primary, address });
        } else {
          const set = `update ${IDENTITIES_TABLE} set consolidation_key=:wallet where profile_id=:id`;
          await sqlExecutor.execute(set, { wallet: address, id: P });
          await sqlExecutor.execute(set, { wallet: primary, id: P });
        }
      }
      expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
        false
      );
      advance(3 * DAY + DAY / 24);
      await expectE2eeError(
        request(id),
        'E2EE_PQ_CONFLICT',
        'independent_proof_required'
      );
      await sqlExecutor.execute(
        `update ${E2EE_DEVICES_TABLE} set created_at=:created where device_key=:actor`,
        { created: (await db.getPqRequestNow()) - 2 * DAY, actor: DEVICE_2 }
      );
      const pending = (await request(id)).request!;
      expect(pending.eligible_actors).toEqual([DEVICE_2]);
      expect(pending.cancel_actors).toContain(address);
      await expectE2eeError(
        services.pq.actOnFirst(
          P,
          await action(pending, 'acknowledge', witness)
        ),
        'E2EE_PQ_CONFLICT',
        'independent_proof_required'
      );
      await services.pq.actOnFirst(P, deviceReceipt(pending));
      now += 2 * DAY;
      advance(6 * DAY);
      const ready = (await services.pq.getFirstState(P)).request!;
      expect(ready.status).toBe('ready');
      expect(ready.eligible_actors).toEqual([DEVICE_2]);
      await expectE2eeError(
        services.pq.actOnFirst(P, await action(ready, 'confirm', witness)),
        'E2EE_PQ_CONFLICT',
        'independent_proof_required'
      );
      process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'false';
      expect(
        (
          await services.pq.actOnFirst(
            P,
            await action(ready, 'cancel', witness)
          )
        ).request?.status
      ).toBe('cancelled');
      expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    }
  );

  it('requires new observations after missing timestamps, removal or a guard reinstall', async () => {
    await setUpVectorProfile();
    const witness = await linkWallet();
    const advance = await membershipClock();
    const eligible = async () =>
      (await services.pq.getFirstState(P)).has_independent_proof;
    expect(await eligible()).toBe(false);
    advance(3 * DAY);
    expect(await eligible()).toBe(true);
    await sqlExecutor.execute(
      `update ${E2EE_PQ_IDENTITY_REVISIONS_TABLE} set observed_at_ms=null where observed_revision is not null`
    );
    expect(await eligible()).toBe(false);
    advance(6 * DAY);
    expect(await eligible()).toBe(true);
    const guard = PQ_REQUEST_GUARDS[1];
    await sqlExecutor.execute(`drop trigger ${guard.name}`);
    expect(await eligible()).toBe(false);
    await sqlExecutor.execute(guard.sql);
    expect(await eligible()).toBe(false);
    advance(9 * DAY);
    expect(await eligible()).toBe(true);
    await sqlExecutor.execute(
      `delete from ${ADDRESS_CONSOLIDATION_KEY} where address=:address`,
      { address: witness.address.toLowerCase() }
    );
    expect(await eligible()).toBe(false);
  });

  it('never reuses a warm zero revision after loss of a counter or repeated unseen guard replacements', async () => {
    await setUpVectorProfile();
    await linkWallet();
    // Model a profile that existed before both counters were introduced.
    await sqlExecutor.execute(
      `delete from ${E2EE_PQ_IDENTITY_REVISIONS_TABLE}`
    );
    const advance = await membershipClock();
    const eligible = async () =>
      (await services.pq.getFirstState(P)).has_independent_proof;
    expect(await eligible()).toBe(false);
    advance(3 * DAY);
    expect(await eligible()).toBe(true);
    await sqlExecutor.execute(`delete from ${E2EE_PQ_IDENTITY_REVISIONS_TABLE}
      where observed_revision is null and revision = 0`);
    expect(await eligible()).toBe(false);
    advance(6 * DAY);
    expect(await eligible()).toBe(true);
    const guard = PQ_REQUEST_GUARDS[PQ_REQUEST_GUARDS.length - 1];
    await sqlExecutor.execute(`drop trigger ${guard.name}`);
    await sqlExecutor.execute(guard.sql);
    await sqlExecutor.execute(`drop trigger ${guard.name}`);
    await sqlExecutor.execute(guard.sql);
    expect(await eligible()).toBe(false);
  });

  it('rejects a 47-hour wallet and accepts that unchanged link at 48 hours', async () => {
    const id = await setUpVectorProfile();
    const advance = await membershipClock();
    await services.pq.getFirstState(P);
    advance(3 * DAY);
    const witness = await linkWallet();
    const primary = await services.pq.getFirstState(P);
    expect(primary.has_independent_proof).toBe(false);
    advance(5 * DAY - DAY / 24);
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set created_at=:created where profile_id=:profile`,
      { created: await db.getPqRequestNow(), profile: P }
    );
    expect(
      (await services.pq.getFirstState(P, DEVICE_1)).has_independent_proof
    ).toBe(false);
    await expectE2eeError(
      request(id),
      'E2EE_PQ_CONFLICT',
      'independent_proof_required'
    );
    advance(5 * DAY);
    expect(
      (await services.pq.getFirstState(P, DEVICE_1)).has_independent_proof
    ).toBe(true);
    expect((await request(id)).request?.eligible_actors).toEqual([
      witness.address.toLowerCase()
    ]);
  });

  it('requires 48 hours of unchanged primary evidence even with a qualifying device', async () => {
    const id = await setUpVectorProfile();
    const advance = await membershipClock();
    await services.pq.getFirstState(P);
    advance(3 * DAY);
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set created_at=:created where device_key=:actor`,
      { created: (await db.getPqRequestNow()) - 2 * DAY, actor: DEVICE_2 }
    );
    expect(
      (await services.pq.getFirstState(P, DEVICE_1)).has_independent_proof
    ).toBe(true);
    const set = `update ${PROFILES_TABLE} set primary_wallet=:wallet where external_id=:id`;
    await sqlExecutor.execute(set, {
      wallet: Wallet.createRandom().address.toLowerCase(),
      id: P
    });
    await sqlExecutor.execute(set, {
      wallet: V.enrolment.fields.wallet,
      id: P
    });
    expect(
      (await services.pq.getFirstState(P, DEVICE_1)).has_independent_proof
    ).toBe(false);
    advance(5 * DAY - 1);
    await expectE2eeError(
      request(id),
      'E2EE_PQ_CONFLICT',
      'primary_too_recent'
    );
    advance(5 * DAY);
    expect((await request(id)).request?.eligible_actors).toContain(DEVICE_2);
  });

  it.each([false, true])(
    'distinguishes a mirror key replacement from an intervening primary change (%s)',
    async (changed) => {
      const id = await setUpVectorProfile();
      const advance = await membershipClock();
      await services.pq.getFirstState(P);
      advance(3 * DAY);
      const primary = V.enrolment.fields.wallet;
      const wallet = Wallet.createRandom().address.toLowerCase();
      const key = [primary, wallet].sort().join('-');
      const identity = (address: string) =>
        anIdentity(
          {},
          {
            consolidation_key: key,
            profile_id: P,
            primary_address: address,
            handle: `h${P.replace(/-/g, '')}`.slice(0, 30)
          }
        );
      await sqlExecutor.execute(
        `update ${E2EE_DEVICES_TABLE} set created_at=:created where device_key=:actor`,
        { created: (await db.getPqRequestNow()) - 2 * DAY, actor: DEVICE_2 }
      );
      await db.executeNativeQueriesInTransaction(async (c) => {
        const opts = { wrappedConnection: c };
        await sqlExecutor.execute(
          `delete from ${ADDRESS_CONSOLIDATION_KEY} where consolidation_key=:primary`,
          { primary },
          opts
        );
        await sqlExecutor.execute(
          `delete from ${IDENTITIES_TABLE} where consolidation_key=:primary`,
          { primary },
          opts
        );
        if (changed) {
          await insertRow(IDENTITIES_TABLE, { ...identity(wallet) }, c);
          await sqlExecutor.execute(
            `delete from ${IDENTITIES_TABLE} where consolidation_key=:key`,
            { key },
            opts
          );
        }
        await insertRow(IDENTITIES_TABLE, { ...identity(primary) }, c);
        for (const address of [primary, wallet]) {
          await insertRow(
            ADDRESS_CONSOLIDATION_KEY,
            { address, consolidation_key: key },
            c
          );
        }
        await sqlExecutor.execute(
          `update ${PROFILES_TABLE} set primary_wallet=:primary where external_id=:id`,
          { primary, id: P },
          opts
        );
      });
      await services.pq.getFirstState(P, DEVICE_1);
      advance(3 * DAY + DAY / 24);
      expect(
        (await services.pq.getFirstState(P, DEVICE_1)).has_independent_proof
      ).toBe(!changed);
      if (changed) {
        await expectE2eeError(
          request(id),
          'E2EE_PQ_CONFLICT',
          'primary_too_recent'
        );
      } else {
        expect((await request(id)).request?.eligible_actors).toEqual([
          DEVICE_2
        ]);
      }
    }
  );

  it('locks identity and consolidation keys before the profile writer lock', async () => {
    await setUpVectorProfile();
    const spy = jest.spyOn(sqlExecutor, 'execute');
    try {
      await db.executeNativeQueriesInTransaction((c) =>
        db.getPqRequestSnapshot(P, c)
      );
      const calls = spy.mock.calls.map(([sql]) =>
        sql.toLowerCase().replace(/\s+/g, ' ')
      );
      const identity = calls.findIndex(
        (sql) =>
          sql.includes(`from ${IDENTITIES_TABLE} where`) &&
          sql.endsWith('for share')
      );
      const keys = calls.findIndex(
        (sql) =>
          sql.includes(`from ${ADDRESS_CONSOLIDATION_KEY} where`) &&
          sql.endsWith('for share')
      );
      const profile = calls.findIndex(
        (sql) =>
          sql.includes(`from ${PROFILES_TABLE} where`) &&
          sql.endsWith('for update')
      );
      expect(identity).toBeGreaterThanOrEqual(0);
      expect(keys).toBeGreaterThan(identity);
      expect(profile).toBeGreaterThan(keys);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects extra source or revision-table triggers even if all nine expected guards remain', async () => {
    for (const source of [
      PROFILES_TABLE,
      IDENTITIES_TABLE,
      ADDRESS_CONSOLIDATION_KEY,
      E2EE_PQ_IDENTITY_REVISIONS_TABLE
    ]) {
      await sqlExecutor.execute(
        `create trigger e2ee_pq_unexpected before update on ${source} for each row begin do 1; end`
      );
      try {
        expect(await db.hasPqRequestGuards()).toBe(false);
      } finally {
        await sqlExecutor.execute('drop trigger e2ee_pq_unexpected');
      }
    }
    expect(await db.hasPqRequestGuards()).toBe(true);
  });

  async function requestWithExpiringWitness() {
    const id = await setUpVectorProfile();
    const outside = randomE2eeKey();
    const alreadyExpired = randomE2eeKey();
    await registerDevice(vectorProfile, outside.publicKey);
    await registerDevice(vectorProfile, alreadyExpired.publicKey);
    const witness = await independentWallet();
    const start = await db.getPqRequestNow();
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set created_at=:created,
       expires_at_seconds=case when device_key=:outside then :tomorrow else :today end
       where device_key in (:keys)`,
      {
        created: start - 2 * DAY,
        outside: outside.publicKey,
        today: Math.floor(start / 1000),
        tomorrow: Math.floor((start + DAY) / 1000),
        keys: [outside.publicKey, alreadyExpired.publicKey]
      }
    );
    const pending = (await request(id)).request!;
    expect(pending.eligible_actors).toContain(outside.publicKey);
    expect(pending.cancel_actors).not.toContain(alreadyExpired.publicKey);
    return { pending, outside, alreadyExpired, witness };
  }

  function signedDeviceAction(
    notice: ApiE2eePqFirstNotice,
    device: E2eeTestKey,
    verb: 'acknowledge' | 'confirm' | 'cancel'
  ) {
    const challenge =
      verb === 'confirm'
        ? (notice.confirm_challenge ?? notice.challenge)
        : notice.challenge;
    const intent = buildE2eePqFirstIntent(
      verb,
      P,
      { ...notice, challenge },
      device.publicKey
    );
    const digest = TypedDataEncoder.hash(
      intent.domain,
      intent.types,
      intent.message
    );
    return {
      version: 1,
      request_id: notice.request_id,
      action: verb,
      actor: device.publicKey,
      challenge,
      signature: Buffer.from(device.sign(digest).slice(2), 'hex').toString(
        'base64'
      )
    };
  }

  it('preserves only an original device’s objection at natural grant expiry', async () => {
    const { outside, alreadyExpired } = await requestWithExpiringWitness();
    now += DAY - 1;
    expect(
      (await services.pq.getFirstState(P)).request?.eligible_actors
    ).toContain(outside.publicKey);
    now++;
    const current = (await services.pq.getFirstState(P)).request!;
    expect(current.status).toBe('pending');
    expect(current.eligible_actors).not.toContain(outside.publicKey);
    expect(current.cancel_actors).toContain(outside.publicKey);
    expect(current.cancel_actors).not.toContain(alreadyExpired.publicKey);
    expect((await services.devices.getMe(P)).pq_first_enrolment_pending).toBe(
      true
    );
    await expectE2eeError(
      services.pq.actOnFirst(
        P,
        signedDeviceAction(current, outside, 'acknowledge')
      ),
      'E2EE_PQ_CONFLICT',
      'independent_proof_required'
    );
    await expectE2eeError(
      services.pq.actOnFirst(
        P,
        signedDeviceAction(current, alreadyExpired, 'cancel')
      ),
      'E2EE_PQ_CONFLICT',
      'actor_not_eligible'
    );
    process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'false';
    expect(
      (
        await services.pq.actOnFirst(
          P,
          signedDeviceAction(current, outside, 'cancel')
        )
      ).request?.status
    ).toBe('cancelled');
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  it('does not grant confirmation authority to an expired original witness', async () => {
    const { pending, outside } = await requestWithExpiringWitness();
    await services.pq.actOnFirst(
      P,
      signedDeviceAction(pending, outside, 'acknowledge')
    );
    now += 2 * DAY;
    const current = (await services.pq.getFirstState(P)).request!;
    expect(current.status).not.toBe('frozen');
    expect(current.eligible_actors).not.toContain(outside.publicKey);
    expect(current.cancel_actors).toContain(outside.publicKey);
    await expectE2eeError(
      services.pq.actOnFirst(
        P,
        signedDeviceAction(current, outside, 'confirm')
      ),
      'E2EE_PQ_CONFLICT',
      'independent_proof_required'
    );
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  it('permits a valid wallet to confirm despite an unrelated device expiring', async () => {
    const { pending, witness } = await requestWithExpiringWitness();
    await services.pq.actOnFirst(
      P,
      await action(pending, 'acknowledge', witness)
    );
    now += 2 * DAY;
    const ready = (await services.pq.getFirstState(P)).request!;
    expect(ready.status).toBe('ready');
    expect(
      (await services.pq.actOnFirst(P, await action(ready, 'confirm', witness)))
        .request?.status
    ).toBe('activated');
    expect((await services.pq.getProfilePq(P)).enrolment?.id).toBe(
      pending.request_id
    );
  });

  it.each(['revoked', 'removed', 'wallet changed'])(
    'still freezes after expiry when an original device is %s',
    async (change) => {
      const { outside, witness } = await requestWithExpiringWitness();
      now += DAY;
      const actor = outside.publicKey;
      if (change === 'removed') {
        await sqlExecutor.execute(
          `delete from ${E2EE_DEVICES_TABLE} where device_key=:actor`,
          { actor }
        );
      } else if (change === 'revoked') {
        await sqlExecutor.execute(
          `update ${E2EE_DEVICES_TABLE} set revoked_at=:at where device_key=:actor`,
          { at: await db.getPqRequestNow(), actor }
        );
      } else {
        await sqlExecutor.execute(
          `update ${E2EE_DEVICES_TABLE} set wallet=:wallet where device_key=:actor`,
          { wallet: witness.address.toLowerCase(), actor }
        );
      }
      expect((await services.pq.getFirstState(P)).request?.status).toBe(
        'frozen'
      );
      expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    }
  );

  it('keeps an expired proposed device pending without approving it', async () => {
    const id = await setUpVectorProfile();
    const witness = await independentWallet();
    const expires_at_seconds = Math.floor(
      ((await db.getPqRequestNow()) + DAY) / 1000
    );
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set expires_at_seconds=:expires_at_seconds where device_key=:actor`,
      { actor: DEVICE_3, expires_at_seconds }
    );
    const pending = (await request(id)).request!;
    await services.pq.actOnFirst(
      P,
      await action(pending, 'acknowledge', witness)
    );
    now += 2 * DAY;
    const ready = (await services.pq.getFirstState(P)).request!;
    expect(ready.status).toBe('ready');
    expect(ready.cancel_actors).toContain(DEVICE_3);
    await expectE2eeError(
      services.pq.actOnFirst(P, await action(ready, 'confirm', witness)),
      'E2EE_BAD_PQ_ENROLMENT',
      'device_not_active'
    );
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    expect((await services.devices.getMe(P)).pq_first_enrolment_pending).toBe(
      true
    );
  });

  it('freezes on revocation of an original device outside the proposal', async () => {
    const id = await setUpVectorProfile();
    const outside = randomE2eeKey().publicKey;
    await registerDevice(vectorProfile, outside);
    await independentWallet();
    const pending = (await request(id)).request!;
    expect(pending.cancel_actors).toContain(outside);
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set revoked_at=:at where device_key=:outside`,
      { at: await db.getPqRequestNow(), outside }
    );
    expect((await services.pq.getFirstState(P)).request?.status).toBe('frozen');
    expect((await services.devices.getMe(P)).pq_first_enrolment_pending).toBe(
      false
    );
  });

  it('does not accept a receipt whose 48-hour wait reaches expiry', async () => {
    const id = await setUpVectorProfile();
    const witness = await independentWallet();
    const pending = (await request(id)).request!;
    now += 5 * DAY;
    await expectE2eeError(
      services.pq.actOnFirst(P, await action(pending, 'acknowledge', witness)),
      'E2EE_PQ_CONFLICT',
      'acknowledgement_too_late'
    );
    expect((await services.pq.getFirstState(P)).request?.status).toBe(
      'pending'
    );
  });

  it('serializes competing first requests with distinct nonces', async () => {
    const id = await setUpVectorProfile();
    await independentWallet();
    const requests = await Promise.all([proposal(id), proposal(id, true)]);
    const results = await Promise.allSettled(
      requests.map((body) => services.pq.requestFirst(P, body))
    );
    const success = results.filter((r) => r.status === 'fulfilled');
    expect(success).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: {
        code: 'E2EE_PQ_CONFLICT',
        details: { reason: 'request_pending' }
      }
    });
    expect((await services.pq.getFirstState(P)).request).toEqual(
      success[0].value.request
    );
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  it('publishes exactly once after signed receipt, 48 hours and a fresh confirmation', async () => {
    const id = await setUpVectorProfile();
    await expectE2eeError(
      request(id),
      'E2EE_PQ_CONFLICT',
      'primary_too_recent'
    );
    const witness = await independentWallet();
    const pending = (await request(id)).request!;
    expect(pending).toMatchObject({
      status: 'pending',
      confirm_after: null,
      confirm_challenge: null,
      eligible_actors: [witness.address.toLowerCase()]
    });
    expect((await request(id)).request).toEqual(pending);
    expect(await services.devices.getMe(P)).toMatchObject({
      pq_enrolment_id: null,
      pq_first_enrolment_pending: true
    });
    now += DAY;
    const receipt = await action(pending, 'acknowledge', witness);
    const waiting = (await services.pq.actOnFirst(P, receipt)).request!;
    expect(
      events
        .filter((e) => e.method === 'pqChanged')
        .slice(-2)
        .map((e) => e.args)
    ).toEqual([
      [[P], { profile_id: P }],
      [[P], { profile_id: P }]
    ]);
    expect(waiting).toMatchObject({
      status: 'waiting',
      confirm_after: (await db.getPqRequestNow()) + 2 * DAY,
      confirm_challenge: null
    });
    now += 2 * DAY - 1;
    await expectE2eeError(
      services.pq.actOnFirst(P, await action(waiting, 'confirm', witness)),
      'E2EE_PQ_CONFLICT',
      'confirmation_too_early'
    );
    now++;
    const ready = (await services.pq.getFirstState(P)).request!;
    expect(ready.status).toBe('ready');
    expect(ready.confirm_challenge).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ready.confirm_challenge).not.toBe(ready.challenge);
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    const confirmation = await action(ready, 'confirm', witness);
    const results = await Promise.allSettled(
      [1, 2].map(() => services.pq.actOnFirst(P, confirmation))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await services.pq.getFirstState(P)).request?.status).toBe(
      'activated'
    );
    expect((await services.pq.getProfilePq(P)).enrolment?.id).toBe(
      pending.request_id
    );
    expect((await services.devices.getMe(P)).pq_first_enrolment_pending).toBe(
      false
    );
    expect(events.filter((e) => e.method === 'pqChanged')).toHaveLength(5);
  });

  it.each(['profiles', 'identities', 'membership'])(
    'freezes after a %s change and restoration',
    async (source) => {
      const id = await setUpVectorProfile();
      const witness = await independentWallet();
      const pending = (await request(id)).request!;
      const address = witness.address.toLowerCase();
      await services.pq.actOnFirst(
        P,
        await action(pending, 'acknowledge', witness)
      );
      if (source === 'membership') {
        await sqlExecutor.execute(
          `delete from ${ADDRESS_CONSOLIDATION_KEY} where address=:address`,
          { address }
        );
        await insertRow(ADDRESS_CONSOLIDATION_KEY, {
          address,
          consolidation_key: V.enrolment.fields.wallet
        });
      } else {
        const sql =
          source === 'profiles'
            ? `update ${PROFILES_TABLE} set primary_wallet=:wallet where external_id=:id`
            : `update ${IDENTITIES_TABLE} set primary_address=:wallet where profile_id=:id`;
        await sqlExecutor.execute(sql, { wallet: address, id: P });
        await sqlExecutor.execute(sql, {
          wallet: V.enrolment.fields.wallet,
          id: P
        });
      }
      now += 2 * DAY;
      expect((await services.pq.getFirstState(P)).request?.status).toBe(
        'frozen'
      );
      expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
    }
  );

  it('closes when a guard is missing, rejects a no-op replacement and freezes on restored DDL', async () => {
    const id = await setUpVectorProfile();
    await independentWallet();
    await request(id);
    const guard = PQ_REQUEST_GUARDS[0];
    await sqlExecutor.execute(`drop trigger ${guard.name}`);
    try {
      expect(await db.hasPqRequestGuards()).toBe(false);
      await sqlExecutor.execute(
        guard.sql.replace(guard.body, 'begin do 1; end')
      );
      expect(await db.hasPqRequestGuards()).toBe(false);
    } finally {
      await sqlExecutor.execute(`drop trigger if exists ${guard.name}`);
      await sqlExecutor.execute(guard.sql);
    }
    expect(await db.hasPqRequestGuards()).toBe(true);
    expect((await services.pq.getFirstState(P)).request?.status).toBe('frozen');
  });

  it('retains the signed objection and proposal while rollout is paused', async () => {
    const id = await setUpVectorProfile();
    const witness = await independentWallet();
    const body = await proposal(id);
    const pending = (await services.pq.requestFirst(P, body)).request!;
    process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'false';
    const cancellation = await action(pending, 'cancel', witness);
    expect(
      (await services.pq.actOnFirst(P, cancellation)).request?.status
    ).toBe('cancelled');
    const row = await db.executeNativeQueriesInTransaction((c) =>
      db.getLatestPqRequest(P, c)
    );
    expect(JSON.parse(row!.request_json)).toEqual(body);
    expect(JSON.parse(row!.objection_json!)).toEqual({
      ...cancellation,
      at: await db.getPqRequestNow()
    });
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  function deviceReceipt(pending: ApiE2eePqFirstNotice) {
    return signedDeviceAction(
      pending,
      e2eeKeyFromSeed(V.keys.devices[1].ed25519_seed),
      'acknowledge'
    );
  }

  it('requires an older active device for independent receipt and freezes on its revocation', async () => {
    const id = await setUpVectorProfile();
    const advance = await membershipClock();
    await services.pq.getFirstState(P);
    advance(2 * DAY);
    const actor = DEVICE_2;
    const update = async (created: number) => {
      await sqlExecutor.execute(
        `update ${E2EE_DEVICES_TABLE} set created_at=:created where device_key=:actor`,
        { created, actor }
      );
    };
    await update((await db.getPqRequestNow()) - 2 * DAY + 1);
    await expectE2eeError(
      request(id),
      'E2EE_PQ_CONFLICT',
      'independent_proof_required'
    );
    await update((await db.getPqRequestNow()) - 2 * DAY);
    expect((await services.pq.getFirstState(P)).has_independent_proof).toBe(
      false
    );
    expect(
      (await services.pq.getFirstState(P, actor)).has_independent_proof
    ).toBe(false);
    expect(
      (await services.pq.getFirstState(P, DEVICE_1)).has_independent_proof
    ).toBe(true);
    const pending = (await request(id)).request!;
    expect(pending.eligible_actors).toEqual([actor]);
    expect(pending.cancel_actors).toContain(DEVICE_3);
    const receipt = deviceReceipt(pending);
    expect((await services.pq.actOnFirst(P, receipt)).request?.status).toBe(
      'waiting'
    );
    await sqlExecutor.execute(
      `update ${E2EE_DEVICES_TABLE} set revoked_at=:now where device_key=:actor`,
      { now, actor }
    );
    now += 2 * DAY;
    const frozen = (await services.pq.getFirstState(P)).request!;
    expect(frozen.status).toBe('frozen');
    expect(frozen.cancel_actors).not.toContain(actor);
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  it('never treats an unread notice as receipt and expires after seven days', async () => {
    const id = await setUpVectorProfile();
    await independentWallet();
    const pending = (await request(id)).request!;
    now += 7 * DAY - 1;
    expect((await services.pq.getFirstState(P)).request).toEqual(pending);
    now++;
    expect((await services.devices.getMe(P)).pq_first_enrolment_pending).toBe(
      false
    );
    expect((await services.pq.getFirstState(P)).request?.status).toBe(
      'expired'
    );
    expect((await services.pq.getProfilePq(P)).enrolment).toBeNull();
  });

  it('rolls back a failed identity mutation and its revision together', async () => {
    const id = await setUpVectorProfile();
    await independentWallet();
    const pending = (await request(id)).request!;
    await expect(
      db.executeNativeQueriesInTransaction(async (c) => {
        await sqlExecutor.execute(
          `update ${PROFILES_TABLE} set primary_wallet=:wallet where external_id=:id`,
          { wallet: Wallet.createRandom().address.toLowerCase(), id: P },
          { wrappedConnection: c }
        );
        throw new Error('undo fixture');
      })
    ).rejects.toThrow('undo fixture');
    expect((await services.pq.getFirstState(P)).request).toEqual(pending);
  });

  it('posts the same grant concurrently exactly once', async () => {
    await setUpVectorProfile();
    await Promise.all([enrol(), enrol()]);
    const [a, b] = await Promise.all([postGrant(0), postGrant(0)]);
    expect(a).toEqual(b);
    expect((await services.pq.getProfilePq(P)).grants).toEqual([a]);
    expect(events.filter((event) => event.method === 'pqChanged')).toHaveLength(
      3
    );
  });

  it.each(['me', 'profile'])(
    'keeps %s on one snapshot across a concurrent reset',
    async (read) => {
      await setUpVectorProfile();
      const original = await enrol();
      const grant = await postGrant(0);
      now += 8 * DAY;
      const load = db.getCurrentPqEnrolment.bind(db);
      jest
        .spyOn(db, 'getCurrentPqEnrolment')
        .mockImplementationOnce(async (...args) => {
          const before = await load(...args);
          await enrol(true);
          return before;
        });
      if (read === 'me') {
        const me = await services.devices.getMe(P);
        expect(me.pq_enrolment_id).toBe(original.id);
        expect(
          me.devices.find((d) => d.device_key === DEVICE_1)?.pq?.approved
        ).toBe(true);
      } else {
        const profile = await services.pq.getProfilePq(P);
        expect(profile.enrolment).toEqual(original);
        expect(profile.previous_enrolments).toEqual([]);
        expect(profile.grants).toEqual([grant]);
      }
      const after = await services.pq.getProfilePq(P);
      expect(after.enrolment?.reset_of).toBe(original.id);
      expect(after.grants).toEqual([]);
    }
  );

  it('rolls back a one-time package if a later read fails', async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    const claimer = await newProfileWithDevice();
    const data = Buffer.concat([
      Buffer.from([0, 1, 0, SUITE]),
      randomBytes(32)
    ]).toString('base64');
    await services.devices.uploadKeyPackages(P, DEVICE_1, {
      key_packages: [
        { data, last_resort: false, expires_at: nowSeconds() + 86400 }
      ]
    });
    jest
      .spyOn(db, 'getLastResortKeyPackages')
      .mockRejectedValueOnce(new Error('reader offline'));
    await expect(claimed(claimer)).rejects.toThrow('reader offline');
    expect(
      (await db.getKeyPackageStatuses([DEVICE_1], nowSeconds()))[0]
        .one_time_available
    ).toEqual(1);
    expect((await claimed(claimer)).get(P)).toEqual([DEVICE_1]);
  });

  it('refuses a second wallet enrolment while wallet resets are off', async () => {
    await setUpVectorProfile();
    await enrol();
    await expectE2eeError(alternateEnrolment(), 'E2EE_PQ_CONFLICT', 'enrolled');
    expect((await services.pq.getProfilePq(P)).previous_enrolments).toEqual([]);
  });

  it('requires an approved initial roster device immediately after enrolment', async () => {
    await setUpVectorProfile();
    await enrol();
    const request = {
      group: randomE2eeGroupHandle(),
      commit_key: randomE2eeKey().publicKey,
      creator_device_key: DEVICE_1
    };
    const create = () => services.groups.createGroup(P, request);
    await expectE2eeError(create(), 'E2EE_BAD_REQUEST');
    expect(await db.getGroup(request.group)).toBeNull();
    await postGrant(0);
    const created = await create();
    expect(await create()).toEqual(created);
  });

  it('rolls back epoch zero if the creator approval expires during the write', async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    const group = randomE2eeGroupHandle();
    const insert = db.insertRosterRows.bind(db);
    jest
      .spyOn(db, 'insertRosterRows')
      .mockImplementationOnce(async (...args) => {
        await insert(...args);
        now = V.grants[0].fields.expires_at * 1000;
      });
    await expectE2eeError(
      services.groups.createGroup(P, {
        group,
        commit_key: randomE2eeKey().publicKey,
        creator_device_key: DEVICE_1
      }),
      'E2EE_BAD_REQUEST'
    );
    expect(await db.getGroup(group)).toBeNull();
    expect(await db.getCurrentRoster(group)).toEqual([]);
  });

  it('rechecks an existing member under its lock when a reset races a repair', async () => {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    const creator = await newProfileWithDevice();
    const group = randomE2eeGroupHandle();
    const commitKey = randomE2eeKey();
    await services.groups.createGroup(creator.profile.id, {
      group,
      commit_key: commitKey.publicKey,
      creator_device_key: creator.device.publicKey
    });
    const repair = (keys: string[]) => {
      const deviceKeys = [creator.device.publicKey, ...keys];
      return services.groups.repairRoster(creator.profile.id, group, {
        epoch: 0,
        device_keys: deviceKeys,
        requester_device_key: creator.device.publicKey,
        signature: commitKey.sign(
          e2eeRosterDigest({ group, epoch: 0, deviceKeys })
        )
      });
    };
    await expectE2eeError(repair([DEVICE_2]), 'E2EE_BAD_REQUEST');
    await repair([DEVICE_1]);
    await postGrant(1);
    now += 8 * DAY;
    const lock = db.lockPqProfiles.bind(db);
    jest.spyOn(db, 'lockPqProfiles').mockImplementationOnce(async (...args) => {
      await enrol(true);
      return lock(...args);
    });
    await expectE2eeError(repair([DEVICE_1, DEVICE_2]), 'E2EE_BAD_REQUEST');
    expect(
      (await db.getCurrentRoster(group)).map((d) => d.device_key)
    ).not.toContain(DEVICE_2);
  });

  async function groupForRosterAdd() {
    await setUpVectorProfile();
    await enrol();
    await postGrant(0);
    const creator = await newProfileWithDevice();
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
    return { creator, group, commitKey, commitAdding };
  }

  it('refuses roster_add of an enrolled but unapproved device before cutoff', async () => {
    const { group, commitAdding } = await groupForRosterAdd();
    expect(process.env.E2EE_PQ_CUTOFF).toBeUndefined();
    const error = await expectE2eeError(
      commitAdding(DEVICE_2),
      'E2EE_BAD_REQUEST',
      'pq_approval_required'
    );
    expect(error.getStatusCode()).toBe(400);
    expect(Number((await db.getGroup(group))!.epoch)).toBe(0);
    expect(
      (await db.getCurrentRoster(group)).map((row) => row.device_key)
    ).not.toContain(DEVICE_2);
  });

  it('finishes adding device B while another connection revokes device A in the group', async () => {
    const { group, creator, commitKey, commitAdding } =
      await groupForRosterAdd();
    await postGrant(1);
    const deviceKeys = [creator.device.publicKey, DEVICE_1];
    await services.groups.repairRoster(creator.profile.id, group, {
      epoch: 0,
      device_keys: deviceKeys,
      requester_device_key: creator.device.publicKey,
      signature: commitKey.sign(
        e2eeRosterDigest({ group, epoch: 0, deviceKeys })
      )
    });
    const revokedAt = nowSeconds();
    const selfRevocation = {
      revoker_device_key: DEVICE_1,
      revoked_at: revokedAt,
      signature: e2eeKeyFromSeed(V.keys.devices[0].ed25519_seed).sign(
        e2eeRevokeDigest({
          targetDeviceKey: DEVICE_1,
          revokerDeviceKey: DEVICE_1,
          revokedAtSeconds: revokedAt
        })
      )
    };
    // T1 holds G. Start T2 and resume T1 only when T2 holds P. The old
    // UPDATE JOIN then waits for G while T1 waits for P, forming a cycle.
    let releaseGroup!: () => void;
    let releaseProfile!: () => void;
    const groupHeld = new Promise<void>((resolve) => {
      releaseGroup = resolve;
    });
    const profileHeld = new Promise<void>((resolve) => {
      releaseProfile = resolve;
    });
    const lockGroup = db.lockGroup.bind(db);
    const lockProfile = db.lockProfile.bind(db);
    let groupConnection: unknown;
    let profileConnection: unknown;
    jest
      .spyOn(db, 'lockGroup')
      .mockImplementationOnce(async (handle, connection) => {
        const row = await lockGroup(handle, connection);
        groupConnection = connection.connection;
        releaseGroup();
        await profileHeld;
        return row;
      });
    jest
      .spyOn(db, 'lockProfile')
      .mockImplementationOnce(async (profileId, connection) => {
        await lockProfile(profileId, connection);
        profileConnection = connection.connection;
        releaseProfile();
      });
    const addition = commitAdding(DEVICE_2).finally(releaseGroup);
    const revocation = groupHeld
      .then(() => services.devices.revokeDevice(P, DEVICE_1, selfRevocation))
      .finally(releaseProfile);
    const results = await Promise.allSettled([addition, revocation]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
    expect(groupConnection).toBeDefined();
    expect(profileConnection).toBeDefined();
    expect(groupConnection).not.toBe(profileConnection);
    expect(
      sortedKeys(
        (await db.getCurrentRoster(group)).map((row) => row.device_key)
      )
    ).toEqual(sortedKeys([creator.device.publicKey, DEVICE_2]));
    const [closed] = await db.getDeviceWindows(group, DEVICE_1);
    expect(closed.removal_kind).toBe('revoke');
    expect(Number(closed.removed_epoch)).toBe(0);
    expect(Number((await db.getGroup(group))!.epoch)).toBe(1);
  });

  it('after the cutoff refuses roster_add of a device without an approval', async () => {
    const { creator, commitAdding } = await groupForRosterAdd();
    const walletOnly = await newProfileWithDevice();
    now = Date.UTC(2026, 11, 20);
    process.env.E2EE_PQ_CUTOFF = '2026-12-10T00:00:00Z';
    await expectE2eeError(
      commitAdding(walletOnly.device.publicKey),
      'E2EE_BAD_REQUEST',
      'pq_approval_required'
    );
    await expectE2eeError(commitAdding(DEVICE_2), 'E2EE_BAD_REQUEST');
    // Claims leave the same devices out, for every claimer.
    const claims = await claimed(creator, true, [P, walletOnly.profile.id]);
    expect(claims.get(P)).toEqual([DEVICE_1]);
    expect(claims.get(walletOnly.profile.id)).toEqual([]);
    const originalNow = now;
    const grants = db.getCurrentPqGrantsOfDevices.bind(db);
    const expiry = Math.floor(now / 1000) + 60;
    // A grant that expires during the read cannot move the group epoch.
    jest
      .spyOn(db, 'getCurrentPqGrantsOfDevices')
      .mockImplementationOnce(async (...args) => {
        const rows = await grants(...args);
        now = expiry * 1000;
        return rows.map((row) => ({ ...row, expires_at_seconds: expiry }));
      });
    await expectE2eeError(commitAdding(DEVICE_1), 'E2EE_BAD_REQUEST');
    now = originalNow;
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
    await expectE2eeError(
      repair([creator.device.publicKey, walletOnly.device.publicKey]),
      'E2EE_BAD_REQUEST',
      'pq_approval_required'
    );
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
    process.env.E2EE_PQ_FIRST_REQUESTS_ENABLED = 'false';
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
      'E2EE_FORBIDDEN',
      'revoker_not_approved'
    );
    expect((await db.getDevice(DEVICE_1))!.revoked_at).toBeNull();
    // Device 3 is approved (by the root key).
    const request = revocation(DEVICE_1, 2);
    const revoked = await services.devices.revokeDevice(P, DEVICE_1, request);
    expect((await db.getDevice(DEVICE_1))?.pq_revoked_at).toBe(now);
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
