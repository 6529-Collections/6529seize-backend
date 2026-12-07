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
// without verifying any SLH-DSA signature: only grants that were valid when
// posted are stored, a revocation never reaches back before a stored grant
// (revoked_at is the server time of the revocation), and announcements are
// write-once. What changes over time is expiry, revocation and a reset that
// supersedes the enrolment, and those are evaluated on every read.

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
  const latest = new Map<string, E2eePqGrantMetaRow>();
  for (const grant of grants) {
    const key = `${grant.device_key}|${grant.profile_id}`;
    const previous = latest.get(key);
    if (!previous || Number(grant.seq) > Number(previous.seq)) {
      latest.set(key, grant);
    }
  }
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
  nowMs: number
): Promise<ApiE2eeDevice[]> {
  const states = await loadE2eePqDeviceStates(db, rows, nowMs);
  return rows.map((row) =>
    toApiE2eeDevice(row, toApiE2eePqDeviceSummary(states.get(row.device_key)))
  );
}

/** What section 6 needs about each device: enrolment, approval, age. */
export async function loadE2eePqClaimFacts(
  db: Pick<E2eeDb, 'getCurrentPqGrantsOfDevices' | 'getCurrentPqEnrolments'>,
  devices: readonly (DeviceRef & Pick<E2eeDeviceRow, 'created_at'>)[],
  nowMs: number,
  connection?: Conn
): Promise<Map<string, E2eePqClaimFacts>> {
  const [states, enrolments] = await Promise.all([
    loadE2eePqDeviceStates(db, devices, nowMs, connection),
    db.getCurrentPqEnrolments(
      Array.from(new Set(devices.map((device) => device.profile_id))),
      connection
    )
  ]);
  const byProfile = new Map<string, E2eePqEnrolmentRow>(
    enrolments.map((enrolment) => [enrolment.profile_id, enrolment])
  );
  return new Map(
    devices.map((device) => {
      const enrolment = byProfile.get(device.profile_id) ?? null;
      return [
        device.device_key,
        {
          enrolment: enrolment ? { reset_of: enrolment.reset_of } : null,
          // A grant under the current enrolment, so approved implies enrolled.
          approved:
            enrolment !== null && !!states.get(device.device_key)?.approved,
          created_at: Number(device.created_at)
        }
      ];
    })
  );
}
