import { decodeE2eeSuiteSet } from '@/e2ee/e2ee-suite-policy';
import { ApiE2eeBlob } from '@/api/generated/models/ApiE2eeBlob';
import {
  ApiE2eeDevice,
  ApiE2eeDeviceVerifiedViaEnum
} from '@/api/generated/models/ApiE2eeDevice';
import { ApiE2eeDevicePlatform } from '@/api/generated/models/ApiE2eeDevicePlatform';
import { ApiE2eeEligibilityReasonEnum } from '@/api/generated/models/ApiE2eeEligibility';
import { ApiE2eeEligibilityStatus } from '@/api/generated/models/ApiE2eeEligibilityStatus';
import { ApiE2eeGroup } from '@/api/generated/models/ApiE2eeGroup';
import { ApiE2eePqDeviceSummary } from '@/api/generated/models/ApiE2eePqDeviceSummary';
import {
  ApiE2eePqEnrolment,
  ApiE2eePqEnrolmentVerifiedViaEnum
} from '@/api/generated/models/ApiE2eePqEnrolment';
import { ApiE2eePqGrant } from '@/api/generated/models/ApiE2eePqGrant';
import { ApiE2eePqPreviousEnrolment } from '@/api/generated/models/ApiE2eePqPreviousEnrolment';
import { ApiE2eePqProfileDevice } from '@/api/generated/models/ApiE2eePqProfileDevice';
import {
  ApiE2eeLogItem,
  ApiE2eeLogItemKindEnum,
  ApiE2eeLogItemTypeEnum
} from '@/api/generated/models/ApiE2eeLogItem';
import {
  E2eeBlobRow,
  E2eeDeviceRow,
  E2eeGroupRow,
  E2eeLogMetaRow,
  E2eePqEnrolmentRow,
  E2eePqGrantRow,
  E2eeRosterRow
} from '@/e2ee/e2ee.db';
import { E2eeEntryKind } from '@/e2ee/e2ee-digests';
import { E2eeEligibilityStatus } from '@/e2ee/e2ee-policy';
import { DirectMessageRefusalReason } from '@/direct-messages/direct-message-admission';

const PLATFORMS: Record<string, ApiE2eeDevicePlatform> = {
  web: ApiE2eeDevicePlatform.Web,
  desktop: ApiE2eeDevicePlatform.Desktop,
  phone: ApiE2eeDevicePlatform.Phone
};

const STATUSES: Record<E2eeEligibilityStatus, ApiE2eeEligibilityStatus> = {
  [E2eeEligibilityStatus.OK]: ApiE2eeEligibilityStatus.Ok,
  [E2eeEligibilityStatus.POLICY]: ApiE2eeEligibilityStatus.Policy,
  [E2eeEligibilityStatus.BLOCKED]: ApiE2eeEligibilityStatus.Blocked,
  [E2eeEligibilityStatus.NO_DEVICES]: ApiE2eeEligibilityStatus.NoDevices
};

// Same values as DIRECT_MESSAGE_ADMISSION_ERROR_CODES (the legacy DM codes).
const REASONS: Record<
  DirectMessageRefusalReason,
  ApiE2eeEligibilityReasonEnum
> = {
  [DirectMessageRefusalReason.NOT_ACCEPTING]:
    ApiE2eeEligibilityReasonEnum.RecipientNotAccepting,
  [DirectMessageRefusalReason.PEOPLE_I_FOLLOW_ONLY]:
    ApiE2eeEligibilityReasonEnum.RecipientPeopleIFollowOnly,
  [DirectMessageRefusalReason.GROUP_MEMBERS_ONLY]:
    ApiE2eeEligibilityReasonEnum.RecipientGroupMembersOnly,
  [DirectMessageRefusalReason.SENDER_BLOCKED_RECIPIENT]:
    ApiE2eeEligibilityReasonEnum.SenderBlockedRecipient
};

/** The shared DM admission code behind a POLICY or BLOCKED status. */
export function toApiEligibilityReason(
  reason: DirectMessageRefusalReason
): ApiE2eeEligibilityReasonEnum {
  return REASONS[reason];
}

export function toApiEligibilityStatus(
  status: E2eeEligibilityStatus
): ApiE2eeEligibilityStatus {
  return STATUSES[status];
}

/**
 * The grant version and its signed suites: v2 rows carry their set; v1 rows
 * (and rows written before versions) the one suite they signed.
 */
function toApiGrantSuites(row: E2eeDeviceRow): {
  version: number;
  ciphersuites: number[];
} {
  const v2 = Number(row.grant_version ?? 1) === 2;
  return v2
    ? { version: 2, ciphersuites: decodeE2eeSuiteSet(row.ciphersuites) ?? [] }
    : { version: 1, ciphersuites: [Number(row.ciphersuite)] };
}

/**
 * A device record. `pq` is the server's post-quantum verdict (D258(b)): the
 * caller loads it in bulk (e2ee-pq-state.ts), so every listing costs one
 * grant query and no signature verification.
 */
export function toApiE2eeDevice(
  row: E2eeDeviceRow,
  pq: ApiE2eePqDeviceSummary | null
): ApiE2eeDevice {
  return {
    device_key: row.device_key,
    profile_id: row.profile_id,
    grant: {
      ...toApiGrantSuites(row),
      wallet: row.wallet,
      device_key: row.device_key,
      ciphersuite: Number(row.ciphersuite),
      issued_at: Number(row.issued_at_seconds),
      expires_at: Number(row.expires_at_seconds),
      origin: row.origin
    },
    grant_id: row.grant_id,
    wallet_signature: row.wallet_signature,
    verified_via:
      row.verified_via === 'eip1271'
        ? ApiE2eeDeviceVerifiedViaEnum.Eip1271
        : ApiE2eeDeviceVerifiedViaEnum.Eoa,
    label: row.label,
    platform: PLATFORMS[row.platform] ?? ApiE2eeDevicePlatform.Web,
    created_at: Number(row.created_at),
    last_seen_at: row.last_seen_at === null ? null : Number(row.last_seen_at),
    revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
    revocation:
      row.revoked_at !== null &&
      row.revoker_device_key !== null &&
      row.revocation_signed_at_seconds !== null &&
      row.revocation_signature !== null
        ? {
            revoker_device_key: row.revoker_device_key,
            revoked_at: Number(row.revocation_signed_at_seconds),
            signature: row.revocation_signature
          }
        : null,
    grant_message: row.grant_message ?? null,
    approval_public_key: row.pq_approval_public_key ?? null,
    pq
  };
}

/** Stored device keys ("a,b") back as a list. */
function parseDeviceKeyList(value: string): string[] {
  return value ? value.split(',') : [];
}

/** Historical replacements remain readable but need a proof-aware client.
 * No current writer can create one. Missing provenance is not permission. */
export function toE2eePqClaimBinding(
  row: Pick<E2eePqEnrolmentRow, 'reset_of'>
) {
  return { legacy_compatible: row.reset_of === null };
}

export function toApiE2eePqEnrolment(
  row: E2eePqEnrolmentRow
): ApiE2eePqEnrolment {
  return {
    id: row.id,
    profile_id: row.profile_id,
    wallet: row.wallet,
    key_type: Number(row.key_type),
    root_key_hash: row.root_key_hash,
    control_key_hash: row.control_key_hash,
    previous_root_key_hash: row.previous_root_key_hash,
    device_set: row.device_set,
    nonce: row.nonce,
    device_keys: parseDeviceKeyList(row.device_keys),
    issued_at: Number(row.issued_at_seconds),
    wallet_signature: row.wallet_signature,
    verified_via:
      row.verified_via === 'eip1271'
        ? ApiE2eePqEnrolmentVerifiedViaEnum.Eip1271
        : ApiE2eePqEnrolmentVerifiedViaEnum.Eoa,
    created_at: Number(row.created_at),
    reset_of: row.reset_of ?? null
  };
}

export function toApiE2eePqPreviousEnrolment(
  row: E2eePqEnrolmentRow
): ApiE2eePqPreviousEnrolment {
  return {
    id: row.id,
    root_key_hash: row.root_key_hash,
    created_at: Number(row.created_at),
    superseded_at: Number(row.superseded_at)
  };
}

export function toApiE2eePqGrant(row: E2eePqGrantRow): ApiE2eePqGrant {
  return {
    id: row.id,
    seq: Number(row.seq),
    profile_id: row.profile_id,
    enrolment_id: row.enrolment_id,
    device_key: row.device_key,
    approval_key_hash: row.approval_key_hash,
    ciphersuites: decodeE2eeSuiteSet(row.ciphersuites) ?? [],
    issued_at: Number(row.issued_at_seconds),
    expires_at: Number(row.expires_at_seconds),
    signer_key_hash: row.signer_key_hash,
    signer_public_key: row.signer_public_key,
    signature: row.signature,
    created_at: Number(row.created_at)
  };
}

export function toApiE2eePqProfileDevice(
  row: E2eeDeviceRow
): ApiE2eePqProfileDevice {
  return {
    device_key: row.device_key,
    created_at: Number(row.created_at),
    revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
    approval_public_key: row.pq_approval_public_key ?? null,
    approval_key_signature: row.pq_approval_key_signature ?? null
  };
}

export function toApiE2eeGroup(
  group: E2eeGroupRow,
  roster: readonly E2eeRosterRow[]
): ApiE2eeGroup {
  return {
    group: group.group_handle,
    epoch: Number(group.epoch),
    commit_key: group.commit_key,
    last_seq: Number(group.last_seq),
    created_at: Number(group.created_at),
    updated_at: Number(group.updated_at),
    roster: roster.map((row) => ({
      device_key: row.device_key,
      profile_id: row.profile_id,
      joined_epoch: Number(row.joined_epoch)
    }))
  };
}

function parseKeyList(value: string | null): string[] {
  if (!value) return [];
  const parsed = JSON.parse(value) as unknown;
  return Array.isArray(parsed)
    ? parsed.filter((it): it is string => typeof it === 'string')
    : [];
}

function toApiKind(kind: number | null): ApiE2eeLogItemKindEnum | null {
  if (kind === E2eeEntryKind.COMMIT) return ApiE2eeLogItemKindEnum.Commit;
  if (kind === E2eeEntryKind.PROPOSAL) return ApiE2eeLogItemKindEnum.Proposal;
  return null;
}

function rowKind(row: { kind: number | string | null }): number | null {
  return row.kind === null ? null : Number(row.kind);
}

export function toApiE2eeLogItem(
  row: E2eeLogMetaRow,
  dataBase64: string
): ApiE2eeLogItem {
  const isEntry = row.item_type === 'entry';
  return {
    seq: Number(row.seq),
    type: isEntry
      ? ApiE2eeLogItemTypeEnum.Entry
      : ApiE2eeLogItemTypeEnum.Message,
    epoch: Number(row.epoch),
    kind: isEntry ? toApiKind(rowKind(row)) : null,
    data: dataBase64,
    entry_hash: row.entry_hash,
    epoch_commitment: row.epoch_commitment,
    next_commit_key: row.next_commit_key,
    signature: row.signature,
    roster_add: parseKeyList(row.roster_add),
    roster_remove: parseKeyList(row.roster_remove),
    epoch_fp: row.epoch_fp,
    created_at: Number(row.created_at)
  };
}

export function toApiE2eeBlob(row: E2eeBlobRow): ApiE2eeBlob {
  return {
    blob_id: row.blob_id,
    group: row.group_handle,
    size: Number(row.size),
    chunk_count: Number(row.chunk_count),
    complete: !!row.complete,
    created_at: Number(row.created_at)
  };
}
