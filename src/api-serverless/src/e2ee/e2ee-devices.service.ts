import { afterCommit } from '@/db/after-commit';
import {
  countsTowardDeviceLimit,
  E2eeServiceDeps,
  enforceE2eeRateLimit,
  filterByE2eeRateLimit,
  isActiveDevice,
  maybePruneE2ee,
  nowSeconds,
  requireOwnActiveDevice
} from '@/api/e2ee/e2ee-context';
import {
  toApiE2eeDevice,
  toApiEligibilityReason,
  toApiEligibilityStatus
} from '@/api/e2ee/e2ee.mappers';
import { maybeRecordE2eePqCensus } from '@/api/e2ee/e2ee-pq-metrics';
import {
  loadE2eePqClaimFacts,
  loadE2eePqDeviceStates,
  toApiE2eeDevicesWithPq,
  toApiE2eePqDeviceSummary
} from '@/api/e2ee/e2ee-pq-state';
import { ApiE2eeClaimedKeyPackage } from '@/api/generated/models/ApiE2eeClaimedKeyPackage';
import { ApiE2eeClaimKeyPackagesRequest } from '@/api/generated/models/ApiE2eeClaimKeyPackagesRequest';
import { ApiE2eeClaimKeyPackagesResponse } from '@/api/generated/models/ApiE2eeClaimKeyPackagesResponse';
import { ApiE2eeDevice } from '@/api/generated/models/ApiE2eeDevice';
import { ApiE2eeDeviceLookupRequest } from '@/api/generated/models/ApiE2eeDeviceLookupRequest';
import { ApiE2eeDeviceLookupResponse } from '@/api/generated/models/ApiE2eeDeviceLookupResponse';
import { ApiE2eeEligibilityRequest } from '@/api/generated/models/ApiE2eeEligibilityRequest';
import { ApiE2eeEligibilityResponse } from '@/api/generated/models/ApiE2eeEligibilityResponse';
import { ApiE2eeKeyPackageStatus } from '@/api/generated/models/ApiE2eeKeyPackageStatus';
import { ApiE2eeMe } from '@/api/generated/models/ApiE2eeMe';
import { ApiE2eeRegisterDeviceRequest } from '@/api/generated/models/ApiE2eeRegisterDeviceRequest';
import { ApiE2eeRegisterLoginGrantDeviceRequest } from '@/api/generated/models/ApiE2eeRegisterLoginGrantDeviceRequest';
import { ApiE2eeRevokeDeviceRequest } from '@/api/generated/models/ApiE2eeRevokeDeviceRequest';
import { ApiE2eeUploadKeyPackagesRequest } from '@/api/generated/models/ApiE2eeUploadKeyPackagesRequest';
import {
  E2EE_CIPHERSUITE,
  E2EE_DEVICE_LISTING_WINDOW_MS,
  E2EE_DEVICE_LIMIT_IDLE_WINDOW_MS,
  E2EE_MAX_ACTIVE_DEVICES,
  E2EE_MAX_DEVICE_GROUPS,
  E2EE_MAX_KEY_PACKAGE_BYTES,
  E2EE_MAX_KEY_PACKAGE_LIFETIME_SECONDS,
  E2EE_MAX_ONE_TIME_KEY_PACKAGES,
  E2EE_RATE_LIMITS,
  E2EE_REVOCATION_MAX_SKEW_SECONDS,
  isE2eeCiphersuite
} from '@/e2ee/e2ee.constants';
import {
  canE2eeDeviceJoin,
  e2eeDeviceSuites,
  encodeE2eeSuiteSet,
  isE2eeV1GrantAccepted
} from '@/e2ee/e2ee-suite-policy';
import {
  maybeRecordE2eeSuiteCensus,
  recordE2eeDeviceRegistration
} from '@/api/e2ee/e2ee-suite-metrics';
import {
  E2eeClaimedKeyPackageRow,
  E2eeDeviceRow,
  E2eeKeyPackageInsert
} from '@/e2ee/e2ee.db';
import { e2eeRevokeDigest, verifyE2eeEd25519 } from '@/e2ee/e2ee-digests';
import {
  decodeE2eeBase64,
  sanitizeE2eeDeviceLabel
} from '@/e2ee/e2ee-encoding';
import { e2eeErrors } from '@/e2ee/e2ee-errors';
import { readE2eeKeyPackageCiphersuite } from '@/e2ee/e2ee-key-package';
import { isE2eePqClaimable } from '@/e2ee/e2ee-pq';
import {
  currentE2eePqCutoffMs,
  isE2eePqEnrolmentEnabled
} from '@/e2ee/e2ee-pq-policy';
import {
  E2eeDeviceGrant,
  E2eeGrantVerifiedVia,
  findE2eeGrantProblem,
  normalizeE2eeDeviceGrant,
  verifyE2eeDeviceGrant
} from '@/e2ee/e2ee-grant';
import {
  decideE2eeEligibility,
  E2eeEligibilityStatus
} from '@/e2ee/e2ee-policy';
import {
  computeAppDeviceGrantId,
  isAppDeviceGrantMessage,
  parseAppDeviceGrantMessage,
  recoversToAppGrantWallet
} from '@/api/device-signing/app-device-grant';
import { computeDeviceGrantId } from '@/api/device-signing/device-grant-message';
import {
  checkGrantOrigin,
  GrantRegistrationRequest,
  toGrantRegistrationRecord
} from '@/api/device-signing/grant-origins';
import { parseSiweWebAuthMessage } from '@/api/wallet-signatures/siwe-wallet-auth';
import { Logger } from '@/logging';
import { ConnectionWrapper } from '@/sql-executor';
import { verifyMessage } from 'ethers';

const logger = Logger.get('E2EE_DEVICES');

const GRANT_ID_PATTERN = /^0x[0-9a-f]{64}$/;

/** A verified grant ready to be stored on a device row. */
interface VerifiedDeviceGrant {
  readonly grant: E2eeDeviceGrant;
  readonly grantId: string;
  readonly signature: string;
  readonly verifiedVia: E2eeGrantVerifiedVia;
  // The combined sign-in message, or null for an EIP-712 grant.
  readonly grantMessage: string | null;
}

function recoverMessageSigner(
  message: string,
  signature: string
): string | null {
  try {
    return verifyMessage(message, signature).toLowerCase();
  } catch {
    return null;
  }
}

/** The MLS device a stored grant also granted, re-read from what was signed. */
interface StoredGrantMlsDevice {
  readonly grant: E2eeDeviceGrant;
  readonly grantId: string;
  readonly verifiedVia: E2eeGrantVerifiedVia;
}

/** A combined SIWE sign-in grant (NC8). */
function readSignInGrantMlsDevice(
  message: string,
  signature: string
): StoredGrantMlsDevice | null {
  const parsed = parseSiweWebAuthMessage(message);
  if (!parsed?.mlsDeviceGrant) return null;
  const wallet = parsed.address.toLowerCase();
  const mls = parsed.mlsDeviceGrant;
  return {
    grant: {
      ...(mls.version === 2
        ? { version: 2 as const, ciphersuites: [...mls.ciphersuites] }
        : {}),
      wallet,
      device_key: mls.deviceKey,
      ciphersuite: mls.ciphersuite,
      issued_at: Math.floor(parsed.issuedAt.getTime() / 1000),
      expires_at: parsed.mlsDeviceGrant.expiresAtSeconds,
      origin: parsed.domain
    },
    grantId: computeDeviceGrantId(message),
    // The login verified it; an EOA recovers, anything else was EIP-1271.
    verifiedVia:
      recoverMessageSigner(message, signature) === wallet ? 'eoa' : 'eip1271'
  };
}

/** An app device grant (EIP-712) registered with an encrypted-messages key. */
function readAppGrantMlsDevice(
  message: string,
  signature: string
): StoredGrantMlsDevice | null {
  const parsed = parseAppDeviceGrantMessage(message);
  const mlsDeviceKey = parsed?.grant.mls_device_key ?? null;
  const ciphersuite = parsed?.grant.ciphersuite ?? null;
  if (!parsed || mlsDeviceKey === null || ciphersuite === null) {
    return null;
  }
  const { grant } = parsed;
  return {
    grant: {
      ...(grant.version === 2
        ? { version: 2 as const, ciphersuites: [...(grant.ciphersuites ?? [])] }
        : {}),
      wallet: grant.wallet,
      device_key: mlsDeviceKey,
      ciphersuite,
      issued_at: grant.issued_at,
      expires_at: grant.expires_at,
      origin: grant.origin
    },
    grantId: computeAppDeviceGrantId(parsed.message),
    // Registration verified it; an EOA recovers, anything else was EIP-1271.
    verifiedVia: recoversToAppGrantWallet(parsed.message, signature)
      ? 'eoa'
      : 'eip1271'
  };
}

export class E2eeDevicesService {
  constructor(private readonly deps: E2eeServiceDeps) {}

  private get db() {
    return this.deps.db;
  }

  async getMe(callerProfileId: string): Promise<ApiE2eeMe> {
    const { devices, statuses, apiDevices, enrolment, enabled, pending } =
      await this.db.executeNativeQueriesInTransaction(
        async (connection) => {
          const devices = await this.db.getListableDevicesOfProfile(
            callerProfileId,
            this.deps.now(),
            E2EE_DEVICE_LISTING_WINDOW_MS,
            connection
          );
          const atSeconds = nowSeconds(this.deps);
          const keys = devices
            .filter((device) => isActiveDevice(device, atSeconds))
            .map((device) => device.device_key);
          const statuses = await this.getKeyPackageStatuses(keys, connection);
          const enrolment = await this.db.getCurrentPqEnrolment(
            callerProfileId,
            connection
          );
          const apiDevices = await toApiE2eeDevicesWithPq(
            this.db,
            devices,
            this.deps.now(),
            connection
          );
          const enabled =
            !enrolment &&
            isE2eePqEnrolmentEnabled() &&
            (await this.db.hasPqRequestGuards(connection));
          // A pause must not hide the owner's notice or objection path.
          const pending =
            !enrolment &&
            (await this.db.hasPendingPqRequest(callerProfileId, connection));
          return { devices, statuses, apiDevices, enrolment, enabled, pending };
        },
        { isolationLevel: 'REPEATABLE READ' }
      );
    const nowMs = this.deps.now();
    return {
      profile_id: callerProfileId,
      devices: apiDevices.map((device, index) => ({
        ...device,
        counts_toward_limit: countsTowardDeviceLimit(devices[index], nowMs)
      })),
      key_packages: statuses,
      max_devices: E2EE_MAX_ACTIVE_DEVICES,
      attachments_enabled: this.deps.attachmentsEnabled(),
      pq_cutoff_at: currentE2eePqCutoffMs(),
      pq_enrolment_id: enrolment?.id ?? null,
      pq_enrolment_enabled: false,
      pq_first_enrolment_version: 1,
      pq_first_enrolment_enabled: enabled,
      pq_first_enrolment_pending: pending
    };
  }

  /** Device records with the post-quantum verdict (one grant query). */
  private toApiDevices(rows: E2eeDeviceRow[]): Promise<ApiE2eeDevice[]> {
    return toApiE2eeDevicesWithPq(this.db, rows, this.deps.now());
  }

  private async toApiDevice(row: E2eeDeviceRow): Promise<ApiE2eeDevice> {
    const [device] = await this.toApiDevices([row]);
    return device;
  }

  private async getKeyPackageStatuses(
    deviceKeys: string[],
    connection?: ConnectionWrapper<unknown>
  ): Promise<ApiE2eeKeyPackageStatus[]> {
    const rows = await this.db.getKeyPackageStatuses(
      deviceKeys,
      nowSeconds(this.deps),
      connection
    );
    const byDevice = new Map(rows.map((row) => [row.device_key, row]));
    return deviceKeys.map((deviceKey) => {
      const row = byDevice.get(deviceKey);
      return {
        device_key: deviceKey,
        one_time_available: Number(row?.one_time_available ?? 0),
        last_resort_expires_at:
          row?.last_resort_expires_at === null ||
          row?.last_resort_expires_at === undefined
            ? null
            : Number(row.last_resort_expires_at)
      };
    });
  }

  async acknowledgeDeviceNotice(
    callerProfileId: string,
    deviceKey: string
  ): Promise<void> {
    await this.db.executeNativeQueriesInTransaction(async (connection) => {
      const device = await this.db.lockDevice(deviceKey, connection);
      if (
        device?.profile_id !== callerProfileId ||
        !isActiveDevice(device, nowSeconds(this.deps)) ||
        device.grant_message !== null
      ) {
        throw e2eeErrors.notYourDevice();
      }
      if (device.notice_pending) {
        await this.db.acknowledgeDeviceNotice(deviceKey, connection);
      }
    });
  }

  async renameDevice(
    callerProfileId: string,
    deviceKey: string,
    label: string
  ): Promise<ApiE2eeDevice> {
    const renamed = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const device = await this.db.lockDevice(deviceKey, connection);
        if (
          device?.profile_id !== callerProfileId ||
          device.revoked_at !== null
        ) {
          throw e2eeErrors.notYourDevice();
        }
        await this.db.renameDevice(
          callerProfileId,
          deviceKey,
          label,
          connection
        );
        return { ...device, label };
      }
    );
    return this.toApiDevice(renamed);
  }

  async getDevice(deviceKey: string): Promise<ApiE2eeDevice> {
    const device = await this.db.getDevice(deviceKey);
    if (!device) throw e2eeErrors.notFound('Device');
    return this.toApiDevice(device);
  }

  /**
   * Suite-compatible records for discovery and verification. Includes
   * recent historical and pending devices. Claims and roster additions
   * separately enforce current activity and post-quantum approval.
   */
  async getProfileDevices(
    profileId: string,
    ciphersuite: number = E2EE_CIPHERSUITE
  ): Promise<ApiE2eeDevice[]> {
    const devices = await this.db.getListableDevicesOfProfile(
      profileId,
      this.deps.now(),
      E2EE_DEVICE_LISTING_WINDOW_MS
    );
    const now = this.deps.now();
    return this.toApiDevices(
      devices.filter((device) => canE2eeDeviceJoin(device, ciphersuite, now))
    );
  }

  /**
   * Bulk form of the device reads, for verifying a group's leaves at once.
   * Devices found by profile are limited to those that can join groups of
   * the request's suite (default 0x004F); devices named by key are returned
   * whatever their suite, since a client asks for the leaves it already has.
   */
  async lookupDevices(
    request: ApiE2eeDeviceLookupRequest
  ): Promise<ApiE2eeDeviceLookupResponse> {
    const ciphersuite = request.ciphersuite ?? E2EE_CIPHERSUITE;
    const [listable, byKey] = await Promise.all([
      this.db.getListableDevicesOfProfiles(
        Array.from(new Set(request.profile_ids ?? [])),
        this.deps.now(),
        E2EE_DEVICE_LISTING_WINDOW_MS
      ),
      this.db.getDevices(Array.from(new Set(request.device_keys ?? [])))
    ]);
    const now = this.deps.now();
    const byProfile = listable.filter((device) =>
      canE2eeDeviceJoin(device, ciphersuite, now)
    );
    const seen = new Set<string>();
    const devices = [...byProfile, ...byKey].filter((device) => {
      if (seen.has(device.device_key)) return false;
      seen.add(device.device_key);
      return true;
    });
    return { devices: await this.toApiDevices(devices) };
  }

  private async verifyRegistration(
    callerProfileId: string,
    request: ApiE2eeRegisterDeviceRequest,
    registration: GrantRegistrationRequest | null
  ) {
    const grant = normalizeE2eeDeviceGrant({
      ...request.grant
    } as E2eeDeviceGrant);
    this.requireUsableSuites(grant);
    const signature = request.wallet_signature.toLowerCase();
    const verification = await verifyE2eeDeviceGrant({
      grant,
      signature,
      nowSeconds: nowSeconds(this.deps),
      contractWalletVerifier: this.deps.contractWalletVerifier
    });
    if (!verification.ok) throw e2eeErrors.badGrant(verification.reason);
    await this.requireWalletOfCaller(callerProfileId, grant.wallet);
    const originCheck = checkGrantOrigin({
      route: 'e2ee_devices',
      origin: grant.origin,
      grantId: verification.grantId,
      request: registration
    });
    if (originCheck.refused) throw e2eeErrors.badGrant('unrecognized_origin');
    return {
      grant,
      grantId: verification.grantId,
      signature,
      verifiedVia: verification.verifiedVia,
      grantMessage: null
    };
  }

  /**
   * D172: a new registration must name a suite the server accepts now. v1
   * grants (0x004F) only while the transition window is open; after it a
   * v2 set must name 0x004E. Covers all three grant forms (both
   * registration paths call this).
   */
  private requireUsableSuites(grant: E2eeDeviceGrant): void {
    const now = this.deps.now();
    if (grant.version !== 2) {
      if (!isE2eeV1GrantAccepted(now)) {
        throw e2eeErrors.badGrant('grant_version');
      }
      return;
    }
    const suites = e2eeDeviceSuites(
      {
        grant_version: 2,
        ciphersuite: grant.ciphersuite,
        ciphersuites: grant.ciphersuites ?? []
      },
      now
    );
    if (!suites.length) throw e2eeErrors.badGrant('ciphersuites');
  }

  private async requireWalletOfCaller(
    callerProfileId: string,
    wallet: string
  ): Promise<void> {
    const walletProfileId = await this.deps.resolveWalletProfileId(wallet);
    if (walletProfileId !== callerProfileId) {
      throw e2eeErrors.badGrant('wallet_not_in_profile');
    }
  }

  /**
   * NC8: the MLS half of a combined sign-in grant this server stored when
   * the login signature verified (EOA or EIP-1271) and its nonce was
   * consumed. The grant is re-read from the signed message, never trusted
   * from the request, and must still be unrevoked and unexpired.
   */
  private async verifyLoginGrantRegistration(
    callerProfileId: string,
    request: ApiE2eeRegisterLoginGrantDeviceRequest
  ): Promise<VerifiedDeviceGrant> {
    const grantId = request.grant_id.toLowerCase();
    const stored = GRANT_ID_PATTERN.test(grantId)
      ? await this.deps.loginGrants.findGrant(grantId)
      : null;
    if (!stored) throw e2eeErrors.badGrant('login_grant_not_found');
    const wallet = stored.wallet.toLowerCase();
    await this.requireWalletOfCaller(callerProfileId, wallet);
    if (stored.revoked_at !== null) {
      throw e2eeErrors.badGrant('login_grant_revoked');
    }
    const signature = stored.wallet_signature.toLowerCase();
    const read = isAppDeviceGrantMessage(stored.message)
      ? readAppGrantMlsDevice(stored.message, signature)
      : readSignInGrantMlsDevice(stored.message, signature);
    if (read?.grantId !== grantId || read.grant.wallet !== wallet) {
      throw e2eeErrors.badGrant('login_grant_without_e2ee');
    }
    const problem = findE2eeGrantProblem(read.grant, nowSeconds(this.deps));
    if (problem) throw e2eeErrors.badGrant(problem);
    this.requireUsableSuites(read.grant);
    return {
      grant: read.grant,
      grantId,
      signature,
      verifiedVia: read.verifiedVia,
      grantMessage: stored.message
    };
  }

  async registerDevice(
    callerProfileId: string,
    request: ApiE2eeRegisterDeviceRequest,
    registration: GrantRegistrationRequest | null = null
  ): Promise<ApiE2eeDevice> {
    const verified = await this.verifyRegistration(
      callerProfileId,
      request,
      registration
    );
    return this.storeDevice(callerProfileId, verified, request, registration);
  }

  /**
   * NC8: registration through a combined sign-in grant, no new signature.
   * The stored grant's origin was checked when it was stored.
   */
  async registerLoginGrantDevice(
    callerProfileId: string,
    request: ApiE2eeRegisterLoginGrantDeviceRequest,
    registration: GrantRegistrationRequest | null = null
  ): Promise<ApiE2eeDevice> {
    const verified = await this.verifyLoginGrantRegistration(
      callerProfileId,
      request
    );
    return this.storeDevice(callerProfileId, verified, request, registration);
  }

  private async storeDevice(
    callerProfileId: string,
    verified: VerifiedDeviceGrant,
    request: { readonly label?: string; readonly platform: unknown },
    registration: GrantRegistrationRequest | null
  ): Promise<ApiE2eeDevice> {
    const { grant } = verified;
    const now = this.deps.now();
    const atSeconds = nowSeconds(this.deps);
    const grantVersion = grant.version === 2 ? 2 : 1;
    const fields = {
      device_key: grant.device_key,
      wallet: grant.wallet,
      ciphersuite: grant.ciphersuite,
      grant_version: grantVersion,
      ciphersuites:
        grantVersion === 2
          ? encodeE2eeSuiteSet(grant.ciphersuites ?? [])
          : null,
      issued_at_seconds: grant.issued_at,
      expires_at_seconds: grant.expires_at,
      origin: grant.origin,
      grant_id: verified.grantId,
      wallet_signature: verified.signature,
      verified_via: verified.verifiedVia,
      grant_message: verified.grantMessage,
      label: sanitizeE2eeDeviceLabel(request.label),
      platform: String(request.platform),
      updated_at: now,
      ...toGrantRegistrationRecord(registration)
    };
    const device = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        // Lock order: the sign-in grant row, the profile, then device rows.
        // A wallet session's revocation of that grant holds the grant row
        // when it locks the profile and the device (revokeDeviceOfLoginGrant).
        if (
          verified.grantMessage !== null &&
          !(await this.db.lockUnrevokedLoginGrant(verified.grantId, connection))
        ) {
          throw e2eeErrors.badGrant('login_grant_revoked');
        }
        await this.db.lockProfile(callerProfileId, connection);
        const existing = await this.db.lockDevice(grant.device_key, connection);
        if (
          existing &&
          (existing.profile_id !== callerProfileId ||
            existing.revoked_at !== null)
        ) {
          throw e2eeErrors.deviceExists();
        }
        // A renewal keeps its slot only within its grant version: renewing
        // a v1 key with a v2 grant moves it to the v2 count, so it counts.
        const keepsSlot =
          existing !== null &&
          isActiveDevice(existing, atSeconds) &&
          Number(existing.grant_version ?? 1) === grantVersion;
        // Counted per grant version: while v1 grants are honoured, a profile
        // at the limit can still enroll its devices on v2 before the old
        // devices expire or are revoked. Only devices seen recently count, so
        // devices that are no longer used (cleared browser data, a lost
        // phone) do not keep a profile at the limit until they expire.
        if (
          !keepsSlot &&
          (await this.db.countActiveDevices(
            callerProfileId,
            atSeconds,
            connection,
            grantVersion,
            now - E2EE_DEVICE_LIMIT_IDLE_WINDOW_MS
          )) >= E2EE_MAX_ACTIVE_DEVICES
        ) {
          throw e2eeErrors.deviceLimit(E2EE_MAX_ACTIVE_DEVICES);
        }
        if (existing) {
          await this.db.renewDevice(fields, connection);
        } else {
          await this.db.insertDevice(
            {
              ...fields,
              profile_id: callerProfileId,
              created_at: now,
              last_seen_at: now,
              revoked_at: null,
              revoker_device_key: null,
              revocation_signed_at_seconds: null,
              revocation_signature: null
            },
            connection
          );
        }
        return (await this.db.getDevice(grant.device_key, connection))!;
      }
    );
    const recipients = await this.db.getProfilesSharingRosters(
      { profileId: callerProfileId },
      E2EE_MAX_DEVICE_GROUPS
    );
    await this.deps.events.deviceAdded([callerProfileId, ...recipients], {
      profile_id: callerProfileId,
      device_key: device.device_key
    });
    recordE2eeDeviceRegistration({
      grantVersion,
      via: verified.grantMessage === null ? 'grant' : 'login_grant'
    });
    await maybePruneE2ee(this.deps);
    await maybeRecordE2eeSuiteCensus(this.deps);
    await maybeRecordE2eePqCensus(this.deps);
    return this.toApiDevice(device);
  }

  private async requireRevoker(
    callerProfileId: string,
    target: E2eeDeviceRow,
    revokerDeviceKey: string
  ): Promise<void> {
    if (revokerDeviceKey === target.device_key) return;
    const revoker = await this.db.getDevice(revokerDeviceKey);
    if (
      revoker?.profile_id !== callerProfileId ||
      !isActiveDevice(revoker, nowSeconds(this.deps))
    ) {
      throw e2eeErrors.notYourDevice();
    }
  }

  /**
   * D258(b) v1.2 10.4, under the profile lock: while the profile has a
   * current post-quantum enrolment, a target approved under it is revoked
   * only by itself or by another active device approved under it. A wallet
   * session's sign-in grant revocation (revokeDeviceOfLoginGrant) is not
   * affected.
   */
  private async requirePqRevoker(
    target: E2eeDeviceRow,
    revokerDeviceKey: string,
    nowMs: number,
    connection: ConnectionWrapper<unknown>
  ): Promise<void> {
    if (revokerDeviceKey === target.device_key) return;
    const enrolment = await this.db.getCurrentPqEnrolment(
      target.profile_id,
      connection
    );
    if (!enrolment) return;
    const revoker = await this.db.getDevice(revokerDeviceKey, connection);
    const states = await loadE2eePqDeviceStates(
      this.db,
      revoker ? [target, revoker] : [target],
      nowMs,
      connection
    );
    if (!states.get(target.device_key)?.approved) return;
    if (
      revoker?.profile_id === target.profile_id &&
      isActiveDevice(revoker, Math.floor(nowMs / 1000)) &&
      states.get(revoker.device_key)?.approved
    ) {
      return;
    }
    throw e2eeErrors.revokerNotApproved();
  }

  /**
   * D258(b) v1.2 10.3: a revocation's revoked_at, under the profile lock:
   * the time read after the lock, but never at or before the profile's latest
   * post-quantum grant (another API instance's clock may be ahead), so no
   * stored grant is ever signed by a key revoked before it.
   */
  private async revocationTime(
    profileId: string,
    nowMs: number,
    connection: ConnectionWrapper<unknown>
  ): Promise<number> {
    const latest = await this.db.getLatestPqGrantCreatedAt(
      profileId,
      connection
    );
    return latest === null ? nowMs : Math.max(nowMs, latest + 1);
  }

  async revokeDevice(
    callerProfileId: string,
    deviceKey: string,
    request: ApiE2eeRevokeDeviceRequest
  ): Promise<ApiE2eeDevice> {
    const target = await this.db.getDevice(deviceKey);
    if (!target) throw e2eeErrors.notFound('Device');
    if (target.profile_id !== callerProfileId) {
      throw e2eeErrors.notYourDevice();
    }
    if (target.revocation_signature !== null) {
      // Idempotent; also completes a sign-in grant revocation that failed.
      if (target.grant_message !== null) {
        await this.revokeLoginGrantOf(target, this.deps.now());
      }
      return this.toApiDevice(target);
    }
    // A device revoked by its sign-in grant (no signature yet) still takes a
    // signed revocation, so members can verify it; it stays revoked.
    if (
      Math.abs(request.revoked_at - nowSeconds(this.deps)) >
      E2EE_REVOCATION_MAX_SKEW_SECONDS
    ) {
      throw e2eeErrors.badRequest(
        'revoked_at must be within 10 minutes of the server time'
      );
    }
    await this.requireRevoker(
      callerProfileId,
      target,
      request.revoker_device_key
    );
    const digest = e2eeRevokeDigest({
      targetDeviceKey: deviceKey,
      revokerDeviceKey: request.revoker_device_key,
      revokedAtSeconds: request.revoked_at
    });
    if (
      !verifyE2eeEd25519(request.revoker_device_key, digest, request.signature)
    ) {
      throw e2eeErrors.badSignature('revocation');
    }
    const recipients = await this.db.getProfilesSharingRosters(
      { deviceKey },
      E2EE_MAX_DEVICE_GROUPS
    );
    const { revoked, now } = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        // The lock order of post-quantum grants: the profile, then device
        // rows, so a grant and a revocation of the profile never interleave.
        await this.db.lockProfile(callerProfileId, connection);
        const locked = await this.db.lockDevice(deviceKey, connection);
        const lockedAt = this.deps.now();
        if (locked?.revocation_signature === null) {
          await this.requirePqRevoker(
            locked,
            request.revoker_device_key,
            lockedAt,
            connection
          );
          // The signature covers the device-chosen request.revoked_at
          // (seconds), stored as revocation_signed_at_seconds; revoked_at
          // is the server's time and may move past the latest grant.
          await this.db.markDeviceRevoked(
            {
              deviceKey,
              effectiveAtMs: lockedAt,
              revokedAtMs: await this.revocationTime(
                callerProfileId,
                lockedAt,
                connection
              ),
              revokerDeviceKey: request.revoker_device_key,
              signedAtSeconds: request.revoked_at,
              signature: request.signature
            },
            connection
          );
          if (locked.revoked_at === null) {
            await this.stopDelivery(deviceKey, lockedAt, connection);
          }
        }
        return {
          revoked: (await this.db.getDevice(deviceKey, connection))!,
          now: lockedAt
        };
      }
    );
    await this.deps.events.deviceRevoked([callerProfileId, ...recipients], {
      profile_id: callerProfileId,
      device_key: deviceKey
    });
    if (target.grant_message !== null) {
      await this.revokeLoginGrantOf(target, now);
    }
    await maybePruneE2ee(this.deps);
    return this.toApiDevice(revoked);
  }

  private async stopDelivery(
    deviceKey: string,
    now: number,
    connection: ConnectionWrapper<unknown>
  ): Promise<void> {
    await this.db.removeDeviceFromAllRosters(deviceKey, now, connection);
    await this.db.deleteKeyPackagesOfDevice(deviceKey, connection);
    await this.db.deleteWelcomeDeliveriesOfDevice(deviceKey, connection);
  }

  /**
   * A device enrolled by a combined sign-in grant was revoked: the same grant
   * also stops signing drops (one grant, one revocation). Best effort.
   */
  private async revokeLoginGrantOf(
    device: E2eeDeviceRow,
    now: number
  ): Promise<void> {
    try {
      await this.deps.loginGrants.revokeGrant(device.grant_id, now);
    } catch (error) {
      logger.error(
        `Failed to revoke the sign-in grant of E2EE device ${device.device_key}`,
        error
      );
    }
  }

  /**
   * The wallet's session revoked a combined sign-in grant (DN1 device list):
   * the encrypted-messages device it enrolled is revoked too. 6529.io stops
   * delivery at once; the record carries no device signature, so other
   * members see an unverified revocation (D109 2.4) until the device's own
   * signed revocation or expiry. Idempotent.
   */
  async revokeDeviceOfLoginGrant(
    grantId: string,
    connection?: ConnectionWrapper<unknown>
  ): Promise<void> {
    if (!connection) {
      return this.db.executeNativeQueriesInTransaction((tx) =>
        this.revokeDeviceOfLoginGrant(grantId, tx)
      );
    }
    const device = await this.db.getUnrevokedDeviceOfLoginGrant(
      grantId,
      connection
    );
    if (!device) return;
    const deviceKey = device.device_key;
    // The caller holds the sign-in grant row; then the profile and the
    // device, as registrations and post-quantum grants lock them.
    await this.db.lockProfile(device.profile_id, connection);
    const locked = await this.db.lockDevice(deviceKey, connection);
    if (
      locked?.revoked_at !== null ||
      locked.grant_id !== grantId ||
      locked.grant_message === null
    ) {
      return;
    }
    const recipients = await this.db.getProfilesSharingRosters(
      { deviceKey },
      E2EE_MAX_DEVICE_GROUPS,
      connection
    );
    const now = this.deps.now();
    await this.db.markDeviceRevokedByGrant(
      {
        deviceKey,
        effectiveAtMs: now,
        revokedAtMs: await this.revocationTime(
          locked.profile_id,
          now,
          connection
        )
      },
      connection
    );
    await this.stopDelivery(deviceKey, now, connection);
    await afterCommit(connection, () =>
      this.deps.events.deviceRevoked([locked.profile_id, ...recipients], {
        profile_id: locked.profile_id,
        device_key: deviceKey
      })
    );
  }

  /** The upload's rows, each with the suite its KeyPackage bytes name. */
  private decodeKeyPackages(
    deviceKey: string,
    request: ApiE2eeUploadKeyPackagesRequest
  ): (E2eeKeyPackageInsert & { readonly ciphersuite: number })[] {
    const atSeconds = nowSeconds(this.deps);
    const now = this.deps.now();
    const rows = request.key_packages.map((keyPackage, index) => {
      const data = decodeE2eeBase64(
        keyPackage.data,
        `key_packages[${index}].data`,
        E2EE_MAX_KEY_PACKAGE_BYTES
      );
      if (!data.length) {
        throw e2eeErrors.badRequest(`key_packages[${index}].data is empty`);
      }
      // Only the version and suite are read; the KeyPackage stays opaque to
      // the server (clients validate it fully with OpenMLS before use).
      const ciphersuite = readE2eeKeyPackageCiphersuite(data);
      if (!isE2eeCiphersuite(ciphersuite)) {
        throw e2eeErrors.badRequest(
          `key_packages[${index}].data is not an MLS 1.0 KeyPackage of an accepted ciphersuite`
        );
      }
      if (
        keyPackage.expires_at <= atSeconds ||
        keyPackage.expires_at >
          atSeconds + E2EE_MAX_KEY_PACKAGE_LIFETIME_SECONDS
      ) {
        throw e2eeErrors.badRequest(
          `key_packages[${index}].expires_at must be in the next 91 days`
        );
      }
      return {
        device_key: deviceKey,
        data,
        last_resort: !!keyPackage.last_resort,
        expires_at_seconds: keyPackage.expires_at,
        created_at: now,
        ciphersuite
      };
    });
    const lastResortSuites = rows
      .filter((row) => row.last_resort)
      .map((row) => row.ciphersuite);
    if (new Set(lastResortSuites).size !== lastResortSuites.length) {
      throw e2eeErrors.badRequest(
        'At most one last-resort KeyPackage per ciphersuite'
      );
    }
    return rows;
  }

  async uploadKeyPackages(
    callerProfileId: string,
    deviceKey: string,
    request: ApiE2eeUploadKeyPackagesRequest
  ): Promise<ApiE2eeKeyPackageStatus> {
    await requireOwnActiveDevice(this.deps, callerProfileId, deviceKey);
    const rows = this.decodeKeyPackages(deviceKey, request);
    const atSeconds = nowSeconds(this.deps);
    await this.db.executeNativeQueriesInTransaction(async (connection) => {
      const device = await this.db.lockDevice(deviceKey, connection);
      if (!device || !isActiveDevice(device, atSeconds)) {
        throw e2eeErrors.notYourDevice();
      }
      // A KeyPackage serves only groups of a suite its device may use.
      const suites = e2eeDeviceSuites(device, this.deps.now());
      const foreign = rows.find((row) => !suites.includes(row.ciphersuite));
      if (foreign) {
        throw e2eeErrors.badRequest(
          `KeyPackage ciphersuite ${foreign.ciphersuite} is not one this device may use (${suites.join(', ') || 'none'})`
        );
      }
      await this.db.deleteExpiredKeyPackagesOfDevice(
        deviceKey,
        atSeconds,
        connection
      );
      if (request.replace_one_time === true) {
        // An updated client replaces the pool its older version made.
        await this.db.deleteOneTimeKeyPackages(
          deviceKey,
          rows.map((row) => row.ciphersuite),
          connection
        );
      }
      const existing = await this.db.countOneTimeKeyPackages(
        deviceKey,
        atSeconds,
        connection
      );
      const added = rows.filter((row) => !row.last_resort).length;
      if (existing + added > E2EE_MAX_ONE_TIME_KEY_PACKAGES) {
        throw e2eeErrors.keyPackageLimit(E2EE_MAX_ONE_TIME_KEY_PACKAGES);
      }
      for (const row of rows.filter((item) => item.last_resort)) {
        await this.db.deleteLastResortKeyPackages(
          deviceKey,
          row.ciphersuite,
          connection
        );
      }
      await this.db.insertKeyPackages(rows, connection);
    });
    await maybePruneE2ee(this.deps);
    await maybeRecordE2eeSuiteCensus(this.deps);
    await maybeRecordE2eePqCensus(this.deps);
    const [status] = await this.getKeyPackageStatuses([deviceKey]);
    return status;
  }

  /** Profiles sharing the group's roster with the claimer device bypass policy. */
  private async getBypassProfiles(
    group: string | undefined,
    claimerDeviceKey: string
  ): Promise<Set<string>> {
    if (!group) return new Set();
    const roster = await this.db.getCurrentRoster(group);
    if (!roster.some((row) => row.device_key === claimerDeviceKey)) {
      return new Set();
    }
    return new Set(roster.map((row) => row.profile_id));
  }

  /**
   * Shared DM admission (blocks, DM policy, group membership) for every
   * profile outside `bypass`, then each profile's active devices able to
   * join `ciphersuite` (D172). Profiles that already share the group with
   * the claimer device bypass admission.
   */
  private async evaluate(
    callerProfileId: string,
    profileIds: string[],
    bypass: Set<string>,
    ciphersuite: number
  ) {
    const [admissions, suiteCounts] = await Promise.all([
      this.deps.admission.evaluate(
        callerProfileId,
        profileIds.filter((profileId) => !bypass.has(profileId))
      ),
      this.db.getActiveDeviceSuiteCounts(profileIds, nowSeconds(this.deps))
    ]);
    const now = this.deps.now();
    const deviceCounts = new Map<string, number>();
    for (const row of suiteCounts) {
      if (canE2eeDeviceJoin(row, ciphersuite, now)) {
        deviceCounts.set(
          row.profile_id,
          (deviceCounts.get(row.profile_id) ?? 0) + row.cnt
        );
      }
    }
    return new Map(
      profileIds.map((profileId) => {
        const activeDevices = deviceCounts.get(profileId) ?? 0;
        return [
          profileId,
          {
            ...decideE2eeEligibility({
              admission: admissions.get(profileId) ?? null,
              activeDevices
            }),
            activeDevices
          }
        ];
      })
    );
  }

  async checkEligibility(
    callerProfileId: string,
    request: ApiE2eeEligibilityRequest
  ): Promise<ApiE2eeEligibilityResponse> {
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.eligibilityPerProfile,
      callerProfileId
    );
    const profileIds = Array.from(new Set(request.profile_ids));
    const decisions = await this.evaluate(
      callerProfileId,
      profileIds,
      new Set(),
      request.ciphersuite ?? E2EE_CIPHERSUITE
    );
    return {
      results: profileIds.map((profileId) => {
        const decision = decisions.get(profileId)!;
        return {
          profile_id: profileId,
          status: toApiEligibilityStatus(decision.status),
          active_devices: decision.activeDevices,
          ...(decision.reason
            ? { reason: toApiEligibilityReason(decision.reason) }
            : {})
        };
      })
    };
  }

  private async claimDevicesKeyPackages(
    deviceKeys: string[],
    allowed: ReadonlySet<string>,
    ciphersuite: number,
    connection: ConnectionWrapper<unknown>
  ): Promise<Map<string, E2eeClaimedKeyPackageRow>> {
    const atSeconds = nowSeconds(this.deps);
    const oneTime = await this.db.claimOneTimeKeyPackages(
      deviceKeys.filter((key) => allowed.has(key)),
      ciphersuite,
      atSeconds,
      connection
    );
    const lastResort = await this.db.getLastResortKeyPackages(
      deviceKeys.filter((key) => !oneTime.has(key)),
      ciphersuite,
      atSeconds,
      connection
    );
    oneTime.forEach((row, deviceKey) => lastResort.set(deviceKey, row));
    return lastResort;
  }

  /**
   * Active devices per OK target that can join groups of `ciphersuite`,
   * minus the claimer, filtered by device_keys.
   */
  private async selectClaimDevices(
    request: ApiE2eeClaimKeyPackagesRequest,
    okProfiles: Set<string>,
    ciphersuite: number
  ): Promise<Map<string, E2eeDeviceRow[]>> {
    const activeDevices = await this.db.getActiveDevicesOfProfiles(
      Array.from(okProfiles),
      nowSeconds(this.deps)
    );
    const now = this.deps.now();
    const devicesByProfile = new Map<string, E2eeDeviceRow[]>();
    for (const target of request.targets) {
      if (!okProfiles.has(target.profile_id)) continue;
      const wanted = new Set(target.device_keys ?? []);
      devicesByProfile.set(
        target.profile_id,
        activeDevices.filter(
          (device) =>
            device.profile_id === target.profile_id &&
            device.device_key !== request.claimer_device_key &&
            canE2eeDeviceJoin(device, ciphersuite, now) &&
            (!target.device_keys || wanted.has(device.device_key))
        )
      );
    }
    return devicesByProfile;
  }

  private toClaimedKeyPackages(
    devices: E2eeDeviceRow[],
    apiDevices: Map<string, ApiE2eeDevice>,
    claimed: Map<string, E2eeClaimedKeyPackageRow>
  ): ApiE2eeClaimedKeyPackage[] {
    return devices
      .filter((device) => claimed.has(device.device_key))
      .map((device) => {
        const row = claimed.get(device.device_key)!;
        return {
          device: apiDevices.get(device.device_key)!,
          key_package: row.data_b64.replace(/\s+/g, ''),
          last_resort: !!row.last_resort
        };
      });
  }

  /**
   * The rate counter runs outside the package transaction. Re-read devices
   * under shared profile locks so a revocation, enrolment or reset cannot
   * race a claim, even for an existing group member.
   */
  private async claimApprovedDevices(
    candidates: E2eeDeviceRow[],
    ciphersuite: number,
    pqAware: boolean
  ) {
    const deviceKeys = candidates.map((device) => device.device_key);
    const allowed = await filterByE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.claimsPerTargetDevice,
      deviceKeys
    );
    return this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const owners = new Map(
          candidates.map((d) => [d.device_key, d.profile_id])
        );
        await this.db.lockPqProfiles(
          Array.from(owners.values()),
          connection,
          'claim'
        );
        const rows = await this.db.getDevices(deviceKeys, connection);
        const devices = rows.filter(
          (d) => owners.get(d.device_key) === d.profile_id
        );
        const factsAt = await loadE2eePqClaimFacts(
          this.db,
          devices,
          connection
        );
        const cutoffMs = currentE2eePqCutoffMs();
        const selectAt = (nowMs: number) => {
          const facts = factsAt(nowMs);
          return devices.filter((device) => {
            const fact = facts.get(device.device_key);
            return (
              fact &&
              isActiveDevice(device, Math.floor(nowMs / 1000)) &&
              canE2eeDeviceJoin(device, ciphersuite, nowMs) &&
              isE2eePqClaimable(fact, { pqAware, cutoffMs, nowMs })
            );
          });
        };
        const selected = selectAt(this.deps.now());
        const claimed = await this.claimDevicesKeyPackages(
          selected.map((device) => device.device_key),
          allowed,
          ciphersuite,
          connection
        );
        const now = this.deps.now();
        const current = selectAt(now);
        if (current.length !== selected.length) {
          // Roll back any in-flight one-time pops. A retry sees fresh state.
          throw e2eeErrors.badRequest(
            'Device eligibility changed during claim'
          );
        }
        const facts = factsAt(now);
        const apiDevices = new Map(
          current.map((device) => [
            device.device_key,
            toApiE2eeDevice(
              device,
              toApiE2eePqDeviceSummary(facts.get(device.device_key))
            )
          ])
        );
        return { claimed, apiDevices };
      },
      { isolationLevel: 'READ COMMITTED' }
    );
  }

  async claimKeyPackages(
    callerProfileId: string,
    request: ApiE2eeClaimKeyPackagesRequest
  ): Promise<ApiE2eeClaimKeyPackagesResponse> {
    const claimer = await requireOwnActiveDevice(
      this.deps,
      callerProfileId,
      request.claimer_device_key
    );
    // The group suite the KeyPackages are for: the request's, else the
    // claimer device's (its v1 suite, or the lowest of its v2 set).
    const ciphersuite = request.ciphersuite ?? Number(claimer.ciphersuite);
    if (!canE2eeDeviceJoin(claimer, ciphersuite, this.deps.now())) {
      throw e2eeErrors.badRequest(
        `The claimer device cannot join ciphersuite ${ciphersuite} groups`
      );
    }
    await enforceE2eeRateLimit(
      this.deps,
      E2EE_RATE_LIMITS.claimsPerProfile,
      callerProfileId
    );
    const bypass = await this.getBypassProfiles(
      request.group,
      request.claimer_device_key
    );
    const profileIds = request.targets.map((target) => target.profile_id);
    const decisions = await this.evaluate(
      callerProfileId,
      profileIds,
      bypass,
      ciphersuite
    );
    const okProfiles = new Set(
      profileIds.filter(
        (id) => decisions.get(id)!.status === E2eeEligibilityStatus.OK
      )
    );
    const devicesByProfile = await this.selectClaimDevices(
      request,
      okProfiles,
      ciphersuite
    );
    const { claimed, apiDevices } = await this.claimApprovedDevices(
      Array.from(devicesByProfile.values()).flat(),
      ciphersuite,
      request.pq_aware === true
    );
    return {
      results: profileIds.map((profileId) => {
        const devices = (devicesByProfile.get(profileId) ?? []).filter(
          (device) => apiDevices.has(device.device_key)
        );
        const decided = decisions.get(profileId)!.status;
        const status =
          decided === E2eeEligibilityStatus.OK && !devices.length
            ? E2eeEligibilityStatus.NO_DEVICES
            : decided;
        return {
          profile_id: profileId,
          status: toApiEligibilityStatus(status),
          key_packages: this.toClaimedKeyPackages(devices, apiDevices, claimed)
        };
      })
    };
  }
}
