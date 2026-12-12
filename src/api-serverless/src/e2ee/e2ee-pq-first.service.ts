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
import { createHash } from 'node:crypto';
import type { E2eeContractWalletVerifier } from '@/e2ee/e2ee-grant';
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
  PQ_FIRST_RETRY_MS,
  PQ_FIRST_PERIOD_MS,
  PQ_FIRST_MAX_REQUESTS,
  PQ_FIRST_LIMITS,
  firstEnrolmentConflict as conflict,
  verifyE2eePqFirstIntent
} from '@/e2ee/e2ee-pq-first';
import { isE2eePqEnrolmentEnabled } from '@/e2ee/e2ee-pq-policy';
import type { ConnectionWrapper } from '@/sql-executor';

type Conn = ConnectionWrapper<unknown>;
type Row = { -readonly [K in keyof E2eePqRequestRow]: E2eePqRequestRow[K] };
type Snapshot = Omit<E2eePqRequestSnapshot, 'unrevoked_devices'> & {
  /** EOA-only witness set attested against the membership at request time. */
  eoa_witnesses?: string[];
};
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
  snapshot: E2eePqRequestSnapshot | null;
  enrolled: boolean;
  now: number;
}

function establishedPrimary(snapshot: Snapshot) {
  return (
    Number.isSafeInteger(snapshot.primary_history_ms) &&
    snapshot.primary_history_ms >= PQ_FIRST_WAIT_MS
  );
}

/** This age is established by the guarded writer at snapshot time. A wallet
 * cannot mature into the proof set during a pending request. Older snapshots
 * without a history bound cannot authorize a wallet action. */
function independentWallets(snapshot: Snapshot) {
  if (
    !Number.isSafeInteger(snapshot.wallet_history_ms) ||
    snapshot.wallet_history_ms < PQ_FIRST_WAIT_MS
  )
    return [];
  return snapshot.wallets.filter(
    (wallet) => wallet !== snapshot.primary_wallet
  );
}

function proofActors(
  snapshot: Snapshot,
  device: string | null,
  createdAt: number
) {
  if (!establishedPrimary(snapshot)) return [];
  return [
    ...independentWallets(snapshot).filter((w) =>
      snapshot.eoa_witnesses?.includes(w)
    ),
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
    if (
      action === 'acknowledge' &&
      locked.now + PQ_FIRST_WAIT_MS >= request.expires_at
    )
      throw conflict('acknowledgement_too_late');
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
  protected abstract notifyPending(profileId: string): Promise<void>;
  protected get db() {
    return this.deps.db;
  }

  private async charge(
    kind: keyof typeof PQ_FIRST_LIMITS,
    subjects: readonly string[],
    now?: number
  ) {
    const time = now ?? (await this.db.getPqRequestNow());
    const subject = createHash('sha256')
      .update(JSON.stringify(subjects))
      .digest('hex');
    await enforceE2eeRateLimit(
      { ...this.deps, now: () => time },
      PQ_FIRST_LIMITS[kind],
      subject
    );
  }

  /** An invalid signature can never charge the signer it claimed. RPC work
   * is bounded separately by authenticated caller, target and purpose. A
   * different caller cannot exhaust an original signer's cancel reserve. */
  private verifier(
    profileId: string,
    caller: string,
    purpose: string,
    now: number
  ): E2eeContractWalletVerifier {
    const wallet = this.deps.contractWalletVerifier;
    const codes = new Map<string, Promise<boolean>>();
    const reserve = (actor: string) =>
      this.charge('rpc', [profileId, caller, purpose, actor], now);
    return {
      hasCode: (actor) => {
        let result = codes.get(actor);
        if (!result) {
          result = reserve(actor).then(() => wallet.hasCode(actor));
          codes.set(actor, result);
        }
        return result;
      },
      isValidSignature: async (actor, digest, signature) => {
        await reserve(actor);
        return wallet.isValidSignature(actor, digest, signature);
      }
    };
  }

  /** Run outside the transaction. Only direct EOAs can attest independently.
   * Unknown contract state must never qualify a wallet. */
  private async walletWitnesses(
    snapshot: Snapshot,
    verifier: E2eeContractWalletVerifier
  ) {
    const candidates = independentWallets(snapshot);
    if (!establishedPrimary(snapshot) || !candidates.length) return [];
    try {
      if (await verifier.hasCode(snapshot.primary_wallet)) return [];
      const checked = await Promise.all(
        candidates.map(async (actor) =>
          (await verifier.hasCode(actor)) ? null : actor
        )
      );
      return checked.filter((actor): actor is string => actor !== null);
    } catch {
      return [];
    }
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
    const atSeconds = requestingDevice
      ? Math.floor((await this.db.getPqRequestNow(connection)) / 1000)
      : nowSeconds(this.deps);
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
    atSeconds: number = nowSeconds(this.deps),
    verifier: E2eeContractWalletVerifier = this.deps.contractWalletVerifier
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
      contractWalletVerifier: verifier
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
    at: number,
    verifier: E2eeContractWalletVerifier
  ) {
    const verified = await this.verifyEnrolment(
      profileId,
      request.proposal,
      at,
      verifier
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
      verifier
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
    // Match the identity mirror's lock order. The snapshot takes the
    // identity and membership locks before taking the profile lock.
    const snapshot = await this.db.getPqRequestSnapshot(profileId, connection);
    const enrolled = !!(await this.db.getCurrentPqEnrolment(
      profileId,
      connection
    ));
    const latest = await this.db.getLatestPqRequest(profileId, connection);
    const row: Row | null = latest ? { ...latest } : null;
    const now = await this.db.getPqRequestNow(connection);
    const state: ApiE2eePqFirstState = {
      version: 1,
      profile_id: profileId,
      enabled: !enrolled && !!snapshot && isE2eePqEnrolmentEnabled(),
      primary_wallet: snapshot?.primary_wallet ?? null,
      has_independent_proof:
        !!snapshot &&
        !!requestingDevice &&
        snapshot.device_keys.includes(requestingDevice) &&
        proofActors(snapshot, requestingDevice, now).length > 0,
      request: null
    };
    const locked = { state, row, snapshot, enrolled, now };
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
    // Keep the same registration for continuity and cancellation even after
    // grant expiry. Missing, revoked or rebound devices cannot qualify.
    const continuous = new Set(
      snapshot?.unrevoked_devices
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
    const independent = snapshot ? independentWallets(snapshot) : [];
    const witnesses = proofActors(
      original,
      intent.device_key,
      createdAt
    ).filter((actor) => independent.includes(actor) || continuous.has(actor));
    // Expiry suspends positive actions until a same-wallet renewal. It does
    // not invalidate a receipt signed while the device was active.
    const eligible = witnesses.filter(
      (actor) =>
        independent.includes(actor) || snapshot?.device_keys.includes(actor)
    );
    // Original members may cancel even if too recent to witness this
    // request. Witness age is fixed at proposal time.
    const cancellers = [
      ...original.wallets.filter((w) => snapshot?.wallets.includes(w)),
      ...Array.from(continuous)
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
        !establishedPrimary(original) ||
        !establishedPrimary(snapshot) ||
        !unchanged(original, snapshot) ||
        !original.device_keys.every((k) => continuous.has(k)) ||
        !request.proposal.device_keys.every((k) => continuous.has(k)) ||
        (proof.acknowledged && !witnesses.includes(proof.acknowledged.actor)) ||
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
    requestingDevice?: string,
    verifiedCaller = profileId
  ): Promise<ApiE2eePqFirstState> {
    await this.charge('read', [profileId, verifiedCaller]);
    const { state, row, snapshot, now } =
      await this.db.executeNativeQueriesInTransaction((c) =>
        this.readLocked(profileId, c, requestingDevice)
      );
    if (
      snapshot &&
      state.enabled &&
      !state.has_independent_proof &&
      row?.status !== 'pending'
    ) {
      state.has_independent_proof =
        (
          await this.walletWitnesses(
            snapshot,
            this.verifier(profileId, verifiedCaller, 'read', now)
          )
        ).length > 0;
    }
    return state;
  }

  async requestFirst(
    profileId: string,
    request: ApiE2eePqFirstRequest,
    verifiedCaller = profileId
  ): Promise<ApiE2eePqFirstState> {
    const before = await this.db.executeNativeQueriesInTransaction((c) =>
      this.readLocked(profileId, c)
    );
    if (!isE2eePqEnrolmentEnabled()) throw conflict('enrolment_disabled');
    if (before.enrolled) throw conflict('enrolled');
    const previous = before.snapshot;
    if (!previous) throw conflict('enrolment_disabled');
    if (!establishedPrimary(previous)) throw conflict('primary_too_recent');
    if (previous.primary_wallet !== request.proposal.enrolment.wallet)
      throw conflict('primary_wallet_required');
    const verifier = this.verifier(
      profileId,
      verifiedCaller,
      'request',
      before.now
    );
    const { fields, intent, verifiedVia } = await this.verifyFirst(
      profileId,
      request,
      Math.floor(before.now / 1000),
      verifier
    );
    await this.charge('signed', [profileId, fields.wallet], before.now);
    const witnesses =
      verifiedVia === 'eoa'
        ? await this.walletWitnesses(previous, verifier)
        : [];
    const result = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const { state, snapshot, row, enrolled, now } = await this.readLocked(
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
            return { state, created: false };
          throw conflict('request_pending');
        }
        if (!establishedPrimary(snapshot) || !unchanged(previous, snapshot))
          throw conflict('request_changed');
        // Persist only the original active roster, never the continuity view.
        const { unrevoked_devices: _, ...original } = snapshot;
        const recorded: Snapshot = { ...original, eoa_witnesses: witnesses };
        if (
          row &&
          (now - Number(row.created_at) < PQ_FIRST_RETRY_MS ||
            (await this.db.countPqRequestsSince(
              profileId,
              now - PQ_FIRST_PERIOD_MS,
              connection
            )) >= PQ_FIRST_MAX_REQUESTS)
        ) {
          throw conflict('request_limit');
        }
        if (
          snapshot.primary_wallet !== fields.wallet ||
          !snapshot.wallets.includes(fields.wallet)
        )
          throw conflict('primary_wallet_required');
        if (proofActors(recorded, intent.device_key, now).length === 0)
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
        const at = await this.db.getPqRequestNow(connection);
        const problem = findE2eePqEnrolmentProblem(
          fields,
          Math.floor(at / 1000)
        );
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
              snapshot_json: JSON.stringify(recorded),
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
        return {
          state: (await this.readLocked(profileId, connection)).state,
          created: true
        };
      }
    );
    if (result.created) await this.notifyPending(profileId);
    return result.state;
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
    const now = await this.db.getPqRequestNow(connection);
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
    input: Action,
    verifiedCaller = profileId
  ): Promise<ApiE2eePqFirstState> {
    const before = await this.db.executeNativeQueriesInTransaction((c) =>
      this.readLocked(profileId, c)
    );
    const { notice, row, action } = assertAction(before, input);
    const verifier = this.verifier(
      profileId,
      verifiedCaller,
      action,
      before.now
    );
    await verifyE2eePqFirstIntent(
      profileId,
      notice,
      { ...input, action },
      verifier
    );
    await this.charge(
      action === 'cancel' ? 'cancel' : 'signed',
      [profileId, input.actor],
      before.now
    );
    if (action !== 'cancel' && input.actor.length === 42) {
      let contractPrimary: boolean;
      try {
        contractPrimary = await verifier.hasCode(notice.primary_wallet);
      } catch {
        throw e2eeErrors.badPqEnrolment('contract_wallet_unavailable');
      }
      if (contractPrimary) throw conflict('independent_proof_required');
    }
    // Revalidate the original proposal at its persisted acceptance time, not
    // as a new 48-hour-old submission. The challenge has separate freshness.
    const verified =
      action === 'confirm'
        ? await this.verifyFirst(
            profileId,
            JSON.parse(row.request_json),
            Math.floor(Number(row.created_at) / 1000),
            verifier
          )
        : null;
    if (verified?.verifiedVia === 'eip1271' && input.actor.length === 42)
      throw conflict('independent_proof_required');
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
            at: locked.now
          });
        } else if (action === 'acknowledge') {
          proof.acknowledged = input;
          current.ready_at =
            (await this.db.getPqRequestNow(connection)) + PQ_FIRST_WAIT_MS;
          if (current.ready_at >= Number(current.expires_at))
            throw conflict('acknowledgement_too_late');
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
    if (action === 'acknowledge') await this.notifyPending(profileId);
    if (action === 'confirm') {
      await this.notifyChanged(profileId);
      await maybeRecordE2eePqCensus(this.deps);
    }
    return result;
  }
}
