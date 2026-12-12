import { toApiE2eeDevice } from '@/api/e2ee/e2ee.mappers';
import { ApiE2eeDevice } from '@/api/generated/models/ApiE2eeDevice';
import { ApiE2eePqDeviceSummary } from '@/api/generated/models/ApiE2eePqDeviceSummary';
import {
  E2eeDb,
  E2eeDeviceRow,
  E2eePqEnrolmentRow,
  E2eePqGrantMetaRow
} from '@/e2ee/e2ee.db';
import { E2eePqClaimFacts, isE2eePqApprovedNow } from '@/e2ee/e2ee-pq';
import { ConnectionWrapper } from '@/sql-executor';

// The server's post-quantum verdict on devices (D258(b) section 3), read
// without verifying any SLH-DSA signature. A stored grant stays valid:
// - only grants that were valid when posted are stored, and a grant is
//   validated and stored under its profile's lock with the device rows
//   locked;
// - a revocation takes the same profile lock first, reads the time after it,
//   and writes revoked_at no earlier than the profile's latest grant
//   created_at + 1 ms (contract v1.2 10.3), so it never reaches back to or
//   before a stored grant whatever the API instances' clocks say;
// - announcements are write-once, and a stored grant's suites are not
//   compared with the device's later registrations (10.2).
// What changes over time is expiry, revocation and a reset that supersedes
// the enrolment, and those are evaluated on every read.

type Conn = ConnectionWrapper<unknown>;

type DeviceRef = Pick<
  E2eeDeviceRow,
  'device_key' | 'profile_id' | 'revoked_at'
>;

export interface E2eePqDeviceState {
  /** The device's latest grant under its profile's current enrolment. */
  readonly grant: E2eePqGrantMetaRow | null;
  /** That grant is unexpired and the device unrevoked. */
  readonly approved: boolean;
}

const NO_STATE: E2eePqDeviceState = { grant: null, approved: false };

/** Each device's latest grant under its own profile's current enrolment. */
export async function loadE2eePqDeviceStates(
  db: Pick<E2eeDb, 'getCurrentPqGrantsOfDevices'>,
  devices: readonly DeviceRef[],
  nowMs: number,
  connection?: Conn
): Promise<Map<string, E2eePqDeviceState>> {
  const states = new Map<string, E2eePqDeviceState>();
  if (!devices.length) return states;
  const grants = await db.getCurrentPqGrantsOfDevices(
    devices.map((device) => device.device_key),
    connection
  );
  return deviceStatesAt(devices, latestGrants(grants), nowMs);
}

function latestGrants(grants: E2eePqGrantMetaRow[]) {
  const latest = new Map<string, E2eePqGrantMetaRow>();
  for (const grant of grants) {
    const key = `${grant.device_key}|${grant.profile_id}`;
    const previous = latest.get(key);
    if (!previous || Number(grant.seq) > Number(previous.seq)) {
      latest.set(key, grant);
    }
  }
  return latest;
}

function deviceStatesAt(
  devices: readonly DeviceRef[],
  latest: ReadonlyMap<string, E2eePqGrantMetaRow>,
  nowMs: number
): Map<string, E2eePqDeviceState> {
  const states = new Map<string, E2eePqDeviceState>();
  for (const device of devices) {
    const grant = latest.get(`${device.device_key}|${device.profile_id}`);
    states.set(
      device.device_key,
      grant
        ? {
            grant,
            approved: isE2eePqApprovedNow(
              { expires_at: Number(grant.expires_at_seconds) },
              { revoked_at: device.revoked_at },
              nowMs
            )
          }
        : NO_STATE
    );
  }
  return states;
}

/**
 * A revoked device whose latest grant under the current enrolment was
 * unexpired when it was revoked (no grant is stored after a revocation, so
 * that grant was its approval at that time).
 */
export function wasE2eePqApprovedWhenRevoked(
  state: E2eePqDeviceState | undefined,
  device: Pick<E2eeDeviceRow, 'revoked_at' | 'pq_revoked_at'>
): boolean {
  if (!state?.grant || device.revoked_at === null) return false;
  return isE2eePqApprovedNow(
    { expires_at: Number(state.grant.expires_at_seconds) },
    { revoked_at: null },
    Number(device.pq_revoked_at ?? device.revoked_at)
  );
}

export function toApiE2eePqDeviceSummary(
  state: E2eePqDeviceState | undefined
): ApiE2eePqDeviceSummary | null {
  if (!state?.grant) return null;
  const { grant } = state;
  return {
    grant_id: grant.id,
    approval_key_hash: grant.approval_key_hash,
    signer_key_hash: grant.signer_key_hash,
    issued_at: Number(grant.issued_at_seconds),
    expires_at: Number(grant.expires_at_seconds),
    approved: state.approved
  };
}

/** Device records with their post-quantum summary, in one grant query. */
export async function toApiE2eeDevicesWithPq(
  db: Pick<E2eeDb, 'getCurrentPqGrantsOfDevices'>,
  rows: readonly E2eeDeviceRow[],
  nowMs: number,
  connection?: Conn
): Promise<ApiE2eeDevice[]> {
  const states = await loadE2eePqDeviceStates(db, rows, nowMs, connection);
  return rows.map((row) =>
    toApiE2eeDevice(row, toApiE2eePqDeviceSummary(states.get(row.device_key)))
  );
}

/**
 * The caller holds the target profile locks throughout this transaction.
 * Read once, then evaluate against the clock after I/O. Re-evaluation just
 * before commit also catches expiry or a cutoff crossed during a write.
 */
export async function loadE2eePqClaimFacts(
  db: Pick<E2eeDb, 'getCurrentPqGrantsOfDevices' | 'getCurrentPqEnrolments'>,
  devices: readonly (DeviceRef & Pick<E2eeDeviceRow, 'created_at'>)[],
  connection: Conn
) {
  const grants = await db.getCurrentPqGrantsOfDevices(
    devices.map((device) => device.device_key),
    connection
  );
  const latest = latestGrants(grants);
  const enrolments = await db.getCurrentPqEnrolments(
    Array.from(new Set(devices.map((device) => device.profile_id))),
    connection
  );
  const byProfile = new Map<string, E2eePqEnrolmentRow>(
    enrolments.map((enrolment) => [enrolment.profile_id, enrolment])
  );
  return (nowMs: number) => {
    const states = deviceStatesAt(devices, latest, nowMs);
    const facts = new Map<string, E2eePqClaimFacts & E2eePqDeviceState>();
    for (const device of devices) {
      const enrolment = byProfile.get(device.profile_id) ?? null;
      const state = states.get(device.device_key) ?? NO_STATE;
      if (state.grant && state.grant.enrolment_id !== enrolment?.id) {
        throw new Error('Encrypted chat grant and enrolment disagree');
      }
      facts.set(device.device_key, {
        ...state,
        enrolment: enrolment ? { reset_of: enrolment.reset_of } : null,
        created_at: Number(device.created_at)
      });
    }
    return facts;
  };
}
