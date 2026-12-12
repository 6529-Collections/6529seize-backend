import {
  E2eeServiceDeps,
  enforceE2eeRateLimit,
  isActiveDevice,
  nowSeconds
} from '@/api/e2ee/e2ee-context';
import { maybeRecordE2eePqCensus } from '@/api/e2ee/e2ee-pq-metrics';
import type { ApiE2eePqFirstAction } from '@/api/generated/models/ApiE2eePqFirstAction';
import type { ApiE2eePqFirstNotice } from '@/api/generated/models/ApiE2eePqFirstNotice';
import type { ApiE2eePqFirstRequest } from '@/api/generated/models/ApiE2eePqFirstRequest';
import type { ApiE2eePqFirstState } from '@/api/generated/models/ApiE2eePqFirstState';
import type { ApiE2eePqEnrolmentRequest } from '@/api/generated/models/ApiE2eePqEnrolmentRequest';
import { E2EE_RATE_LIMITS } from '@/e2ee/e2ee.constants';
import type {
  E2eePqRequestRow,
  E2eePqRequestSnapshot,
  E2eePqEnrolmentRow
} from '@/e2ee/e2ee.db';
import { isDuplicateKeyError } from '@/e2ee/e2ee-encoding';
import { e2eeErrors } from '@/e2ee/e2ee-errors';
import {
  computeE2eePqEnrolmentId,
  E2eePqEnrolmentFields,
  e2eePqKeyHash,
  findE2eePqDeviceSetProblem,
  findE2eePqEnrolmentProblem,
  sortE2eePqDeviceKeys,
  verifyE2eePqEnrolment
} from '@/e2ee/e2ee-pq';
import {
  PQ_FIRST_WAIT_MS,
  PQ_FIRST_EXPIRY_MS,
  verifyE2eePqFirstIntent
} from '@/e2ee/e2ee-pq-first';
import { isE2eePqEnrolmentEnabled } from '@/e2ee/e2ee-pq-policy';
import type { ConnectionWrapper } from '@/sql-executor';

type Conn = ConnectionWrapper<unknown>;
type Row = { -readonly [K in keyof E2eePqRequestRow]: E2eePqRequestRow[K] };
type Snapshot = E2eePqRequestSnapshot;
type Action = ApiE2eePqFirstAction;
interface Evidence {
  challenge: string;
  confirm_challenge: string | null;
  acknowledged?: Action;
  confirmed?: Action;
}
interface Locked {
  state: ApiE2eePqFirstState;
  row: Row | null;
  snapshot: Snapshot | null;
  enrolled: boolean;
}

function conflict(reason: string) {
  return e2eeErrors.pqConflict(
    reason,
    'Refresh the first enrolment request before continuing'
  );
}

function proofActors(
  snapshot: Snapshot,
  device: string | null,
  createdAt: number
) {
  return [
    ...snapshot.wallets.filter((w) => w !== snapshot.primary_wallet),
    ...snapshot.devices
      .filter(
        (d) =>
          d.device_key !== device &&
          snapshot.wallets.includes(d.wallet.toLowerCase()) &&
          Number(d.created_at) <= createdAt - PQ_FIRST_WAIT_MS
      )
      .map((d) => d.device_key)
  ];
}

function unchanged(previous: Snapshot, current: Snapshot) {
  return (
    previous.primary_wallet === current.primary_wallet &&
    previous.revision === current.revision &&
    previous.wallets.length === current.wallets.length &&
    previous.wallets.every((w) => current.wallets.includes(w))
  );
}

function intentOf(request: ApiE2eePqFirstRequest) {
  const { proposal, device_key } = request;
  const fields = proposal.enrolment;
  if (request.version !== 1 || !proposal.expected_backup_id) {
    throw e2eeErrors.badPqEnrolment('first_enrolment_request');
  }
  return {
    request_id: computeE2eePqEnrolmentId(fields),
    device_key,
    root_key_hash: fields.root_key_hash,
    primary_wallet: fields.wallet,
    expected_backup_id: proposal.expected_backup_id,
    challenge: fields.nonce
  };
}

function evidence(row: Row): Evidence {
  if (!row.notice_json) throw conflict('notice_unavailable');
  return JSON.parse(row.notice_json);
}

function assertAction(locked: Locked, input: Action) {
  const { request, enabled } = locked.state;
  if (
    !request ||
    input.version !== 1 ||
    request.request_id !== input.request_id ||
    locked.row?.status !== 'pending' ||
    locked.enrolled
  ) {
    throw conflict('request_not_pending');
  }
  const { action, actor } = input;
  if (action !== 'cancel' && action !== 'acknowledge' && action !== 'confirm') {
    throw e2eeErrors.badPqEnrolment('action');
  }
  if (action !== 'cancel') {
    if (!enabled) throw conflict('enrolment_disabled');
    if (!request.eligible_actors.includes(actor))
      throw conflict('independent_proof_required');
    if (action === 'acknowledge' && request.status !== 'pending')
      throw conflict('notice_already_received');
    if (action === 'confirm') {
      if (request.acknowledged_by !== actor)
        throw conflict('notice_not_received');
      if (request.status !== 'ready' || !request.confirm_challenge)
        throw conflict('confirmation_too_early');
    }
  } else if (!request.cancel_actors.includes(actor)) {
    throw conflict('actor_not_eligible');
  }
  const challenge =
    action === 'confirm' ? request.confirm_challenge : request.challenge;
  if (!challenge || input.challenge !== challenge)
    throw conflict('stale_challenge');
  return {
    notice: { ...request, challenge },
    row: locked.row,
    action
  } as const;
}

/** Every state change re-reads the current profile on its writer connection.
 * Contract-wallet verification runs outside those transactions. */
export abstract class E2eePqFirstService {
  protected constructor(protected readonly deps: E2eeServiceDeps) {}
  protected abstract notifyChanged(profileId: string): Promise<void>;
  protected get db() {
    return this.deps.db;
  }

  /** Section 2.1: every listed key an active own device; the control key announced by one. */
  protected async requireEnrolmentDevices(
    callerProfileId: string,
    deviceKeys: readonly string[],
    controlKeyHash: string,
    connection: Conn,
    requestingDevice?: string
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
        (!requestingDevice || requestingDevice === device.device_key) &&
        !!device.pq_approval_public_key &&
        e2eePqKeyHash(device.pq_approval_public_key) === controlKeyHash
    );
    if (!listsEnrollingDevice) {
      throw e2eeErrors.badPqEnrolment('control_key_not_listed');
    }
  }

  protected async verifyEnrolment(
    callerProfileId: string,
    request: ApiE2eePqEnrolmentRequest,
    atSeconds: number = nowSeconds(this.deps)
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
      nowSeconds: atSeconds,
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

  private async verifyFirst(
    profileId: string,
    request: ApiE2eePqFirstRequest,
    at?: number
  ) {
    const verified = await this.verifyEnrolment(
      profileId,
      request.proposal,
      at
    );
    const intent = intentOf(request);
    await verifyE2eePqFirstIntent(
      profileId,
      intent,
      {
        action: 'request',
        actor: intent.primary_wallet,
        signature: request.signature
      },
      this.deps.contractWalletVerifier
    );
    return { ...verified, intent };
  }

  /** An observed transition is persisted even if the caller cannot then act.
   * Time alone only expires or makes the confirmation challenge available. */
  private async readLocked(
    profileId: string,
    connection: Conn,
    requestingDevice?: string
  ): Promise<Locked> {
    await this.db.lockProfile(profileId, connection);
    const enrolled = !!(await this.db.getCurrentPqEnrolment(
      profileId,
      connection
    ));
    const latest = await this.db.getLatestPqRequest(profileId, connection);
    const row: Row | null = latest ? { ...latest } : null;
    const snapshot = await this.db.getPqRequestSnapshot(
      profileId,
      connection,
      this.deps.now()
    );
    const now = this.deps.now();
    const state: ApiE2eePqFirstState = {
      version: 1,
      profile_id: profileId,
      enabled: !enrolled && !!snapshot && isE2eePqEnrolmentEnabled(),
      primary_wallet: snapshot?.primary_wallet ?? null,
      has_independent_proof:
        !!snapshot &&
        (snapshot.wallets.some(
          (wallet) => wallet !== snapshot.primary_wallet
        ) ||
          (!!requestingDevice &&
            snapshot.device_keys.includes(requestingDevice) &&
            proofActors(snapshot, requestingDevice, now).length > 0)),
      request: null
    };
    const locked = { state, row, snapshot, enrolled };
    if (!row) return locked;

    const original: Snapshot = JSON.parse(row.snapshot_json);
    const request: ApiE2eePqFirstRequest = JSON.parse(row.request_json);
    const intent = intentOf(request);
    if (
      intent.request_id !== row.id ||
      request.proposal.enrolment.profile !== profileId ||
      intent.primary_wallet !== original.primary_wallet
    )
      throw conflict('request_changed');
    const proof = evidence(row);
    const createdAt = Number(row.created_at);
    const active = new Set(
      snapshot?.devices
        .filter((d) =>
          original.devices.some(
            (old) =>
              old.device_key === d.device_key &&
              old.wallet === d.wallet &&
              Number(old.created_at) === Number(d.created_at)
          )
        )
        .map((d) => d.device_key)
    );
    const eligible = proofActors(original, intent.device_key, createdAt).filter(
      (a) => snapshot?.wallets.includes(a) || active.has(a)
    );
    const cancellers = [
      ...original.wallets.filter((w) => snapshot?.wallets.includes(w)),
      ...Array.from(active)
    ];
    const readyAt = proof.acknowledged ? Number(row.ready_at) : null;
    const ready =
      readyAt !== null &&
      readyAt >= createdAt + PQ_FIRST_WAIT_MS &&
      now >= readyAt;
    const expires = Number(row.expires_at);
    let changed = false;
    if (row.status === 'pending') {
      if (now >= expires) {
        row.status = 'expired';
        changed = true;
      } else if (
        enrolled ||
        !snapshot ||
        !unchanged(original, snapshot) ||
        !request.proposal.device_keys.every((k) => active.has(k)) ||
        (proof.acknowledged && !eligible.includes(proof.acknowledged.actor)) ||
        (await this.db.getActivePqBackupId(profileId, connection)) !==
          intent.expected_backup_id
      ) {
        row.status = 'frozen';
        changed = true;
      }
      if (row.status === 'pending' && ready && state.enabled) {
        if (!proof.confirm_challenge) {
          proof.confirm_challenge = this.deps.randomHex(32);
          changed = true;
        }
      } else if (proof.confirm_challenge) {
        proof.confirm_challenge = null;
        changed = true;
      }
      if (changed) {
        row.notice_json = JSON.stringify(proof);
        await this.db.updatePqRequest(row, connection);
      }
    }
    const status =
      row.status === 'confirmed'
        ? 'activated'
        : row.status !== 'pending'
          ? row.status
          : ready
            ? 'ready'
            : proof.acknowledged
              ? 'waiting'
              : 'pending';
    const notice: ApiE2eePqFirstNotice = {
      ...intent,
      status,
      created_at: createdAt,
      expires_at: expires,
      confirm_after: readyAt,
      acknowledged_by: proof.acknowledged?.actor ?? null,
      challenge: proof.challenge,
      confirm_challenge:
        status === 'ready' && state.enabled ? proof.confirm_challenge : null,
      eligible_actors: eligible,
      cancel_actors: cancellers
    };
    state.request = notice;
    if (row.status === 'pending')
      state.has_independent_proof = eligible.length > 0;
    return locked;
  }

  async getFirstState(
    profileId: string,
    requestingDevice?: string
  ): Promise<ApiE2eePqFirstState> {
    return this.db.executeNativeQueriesInTransaction(
      async (c) => (await this.readLocked(profileId, c, requestingDevice)).state
    );
  }

  async requestFirst(
    profileId: string,
    request: ApiE2eePqFirstRequest
  ): Promise<ApiE2eePqFirstState> {
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.pqWritesPerProfile,
      profileId
    );
    const { fields, intent } = await this.verifyFirst(profileId, request);
    return this.db.executeNativeQueriesInTransaction(async (connection) => {
      const { state, snapshot, row, enrolled } = await this.readLocked(
        profileId,
        connection
      );
      if (!isE2eePqEnrolmentEnabled()) throw conflict('enrolment_disabled');
      if (enrolled) throw conflict('enrolled');
      if (!state.enabled || !snapshot) throw conflict('enrolment_disabled');
      if (row?.status === 'pending') {
        if (
          row.id === intent.request_id &&
          row.request_json === JSON.stringify(request)
        )
          return state;
        throw conflict('request_pending');
      }
      const now = this.deps.now();
      if (
        row &&
        (now - Number(row.created_at) < 86400000 ||
          (await this.db.countPqRequestsSince(
            profileId,
            now - 30 * 86400000,
            connection
          )) >= 3)
      ) {
        throw conflict('request_limit');
      }
      if (
        snapshot.primary_wallet !== fields.wallet ||
        !snapshot.wallets.includes(fields.wallet)
      )
        throw conflict('primary_wallet_required');
      if (proofActors(snapshot, intent.device_key, now).length === 0)
        throw conflict('independent_proof_required');
      if (await this.db.getPqEnrolmentByNonce(fields.nonce, connection))
        throw e2eeErrors.badPqEnrolment('nonce_reused');
      await this.requireEnrolmentDevices(
        profileId,
        request.proposal.device_keys,
        fields.control_key_hash,
        connection,
        intent.device_key
      );
      if (
        (await this.db.getActivePqBackupId(profileId, connection)) !==
        intent.expected_backup_id
      )
        throw conflict('backup_changed');
      const at = this.deps.now();
      const problem = findE2eePqEnrolmentProblem(fields, Math.floor(at / 1000));
      if (problem) throw e2eeErrors.badPqEnrolment(problem);
      if (!isE2eePqEnrolmentEnabled()) throw conflict('enrolment_disabled');
      const receipt: Evidence = {
        challenge: this.deps.randomHex(32),
        confirm_challenge: null
      };
      try {
        await this.db.insertPqRequest(
          {
            id: intent.request_id,
            profile_id: profileId,
            request_json: JSON.stringify(request),
            snapshot_json: JSON.stringify(snapshot),
            created_at: at,
            ready_at: 0,
            expires_at: at + PQ_FIRST_EXPIRY_MS,
            status: 'pending',
            notice_json: JSON.stringify(receipt),
            objection_json: null,
            confirmed_at: null
          },
          connection
        );
      } catch (error) {
        if (isDuplicateKeyError(error)) throw conflict('request_used');
        throw error;
      }
      return (await this.readLocked(profileId, connection)).state;
    });
  }

  private async activate(
    profileId: string,
    row: Row,
    verifiedVia: 'eoa' | 'eip1271',
    connection: Conn
  ) {
    const request: ApiE2eePqFirstRequest = JSON.parse(row.request_json);
    const {
      enrolment: fields,
      device_keys,
      wallet_signature
    } = request.proposal;
    await this.requireEnrolmentDevices(
      profileId,
      device_keys,
      fields.control_key_hash,
      connection,
      request.device_key
    );
    const now = this.deps.now();
    if (now >= Number(row.expires_at) || now < Number(row.ready_at))
      throw conflict('request_not_ready');
    if (!isE2eePqEnrolmentEnabled()) throw conflict('enrolment_disabled');
    const inserted: E2eePqEnrolmentRow = {
      id: row.id,
      profile_id: profileId,
      wallet: fields.wallet,
      key_type: fields.key_type,
      root_key_hash: fields.root_key_hash,
      control_key_hash: fields.control_key_hash,
      previous_root_key_hash: fields.previous_root_key_hash,
      device_set: fields.device_set,
      nonce: fields.nonce,
      device_keys: sortE2eePqDeviceKeys(device_keys).join(','),
      issued_at_seconds: fields.issued_at,
      wallet_signature: wallet_signature.toLowerCase(),
      verified_via: verifiedVia,
      created_at: now,
      superseded_at: null,
      reset_of: null
    };
    try {
      await this.db.insertPqEnrolment(inserted, connection);
    } catch (error) {
      if (isDuplicateKeyError(error))
        throw e2eeErrors.badPqEnrolment('nonce_reused');
      throw error;
    }
    row.status = 'confirmed';
    row.confirmed_at = now;
  }

  async actOnFirst(
    profileId: string,
    input: Action
  ): Promise<ApiE2eePqFirstState> {
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.pqWritesPerProfile,
      profileId
    );
    const before = await this.db.executeNativeQueriesInTransaction((c) =>
      this.readLocked(profileId, c)
    );
    const { notice, row, action } = assertAction(before, input);
    await verifyE2eePqFirstIntent(
      profileId,
      notice,
      { ...input, action },
      this.deps.contractWalletVerifier
    );
    // Revalidate the original proposal at its persisted acceptance time, not
    // as a new 48-hour-old submission. The challenge has separate freshness.
    const verified =
      action === 'confirm'
        ? await this.verifyFirst(
            profileId,
            JSON.parse(row.request_json),
            Math.floor(Number(row.created_at) / 1000)
          )
        : null;
    const result = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const locked = await this.readLocked(profileId, connection);
        if (locked.row?.status !== 'pending') return null;
        const { row: current } = assertAction(locked, input);
        if (
          current.request_json !== row.request_json ||
          current.snapshot_json !== row.snapshot_json
        )
          throw conflict('request_changed');
        const proof = evidence(current);
        if (action === 'cancel') {
          current.status = 'cancelled';
          current.objection_json = JSON.stringify({
            ...input,
            at: this.deps.now()
          });
        } else if (action === 'acknowledge') {
          proof.acknowledged = input;
          current.ready_at = this.deps.now() + PQ_FIRST_WAIT_MS;
        } else {
          if (!verified || verified.enrolmentId !== current.id)
            throw conflict('request_changed');
          await this.activate(
            profileId,
            current,
            verified.verifiedVia,
            connection
          );
          proof.confirmed = input;
        }
        current.notice_json = JSON.stringify(proof);
        await this.db.updatePqRequest(current, connection);
        return (await this.readLocked(profileId, connection)).state;
      }
    );
    if (!result) throw conflict('request_not_pending');
    if (action === 'confirm') {
      await this.notifyChanged(profileId);
      await maybeRecordE2eePqCensus(this.deps);
    }
    return result;
  }
}
