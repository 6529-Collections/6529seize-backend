// Limits and fixed values of the E2EE delivery service (D109 contract v1,
// sections 3.3, 4 and 7). Values marked [E] in the contract are engineering
// choices that may change without a protocol version bump.

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519 (0x004F): X-Wing hybrid
 * ML-KEM-768 + X25519 key exchange, AES-128-GCM, SHA-256, Ed25519
 * signatures. The suite encrypted messages launched on.
 */
export const E2EE_CIPHERSUITE_AES128 = 0x004f;

/**
 * MLS_128_MLKEM768X25519_AES256GCM_SHA384_Ed25519 (0x004E): the same X-Wing
 * key exchange and Ed25519 signatures with AES-256-GCM and SHA-384. Under
 * 0x004F the epoch secrets travel in HPKE sealed with AES-128-GCM
 * (GroupSecrets in Welcomes, path secrets in UpdatePaths), so the system's
 * floor is the AES-128 / SHA-256 level; 0x004E raises that floor.
 */
export const E2EE_CIPHERSUITE_AES256 = 0x004e;

/**
 * The suite assumed when a request names none: clients built before 0x004E
 * was accepted only know 0x004F. Device listings, eligibility and claims
 * default to it, so those clients see exactly the devices they can use.
 */
export const E2EE_CIPHERSUITE = E2EE_CIPHERSUITE_AES128;

/**
 * Every suite the server accepts in grants and KeyPackages. Both are draft
 * code points (draft-ietf-mls-pq-ciphersuites TBD1 and TBD2): a renumbered
 * RFC means another move. Groups never change suite; which suites a device
 * may use is `e2eeDeviceSuites` (e2ee-suite-policy.ts).
 */
export const E2EE_CIPHERSUITES: readonly number[] = [
  E2EE_CIPHERSUITE_AES128,
  E2EE_CIPHERSUITE_AES256
];

export function isE2eeCiphersuite(value: unknown): value is number {
  return typeof value === 'number' && E2EE_CIPHERSUITES.includes(value);
}

export const E2EE_MAX_ACTIVE_DEVICES = 10;
/**
 * Only active devices seen (registered, renewed or used) within this window
 * count toward E2EE_MAX_ACTIVE_DEVICES. Devices idle for longer stay active
 * and usable; they just no longer block enrolling another device.
 */
export const E2EE_DEVICE_LIMIT_IDLE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const E2EE_GRANT_MAX_LIFETIME_SECONDS = 181 * 24 * 60 * 60;
/** A grant may be issued at most this far ahead of the server clock. */
export const E2EE_GRANT_MAX_FUTURE_SKEW_SECONDS = 10 * 60;
export const E2EE_GRANT_ORIGIN_MAX_LENGTH = 64;
export const E2EE_REVOCATION_MAX_SKEW_SECONDS = 10 * 60;
export const E2EE_DEVICE_LABEL_MAX_LENGTH = 48;
export const E2EE_DEFAULT_DEVICE_LABEL = 'Device';
export const E2EE_DEVICE_PLATFORMS = ['web', 'desktop', 'phone'] as const;
/** Revoked (or long expired) devices stay listed for this long. */
export const E2EE_DEVICE_LISTING_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
export const E2EE_LAST_SEEN_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

export const E2EE_MAX_ONE_TIME_KEY_PACKAGES = 100;
export const E2EE_MAX_KEY_PACKAGES_PER_UPLOAD = 100;
/** An X-Wing KeyPackage is about 2.7 KiB (two 1216-byte public keys). */
export const E2EE_MAX_KEY_PACKAGE_BYTES = 8 * KIB;
/** Last-resort lifetime (90 days) plus a day of clock slack. */
export const E2EE_MAX_KEY_PACKAGE_LIFETIME_SECONDS = 91 * 24 * 60 * 60;

export const E2EE_ENTRY_BUCKETS: readonly number[] = [
  2048, 8192, 32768, 131072, 262144, 524288, 1048576, 2097152
];
export const E2EE_MESSAGE_BUCKETS: readonly number[] = [
  512, 1024, 4096, 16384, 65536
];
export const E2EE_MAX_ENTRY_BYTES = 2 * MIB;
export const E2EE_MAX_MESSAGE_BYTES = 64 * KIB;
/**
 * Entry data plus Welcome plus optional ratchet tree in one commit, raw
 * bytes. Base64 of 3.25 MiB plus the JSON around it stays under the 5 MB
 * body limit. A Welcome may use what the entry leaves: 1.25 MiB beside a
 * 2 MiB entry, about 3 MiB beside a normal entry of 256 KiB or less. X-Wing
 * trees cost about 2.7 KiB per leaf, so the 1.25 MiB floor still covers a
 * fully populated tree of about 450 devices.
 */
export const E2EE_MAX_ENTRY_AND_WELCOME_BYTES = 3.25 * MIB;
export const E2EE_MAX_PROPOSALS_PER_EPOCH = 64;
export const E2EE_MAX_ROSTER_DEVICES = 2048;
export const E2EE_MAX_ROSTER_DELTA = 2048;
export const E2EE_MAX_NOTIFY_HINTS = 200;
export const E2EE_MAX_REPORT_BODY_BYTES = 64 * KIB;
export const E2EE_MAX_REPORT_NOTES_LENGTH = 1000;

/** Ciphertext chunk: 1 MiB plaintext plus the 16-byte AES-GCM tag. */
export const E2EE_MAX_BLOB_CHUNK_BYTES = MIB + 16;
export const E2EE_MAX_BLOB_CHUNKS = 25;
export const E2EE_MAX_BLOB_BYTES =
  E2EE_MAX_BLOB_CHUNKS * E2EE_MAX_BLOB_CHUNK_BYTES;

/**
 * Blob storage quota per uploading profile, in declared ciphertext bytes.
 * The same quota applies whichever store holds the chunks (MySQL or S3,
 * `E2EE_BLOB_STORE`); see docs/e2ee-messaging.md.
 */
export const E2EE_BLOB_QUOTA = {
  rollingWindowMs: 24 * 60 * 60 * 1000,
  rollingBytes: 200 * MIB,
  liveBytes: 1024 * MIB
} as const;

/**
 * Encrypted message-history backup. Clients pad every chunk so its ciphertext
 * (12-byte nonce + AES-GCM ciphertext + 16-byte tag) is exactly one of these
 * lengths; the server only learns coarse sizes.
 */
export const E2EE_BACKUP_CHUNK_BUCKETS: readonly number[] = [
  4 * KIB,
  16 * KIB,
  64 * KIB,
  256 * KIB,
  MIB
];
export const E2EE_BACKUP_MAX_CHUNK_BYTES = MIB;
/** The wrapped backup key(s); opaque to the server. */
export const E2EE_BACKUP_MAX_ENVELOPE_BYTES = 8 * KIB;
/** Chunks per generation; clients compact long before this. */
export const E2EE_BACKUP_MAX_CHUNKS = 10_000;
/** Ciphertext bytes per profile across its active and pending generations. */
export const E2EE_BACKUP_QUOTA_BYTES = 256 * MIB;
export const E2EE_BACKUP_LIST_DEFAULT_LIMIT = 500;
export const E2EE_BACKUP_LIST_MAX_LIMIT = 1000;
/** A pending (never activated) generation is deleted after this long. */
export const E2EE_BACKUP_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
/** Stale pending generations deleted per prune pass. */
export const E2EE_BACKUP_PRUNE_BATCH = 5;

export const E2EE_MAX_CLAIM_TARGETS = 100;
export const E2EE_MAX_ELIGIBILITY_PROFILES = 100;
export const E2EE_LOG_DEFAULT_LIMIT = 100;
export const E2EE_LOG_MAX_LIMIT = 200;
/** Raw ciphertext bytes per log or welcome page (Lambda responses <= 6 MB). */
export const E2EE_PAGE_BYTE_BUDGET = 2.5 * MIB;
export const E2EE_MAX_WELCOMES_PER_PAGE = 50;
export const E2EE_MAX_DEVICE_GROUPS = 2000;
/** Largest log item sent inline in a WebSocket event (frames stay < 28 KiB). */
export const E2EE_WS_INLINE_ITEM_MAX_BYTES = 16 * KIB;
export const E2EE_PUSH_THROTTLE_MS = 60 * 1000;

export const E2EE_RETENTION = {
  messagesMs: 90 * 24 * 60 * 60 * 1000,
  entriesMs: 180 * 24 * 60 * 60 * 1000,
  welcomeDeliveriesMs: 30 * 24 * 60 * 60 * 1000,
  blobsMs: 365 * 24 * 60 * 60 * 1000,
  incompleteBlobsMs: 24 * 60 * 60 * 1000,
  revokedDevicesMs: 365 * 24 * 60 * 60 * 1000,
  /** Reports not placed on hold by trust and safety. */
  reportsMs: 180 * 24 * 60 * 60 * 1000,
  rateCountersMs: 2 * 24 * 60 * 60 * 1000,
  pushThrottleMs: 24 * 60 * 60 * 1000,
  batchSize: 100,
  /** Blobs per prune pass (each up to 25 chunks of 1 MiB). */
  blobBatchSize: 5,
  /** Probability that a successful write also prunes. */
  probability: 0.01
} as const;

export interface E2eeRateLimit {
  readonly scope: string;
  readonly limit: number;
  readonly windowMs: number;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const E2EE_RATE_LIMITS = {
  messagesPerDevice: { scope: 'msg', limit: 120, windowMs: MINUTE },
  /** The limit is resolved per request by e2eeEntriesPerGroupPerHour(). */
  entriesPerGroup: { scope: 'entry', limit: 12, windowMs: HOUR },
  rosterRepairsPerGroup: { scope: 'roster', limit: 60, windowMs: HOUR },
  claimsPerProfile: { scope: 'claim', limit: 120, windowMs: HOUR },
  claimsPerTargetDevice: { scope: 'claimed', limit: 30, windowMs: HOUR },
  groupCreationsPerProfile: { scope: 'group', limit: 200, windowMs: DAY },
  blobUploadsPerProfile: { scope: 'blob', limit: 100, windowMs: DAY },
  eligibilityPerProfile: { scope: 'elig', limit: 600, windowMs: HOUR },
  reportsPerProfile: { scope: 'report', limit: 100, windowMs: DAY },
  backupGenerationsPerProfile: { scope: 'bkgen', limit: 50, windowMs: DAY },
  backupChunksPerProfile: { scope: 'bkchunk', limit: 3000, windowMs: DAY },
  /** Backup ciphertext bytes uploaded per profile per UTC day. */
  backupBytesPerProfile: {
    scope: 'bkbytes',
    limit: 1024 * MIB,
    windowMs: DAY
  },
  /** Log and welcome ciphertext bytes per profile per UTC day. */
  logBytesPerProfile: { scope: 'bytes', limit: 256 * MIB, windowMs: DAY },
  /**
   * Post-quantum writes (approval-key announcements, enrolments and key
   * grants) per profile. Enrolling grants every device at most once; renewals
   * are one grant per device per ~166 days.
   */
  pqWritesPerProfile: { scope: 'pq', limit: 120, windowMs: HOUR }
} satisfies Record<string, E2eeRateLimit>;

/**
 * Key grants signed by approval keys per enrolment (D258(b) contract v1.4,
 * section 12). Every grant stays part of the chain the validity algorithm
 * replays, and GET /e2ee/profiles/{id}/pq returns them all (about 11.2 KB
 * each with its 10,476-character signature), so the count is bounded.
 */
export const E2EE_PQ_MAX_GRANTS_PER_ENROLMENT = 448;
/**
 * Grants signed by the root key (the recovery code) beyond that cap, so the
 * recovery code still approves a new device once approval keys have used
 * theirs: 512 grants in all, about 5.7 MB as the profile record, under the
 * API's 6 MB response limit (a test keeps it there).
 */
export const E2EE_PQ_ROOT_GRANT_RESERVE = 64;
/**
 * Key grants stored per device key per enrolment, whoever signs them
 * (renewals and re-approvals, the root key included): a device renewing every
 * ~166 days takes about seven years to reach it, while a device cannot crowd
 * out the others. A device at the cap can no longer be renewed by anyone; it
 * registers a new device key, which the recovery code can approve while the
 * enrolment is under its total.
 */
export const E2EE_PQ_MAX_GRANTS_PER_DEVICE = 16;
/** An approved device seen within this window blocks a wallet reset. */
export const E2EE_PQ_RESET_SEEN_WINDOW_MS = 7 * DAY;
/** The enrolled-share metric counts profiles with a device seen this recently. */
export const E2EE_PQ_CENSUS_SEEN_WINDOW_MS = 30 * DAY;

export const E2EE_ERROR_CODES = {
  DISABLED: 'E2EE_DISABLED',
  NOT_YOUR_DEVICE: 'E2EE_NOT_YOUR_DEVICE',
  DEVICE_LIMIT: 'E2EE_DEVICE_LIMIT',
  DEVICE_EXISTS: 'E2EE_DEVICE_EXISTS',
  KEY_PACKAGE_LIMIT: 'E2EE_KEY_PACKAGE_LIMIT',
  BAD_GRANT: 'E2EE_BAD_GRANT',
  BAD_SIGNATURE: 'E2EE_BAD_SIGNATURE',
  BAD_REQUEST: 'E2EE_BAD_REQUEST',
  EPOCH_CONFLICT: 'E2EE_EPOCH_CONFLICT',
  EPOCH_STALE: 'E2EE_EPOCH_STALE',
  NOT_MEMBER: 'E2EE_NOT_MEMBER',
  POLICY: 'E2EE_POLICY',
  BLOCKED: 'E2EE_BLOCKED',
  TOO_LARGE: 'E2EE_TOO_LARGE',
  RATE_LIMITED: 'E2EE_RATE_LIMITED',
  NOT_FOUND: 'E2EE_NOT_FOUND',
  FORBIDDEN: 'E2EE_FORBIDDEN',
  BACKUPS_DISABLED: 'E2EE_BACKUPS_DISABLED',
  BACKUP_QUOTA: 'E2EE_BACKUP_QUOTA',
  BACKUP_SEQ_CONFLICT: 'E2EE_BACKUP_SEQ_CONFLICT',
  ATTACHMENTS_DISABLED: 'E2EE_ATTACHMENTS_DISABLED',
  STORAGE_UNAVAILABLE: 'E2EE_STORAGE_UNAVAILABLE',
  BAD_PQ_ENROLMENT: 'E2EE_BAD_PQ_ENROLMENT',
  BAD_PQ_GRANT: 'E2EE_BAD_PQ_GRANT',
  PQ_CONFLICT: 'E2EE_PQ_CONFLICT'
} as const;
