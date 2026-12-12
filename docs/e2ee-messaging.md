# End-to-end encrypted DMs and groups (delivery service)

Owner decision D109: every new private conversation (1:1 DM or group) uses
MLS (RFC 9420). Clients create and process all MLS state; the backend is a
ciphertext-only delivery service (DS) that orders key changes, stores
ciphertext for a bounded time and delivers hints. It issues no keys and
cannot add a device to a group. Existing plaintext DMs are unchanged.

The normative wire contract is the shared "E2EE DMs and groups (D109): shared
implementation contract v1". This page describes the backend's part of it.

## Ciphersuites

Encrypted messages launched on `MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519`
(`0x004F`, 79): X-Wing hybrid post-quantum key exchange (ML-KEM-768 with
X25519), AES-128-GCM, SHA-256 and Ed25519 signatures. The server also
accepts its sibling `MLS_128_MLKEM768X25519_AES256GCM_SHA384_Ed25519`
(`0x004E`, 78): the same X-Wing key exchange and Ed25519 device keys with
AES-256-GCM and SHA-384. Under `0x004F` the epoch secrets travel in HPKE
sealed with AES-128-GCM (GroupSecrets in Welcomes, path secrets in
UpdatePaths), so the system's floor is the AES-128 / SHA-256 level; moving
to `0x004E` raises that floor. Both are draft code points
(draft-ietf-mls-pq-ciphersuites TBD1 and TBD2); a renumbered RFC means
another move.

A group never changes suite. Owner decision D172 moves clients from `0x004F`
to `0x004E` by re-enrolment that keeps history: each device signs one new
grant (v2) for a fresh key, and old-suite groups stay readable on the client.

### Grant versions and the suite policy

- **v1** (EIP-712 `MlsDeviceGrant`, domain version `"1"`, `uint16
  ciphersuite`; SIWE `urn:6529:mls-device-grant:v1:<suite>:...`; app grant
  domain version `"1"`): honoured for `0x004F` only, and only while the
  transition window is open.
- **v2** (domain version `"2"`, `uint16[] ciphersuites`; SIWE
  `urn:6529:mls-device-grant:v2:<suites joined by ".">:...`; app grant domain
  version `"2"`, `[]` without an MLS key): a canonical set of 1 to 4 code
  points in strictly ascending order that names at least one accepted suite.
  The statement is the same as v1. The login query parameter is
  `mls_ciphersuites` (for example `78`).

`src/e2ee/e2ee-suite-policy.ts` decides what a device may use:
`e2eeDeviceSuites` = (signed set ∩ accepted suites) ∪ aliases of the signed
set (accepted: both suites while the window is open, `{0x004E}` after it),
or `{0x004F}` for a v1 grant while the window is open. A signed set may
name suites the server does not accept yet; they grant nothing until the
server accepts them, and then need no new signature. `E2EE_SUITE_ALIASES` (a
grant naming `from` also admits `to`) is empty until the owner decides whether
a grant for a provisional code point covers the RFC's final one.

Transition window: `E2EE_SUITE_TRANSITION_START` (an ISO 8601 date-time with
a zone on a real calendar date, or unix milliseconds; never seconds; from the
D172 decision, 2026-11-08, on, so a well-formed typo such as `2026-01-11`
cannot close the window at once) and `E2EE_SUITE_TRANSITION_DAYS` (1-365, default 14). Unset means
not started. A malformed value fails safe: it is logged once as an ERROR
(`[E2EE SUITE WINDOW CONFIG INVALID] … [USING NOT STARTED]`), counted in the
EMF metric `6529/E2EE` `SuiteWindowConfigInvalid` to alarm on, and the
policy behaves exactly as if the start were unset (v1 honoured, both suites
accepted); the rest of the API is unaffected. Each start logs the effective
window (`[E2EE SUITE WINDOW START …] [END …]` or `[E2EE SUITE WINDOW NOT
STARTED] [BOTH SUITES ACCEPTED]`).

While the window is open the server accepts `0x004F` and `0x004E`. When it
ends the server refuses `0x004F` (D172): the accepted set becomes
`{0x004E}` (`e2eeAcceptedSuites`) for new registrations in all three grant
forms (a v1 grant: `E2EE_BAD_GRANT` `grant_version`; a v2 set without
`0x004E`: `E2EE_BAD_GRANT` `ciphersuites`), app device grants with an
encryption key at `POST /device-grants` (400, instead of storing a grant
whose device could never register), the SIWE combined nonce,
KeyPackage uploads, listings, eligibility, claims, group creation
(`E2EE_BAD_GRANT` `grant_version`) and roster additions (400; this
includes a roster repair re-adding a `0x004F`-only device to an old group,
consistent with old-suite groups being read-only). A v2 device
signed for `[78, 79]` keeps only `0x004E`. Reads (logs, Welcomes, blobs) do
not consult the policy and keep working. Cleaning up the old rows is a
separate step that keeps groups and blobs.

Everywhere a device is offered or used the policy applies:

- an uploaded KeyPackage's `cipher_suite` (bytes 2-3 of the MLS 1.0
  KeyPackage) must be in the device's set, else 400; it is stored in
  `e2ee_key_packages.ciphersuite`, with one last-resort KeyPackage per suite;
- device listings by profile (`GET /e2ee/profiles/{id}/devices`,
  `POST /e2ee/devices/lookup` `profile_ids`) and eligibility take a
  `ciphersuite` and return only devices that may join groups of it; lookups
  by `device_keys` return any suite;
- claims serve KeyPackages of the request's `ciphersuite` (else the claimer
  device's v1 suite or the lowest of its v2 set) and refuse a suite the
  claimer device may not use;
- requests that name no suite get 79, so clients built before `0x004E` see
  exactly the devices they can use; clients that support `0x004E` pass it;
- the 10-device limit counts v1 and v2 devices separately, so a profile at
  the limit can still enroll on v2.

`e2ee_devices` stores `grant_version` and the signed set (`ciphersuites`,
"78"); `ApiE2eeDeviceGrant` returns `version` and `ciphersuites` (v1 devices
as their one suite). `GET /e2ee/me` lists the caller's devices of every
suite. Device keys stay Ed25519, so their size is unchanged.

Attachments: a chunk read is allowed when the device was ever in the group's
roster, or when a device of the same profile was on it and not yet removed
when the blob was created (no lower bound: an upload can start before an add
and the message go out after it). A re-enrolled device keeps the history
(and attachment keys) its earlier device decrypted; only ciphertext is
served. Known gap: a `leave` proposal stamps `removed_at` when it is
proposed, while the leaver still reads that epoch until the commit lands, so
a blob created in between is refused on the profile path (the leaver's own
earlier device could read it).

Metrics (EMF, namespace `6529/E2EE`): `DeviceRegistrations` by `GrantVersion`
and `Via`, and, at most every 10 minutes per process on the write path,
`ActiveDevices` per usable `Suite` and `ActiveDevicesByGrant` per
`GrantVersion`. After the window closes the census logs
`[E2EE SUITE WINDOW CLOSED] [V1 DEVICES NOT HONOURED n]`.

X-Wing public keys are 1,216 bytes and its ciphertexts 1,120 bytes, so MLS
objects are larger than under `0x0001`: a KeyPackage is about 2.7 KiB, a
fully populated ratchet tree about 2.7 KiB per device, and creating an
87-member group (one device each) makes a 233 KiB commit (256 KiB bucket)
and a 228 KiB Welcome. The limits below leave room for that.

The suite replaced `0x0001` before launch. Migration
`20261031120000-reset-e2ee-classical-ciphersuite-state` removes, once,
devices registered under any other suite together with their key packages,
groups (found through the roster), welcomes, log entries and attachments.
Reports are kept. Only staging and local databases had such rows. A client
whose device the server no longer lists wipes its local state and enrolls
again. A migration cannot delete S3 objects, so where blobs have a `storage`
column it removes only MySQL-stored attachments; rows of S3-stored ones stay
and blob retention deletes each object with its row. Staging ran the
migration before S3 storage reached this branch: its 2 classical blobs in S3
(about 328 bytes under the staging e2ee-blobs prefix) lost their rows and
remain as orphaned objects that nothing reads; deleting them is optional.

## Feature flag

`E2EE_DMS_ENABLED` controls every `/e2ee/...` route except the
trust-and-safety report routes (`/e2ee/trust-and-safety/...`), which stay
available so stored reports remain reviewable:

| Value   | Result                                                                                        |
| ------- | --------------------------------------------------------------------------------------------- |
| `true`  | On                                                                                            |
| `false` | Off                                                                                           |
| unset   | On when `NODE_ENV` is `local` or `development` (staging); off otherwise, including production |

While off, every other route answers `404 {"error": ..., "code": "E2EE_DISABLED"}`
after the JWT check and before any proxy, profile or database check (a request
without a valid token still gets the usual 401). Production stays off; nothing
here authorizes enabling it there.

Other settings, read per request:

| Variable                                     | Effect                                                                                                                                                                                                                                                                                                                                                                                                  | Default                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `E2EE_ATTACHMENTS_ENABLED`                   | Kill switch for attachments, checked after `E2EE_DMS_ENABLED` (with both off, blob routes answer `E2EE_DISABLED`). `false` makes the attachment (blob) routes answer `404 E2EE_ATTACHMENTS_DISABLED` before any blob row or chunk is read or written; resolving the caller may still read the profile. `GET /e2ee/me` reports it as `attachments_enabled`, and clients hide attaching while it is false | On everywhere, including production                                                     |
| `E2EE_ENTRIES_PER_GROUP_PER_HOUR`            | Commits and proposals one group may sequence per hour (an integer from 1 to 1000)                                                                                                                                                                                                                                                                                                                       | 12 (P35's value); 30 for `local` and `development`, so automated tests can churn groups |
| `E2EE_TRUST_AND_SAFETY_GROUP_ID`             | An optional additional user group whose members may read reported encrypted messages, besides the content moderators (see Reports and trust and safety)                                                                                                                                                                                                                                                 | Unset: only content moderators                                                          |
| `E2EE_BLOB_STORE`                            | Where new attachment chunks are stored: `mysql` or `s3` (see Storage of attachments). Anything else refuses new uploads with `503 E2EE_STORAGE_UNAVAILABLE`                                                                                                                                                                                                                                             | `mysql`                                                                                 |
| `E2EE_BLOB_S3_BUCKET`, `E2EE_BLOB_S3_PREFIX` | The private bucket and key prefix for S3 storage; required for `s3` and to read blobs already in S3. The prefix must contain the environment's stage segment (`staging` for `development`, `prod` for `production`, `local` for `local`) and must not sit inside an expiring ingest prefix                                                                                                              | Unset                                                                                   |
| `E2EE_BLOB_S3_REGION`                        | The bucket's region                                                                                                                                                                                                                                                                                                                                                                                     | `AWS_REGION`, then `eu-west-1`                                                          |
| `E2EE_PQ_CUTOFF`                             | When wallet-only devices stop being trusted (Post-quantum device approval, below): an ISO 8601 date-time with a zone or unix milliseconds, from 2026-12-07 on. A malformed value logs an error, emits `6529/E2EE` `PqConfigInvalid` and counts as unset                                                                                                                                                 | Unset: no cutoff                                                                        |
| `E2EE_PQ_FIRST_REQUESTS_ENABLED` | Only the literal `true` enables reviewed requests and approvals. Signed cancellation and existing enrolments remain available during a pause. | `false` |
| `E2EE_PQ_ENROLMENT_ENABLED` | Retired. Keep this explicitly `false` on all revisions, including rollback. An unexpected value closes new requests. | `false` |

## API

All routes are generated `x-6529-router` routes under `/api/e2ee/...` (see
`src/api-serverless/openapi.yaml`, tag "Encrypted Messages"). Each requires a
JWT, rejects proxies, requires a profile, and checks that every device the
caller acts as is an active (not revoked, not expired) device of the caller's
profile. Handlers live in `src/api-serverless/src/e2ee/`; the database layer
and pure helpers (digests, grant verification, policy, encodings) live in
`src/e2ee/`.

Errors use `CustomApiCompliantException` and the body
`{ error, code, current_epoch? }`. `current_epoch` accompanies
`E2EE_EPOCH_CONFLICT` and `E2EE_EPOCH_STALE` through the new optional
`details` of `CustomApiCompliantException`.

| Area             | Routes                                                                                                                                                                                                                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Devices          | `GET /e2ee/me`, `POST /e2ee/devices`, `GET /e2ee/devices/{device_key}`, `GET /e2ee/profiles/{profile_id}/devices`, `POST /e2ee/devices/lookup`, `POST /e2ee/devices/{device_key}/revoke`, `POST /e2ee/devices/{device_key}/label`                                                      |
| KeyPackages      | `POST /e2ee/devices/{device_key}/key-packages`, `POST /e2ee/key-packages/claim`, `POST /e2ee/eligibility`                                                                                                                                                                              |
| Groups           | `POST /e2ee/groups`, `GET /e2ee/groups/{group}`, `POST /e2ee/groups/{group}/entries`, `GET /e2ee/groups/{group}/log`, `POST /e2ee/groups/{group}/messages`, `POST /e2ee/groups/{group}/roster`, `GET /e2ee/devices/{device_key}/groups`                                                |
| Welcomes         | `GET /e2ee/devices/{device_key}/welcomes`, `POST /e2ee/devices/{device_key}/welcomes/{welcome_id}/ack`                                                                                                                                                                                 |
| Attachments      | `POST /e2ee/blobs`, `PUT /e2ee/blobs/{blob_id}/chunks/{index}`, `POST /e2ee/blobs/{blob_id}/complete`, `GET /e2ee/blobs/{blob_id}/chunks/{index}`                                                                                                                                      |
| History backups  | `GET /e2ee/backup`, `DELETE /e2ee/backup`, `POST /e2ee/backups`, `GET /e2ee/backups/{backup_id}`, `POST /e2ee/backups/{backup_id}/activate`, `GET` and `POST /e2ee/backups/{backup_id}/chunks`, `GET /e2ee/backups/{backup_id}/chunks/{seq}`, `POST /e2ee/backups/{backup_id}/compact` |
| Post-quantum     | `GET/POST /e2ee/pq/first-enrolment`, `POST /e2ee/pq/first-enrolment/actions`, `POST /e2ee/devices/{device_key}/pq-key`, `POST /e2ee/pq/enrolments`, `POST /e2ee/pq/grants`, `GET /e2ee/profiles/{profile_id}/pq` (see Post-quantum device approval)                                                                                                                  |
| Reports          | `POST /e2ee/reports`                                                                                                                                                                                                                                                                   |
| Trust and safety | `GET /e2ee/trust-and-safety/reports`, `GET /e2ee/trust-and-safety/reports/{report_id}`, `POST /e2ee/trust-and-safety/reports/{report_id}/hold` (not gated by `E2EE_DMS_ENABLED`, so stored reports stay reviewable)                                                                    |

## What the server stores

All tables are new (`e2ee_` prefix), created by `dbMigrationsLoop` entity
synchronization, without foreign keys.

| Table                                      | Contents                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e2ee_devices`                             | Device key, owner profile, the signed grant fields, `grant_id`, wallet signature, `verified_via`, label, platform, timestamps, revocation (revoker key, signed time, Ed25519 signature), `grant_message` (the combined sign-in message or app-grant `DeviceGrant` JSON; null for direct EIP-712 MLS grants) |
| `e2ee_key_packages`                        | Opaque KeyPackage bytes per device, last-resort flag, expiry                                                                                                                                                                                                                                                |
| `e2ee_groups`                              | Random group handle `g`, current epoch, current commit key `pub(K_epoch)`, last sequence number                                                                                                                                                                                                             |
| `e2ee_report_access_log`                   | Trust-and-safety audit: viewer profile, action (`list`, `read`, `hold`, `release`), report ids, time. No message content                                                                                                                                                                                    |
| `e2ee_group_epochs`                        | `pub(K_n)` for every epoch n (immutable per epoch)                                                                                                                                                                                                                                                          |
| `e2ee_group_roster`                        | Delivery windows: device key, profile, `joined_epoch`, `removed_epoch`                                                                                                                                                                                                                                      |
| `e2ee_log`                                 | The ordered log: wrapped (encrypted) entries and messages, their declared hashes, commit keys, signatures, roster deltas, epoch fingerprints                                                                                                                                                                |
| `e2ee_welcomes`, `e2ee_welcome_deliveries` | MLS Welcome bytes stored once, one pending delivery per target device                                                                                                                                                                                                                                       |
| `e2ee_blobs`, `e2ee_blob_chunks`           | Encrypted attachment metadata (`storage`: `mysql` or `s3`, and for S3 the exact `storage_location`) and chunk sizes; the chunk ciphertext too for MySQL storage (empty for S3)                                                                                                                              |
| `e2ee_reports`                             | Message bodies a recipient chose to disclose (severe-harm categories only), the sender's inner signature, `verified`, `on_hold`                                                                                                                                                                             |
| `e2ee_push_throttle`, `e2ee_rate_counters` | Wake throttle and fixed-window rate counters                                                                                                                                                                                                                                                                |
| `e2ee_pq_enrolments`, `e2ee_pq_grants`     | Post-quantum device approval: wallet-signed enrolments (root and control key hashes, device set, nonce, the confirmed device keys, `superseded_at`, `reset_of`) and SLH-DSA key grants with their signatures and the server order `seq`. `e2ee_devices` also holds each device's announced approval public key and its Ed25519 announcement signature |

The server never receives plaintext message content, group names, the MLS
member list, or private keys. The one exception is a report: the reporting
recipient deliberately discloses that message's body (`e2ee_reports` above).
It does see: group handles, epoch numbers, padded ciphertext sizes, timing,
which devices and profiles are in each delivery roster, who submitted what
(from the JWT), and notify hints (which roster profiles a sender asked to
wake).

Every byte column holds ciphertext or opaque MLS bytes, except
`e2ee_reports.body`: a report carries the message as the reporting member
decrypted it, by design. Queries touching
`e2ee_*` tables form a private SQL family in `src/db/my-sql.helpers.ts`:
neither statements nor bound values reach slow-query or error logs. The API
logs no ciphertext, Welcome bytes, KeyPackages or notify hints. Nothing in the
AI or content-moderation pipeline reads E2EE data; reports are stored for
human review only.

## Device grants and revocation

`POST /e2ee/devices` rebuilds the grant statement from the signed fields,
checks the suite rules above (v1: 79 while the window is open; v2: a
canonical set with an accepted suite), a printable origin of at most 64 characters, minute
alignment, at most 181 days of lifetime, `issued_at` no more than 10 minutes
ahead and `expires_at` in the future. It then recovers the EIP-712 signer
(salt-only domain, no chain id). If that fails and the wallet has code on
Ethereum mainnet, it calls EIP-1271 `isValidSignature(grant_id, signature)`
through `verifyContractWalletSignatureHash`. The grant wallet must map to the
caller's profile. A profile has at most 10 active devices per grant version;
re-registering an unrevoked key of the same profile renews its grant.

The signed `origin` is checked against the origins recognised for the API
host and the verdict is logged, exactly as for app device grants
(`DEVICE_GRANT_ORIGIN_POLICY`, `docs/auth/wallet-auth.md`); by default an
unrecognised origin is still accepted. Both registration routes record on the
device row how it was last registered: `registered_client_type`,
`registered_binding` and `registered_session_id` from the caller's access
token, and `registered_request_origin` from the request `Origin` (each null
when unknown). These columns are not part of any API response.

`POST /e2ee/devices/login-grant` (NC8) registers the MLS key that a combined
sign-in grant also granted (`docs/auth/wallet-auth.md`), with no second
wallet signature. The body names the `grant_id` the session login returned.
The grant must be stored in `device_grants`, unrevoked, and its signed
message must parse as a combined grant whose
`urn:6529:mls-device-grant:v1` resource passes the same field checks as an
EIP-712 grant (ciphersuite, lifetime, expiry; origin = the SIWE domain,
`issued_at` = its Issued At). The device row keeps that message in
`grant_message`, `grant_id` is its EIP-191 hash and `wallet_signature` the
login signature; `verified_via` is `eoa` when the signature recovers to the
wallet, else `eip1271` (the login verified it on chain). Clients verify such
devices from `grant_message` instead of rebuilding the EIP-712 grant. Device
limits and renewal are as for `POST /e2ee/devices`; renewing through either
route replaces the grant and sets or clears `grant_message`.

The same route registers the encrypted-messages key of an app device grant
(`POST /api/device-grants` with an `mls_device_key`, see
`docs/auth/wallet-auth.md`): `grant_message` is then the signed EIP-712
`DeviceGrant` message as JSON, `grant_id` its EIP-712 digest, `origin` the
grant's origin (for example `6529 Desktop`) and `verified_via` is `eoa` when
the typed-data signature recovers to the wallet, else `eip1271`. Clients tell
the two forms apart by the first character (`{` for an app grant).

One grant, one lifetime: the two keys share the expiry, revoking the
encrypted-messages device (signed revocation below) also revokes its sign-in
grant, and revoking the sign-in grant through `/device-grants` revokes the
device. That last revocation is 6529.io's: the row has `revoked_at` but no
device signature, delivery stops at once (rosters, KeyPackages, welcomes)
and other members see an unverified revocation until the device's own
signed revocation or expiry. That signed revocation (by the device itself or another
active device of the profile) is still accepted for such a device: it keeps
its revocation time and gains the signature; a stored signature is never
replaced.

A revocation is an Ed25519 signature over
`H("6529.MlsDeviceRevoke.v1", target, revoker, uint64 revoked_at)` by the
device itself or another active device of the same profile, with
`revoked_at` within 10 minutes of server time. For a profile with a
post-quantum enrolment, a device approved under it is revoked only by itself
or by another device approved under it (`403 E2EE_FORBIDDEN`, reason
`revoker_not_approved`); the wallet session's sign-in grant revocation above
is not affected. The server stores the signed seconds as signed (the record's
`revocation.revoked_at`), removes the device from every delivery roster at
the group's current epoch, and deletes its KeyPackages and pending welcome
deliveries. Revocation is idempotent.

Every revocation, signed or by a sign-in grant, locks the profile row first
and then the device row (the order registrations and post-quantum grants
use; a sign-in grant revocation and a registration through that grant take
the grant row before the profile), reads the time after the lock, and writes
the device's `revoked_at` (ms) as that time, but never at or before the
profile's latest post-quantum grant: at least its `created_at` + 1 ms. That
server time is what the validity algorithm compares; the signed seconds are
only what the device signed.

## Post-quantum device approval (D258(b))

A profile can put its devices behind post-quantum keys, so that a wallet
signature alone no longer adds a device to its chats. The normative contract
is "PQ device approval, contract v1.2"; the frontend and this server
implement the same records and validity algorithm. Keys are
SLH-DSA-SHAKE-128s (FIPS 205, pure, empty context, message = the 32-byte
digest), verified with `@noble/post-quantum` 0.7.1, pinned exactly. The pure
code is `src/e2ee/e2ee-pq.ts`; the routes are in `e2ee-pq.service.ts`.

Records (EIP-712 domain `{ name: "6529 Network", version: "1", salt }` with
the E2EE salt and no chain id):

- **Approval key** (`POST /e2ee/devices/{device_key}/pq-key`). Each device
  makes its own SLH-DSA key and announces it once with an Ed25519 signature
  by the device key over `H("6529.PqApprovalKey.v1", device_key,
  keccak256(pk))`. Write-once: the same key again returns the device; a
  different key is `409 E2EE_PQ_CONFLICT` (`approval_key_announced`).
- **First enrolment** (`POST /e2ee/pq/first-enrolment`). The established
  primary wallet signs the existing `PqEnrolment` for the caller. It binds
  the profile, wallet, root and control key hashes, sorted device set, nonce,
  time, zero previous root and key type 8. The proposal must be fresh within
  24 hours with at most 600 seconds of future skew. The enrolling device
  must be active, appear in that set and have announced the exact control
  key. A second typed signature binds the request to this exact device and
  the active `expected_backup_id`. Replacing the backup invalidates the
  request. The server sees an opaque envelope and cannot verify the recovery
  code or root derivation. The posted proposal remains private and creates
  no grants, enrolment, public change notification or contact trust.
- **Independent review** (`GET /e2ee/pq/first-enrolment`, then
  `POST /e2ee/pq/first-enrolment/actions`). The authenticated profile inbox
  includes a random challenge. Supply the current device as the `device_key`
  query parameter when checking eligibility before a request. Omission
  cannot establish a second device. The writer must have observed the same
  primary wallet for at least 48 hours before the request. The actor who
  signs `acknowledge` must be a different active device registered at least
  48 hours earlier or a different externally owned wallet in an unchanged
  set of linked wallets observed for at least 48 hours. A contract wallet
  can cancel but cannot acknowledge or confirm. If the primary is a contract
  wallet, only another eligible device can supply independent proof.
  This signed receipt starts a separate 48-hour wait. It must leave time
  for confirmation before expiry. The same actor then signs
  `confirm` using a separate fresh challenge issued only when ready and
  enabled. The API rechecks the signed proposal and current evidence and
  activates it atomically. No delivery, no signed receipt or no independent
  actor means no activation. A new session alone never qualifies. Prior
  wallets and original unrevoked devices can sign `cancel` with the
  original challenge even while enrolment is paused. Expiry of a device
  grant alone preserves that cancellation right and the pending request.
  It confers no approval rights. A device needs an active grant to
  acknowledge or confirm. A listed proposal requires active devices at
  activation. Objections are retained.
  Requests expire after seven days, with one start per day and at most
  three per rolling 30 days. A primary or wallet membership revision,
  including a change back, freezes the request and requires a fresh review.
  Revoking an original device, removing its registration or changing
  its wallet also freezes the request. Session-v2 read and verification
  quotas follow the session. Older callers use an opaque key derived
  from verified issuance metadata. Missing identity fails closed.
  See [the migration and observation rules](e2ee-pq-first-migration.md).
- **Signature format**. Use the `PqEnrolment` domain and the exact type
  `PqFirstEnrolmentIntent(string action,string profile,bytes32 requestId,bytes32 deviceKey,bytes32 rootKeyHash,address primaryWallet,string backupId,string actor,bytes32 challenge)`.
  The request ID is the proposal digest. For `request` the actor is the
  primary wallet and the challenge is the signed nonce. Wallet actions
  for a proposal or cancellation use EOA or mainnet EIP-1271 verification.
  Independent wallet approvals require a direct EOA signature. Devices sign the raw EIP-712
  digest with Ed25519 and encode the signature as padded standard base64.
- **Compatibility**. The original `POST /e2ee/pq/enrolments` only reads an
  exact retry of the current binding. It cannot create, publish or replace
  a binding. An existing root retains its grant, recovery and revocation
  rules. Keep the cutoff independent of this launch.
- **Key grant** (`POST /e2ee/pq/grants`). `KeyGrant` v3 (profile, enrolment
  id, device key, the device's approval key hash or zero, the device's
  registered wallet-grant suites, issue and expiry times, signer key hash),
  signed by an approval key or the root key. The profile must be the
  caller's and the device an unrevoked device of the caller. The suites must
  equal the device's registered wallet-grant suites when the grant is
  posted; a stored grant is never compared with later registrations. The
  server runs the validity algorithm with the grant appended and stores only
  a valid grant; otherwise `400 E2EE_BAD_PQ_GRANT` with a `reason` (for
  example `signature`, `signer_unknown`, `signer_revoked`,
  `control_key_unbound`, `approval_key_bound`, `approval_key_not_announced`,
  `ciphersuites_mismatch`, `lifetime`, `issued_in_future`, `expired`,
  `not_enrolled`, `too_many_grants`, `too_many_device_grants`). A signer
  whose device is revoked is refused even if another API instance's clock
  put its `revoked_at` after the grant's `created_at`. Idempotent on the
  grant id, looked up before the expiry check, so a stored grant posted
  again after it expired is returned under the current enrolment. Reposting
  a superseded enrolment's grant returns `400 E2EE_BAD_PQ_GRANT`
  (`enrolment`). At most 16 grants per device key,
  whoever signs them, and 448 per enrolment from approval keys, with 64 more
  for grants signed by the root key, up to 512 in all. A new
  device has no grants, so the recovery code approves one while the
  enrolment is under its total; a device at 16 grants can no longer be
  renewed and registers a new device key instead. The profile record lists
  only active devices (unrevoked and unexpired) and the devices a grant
  names; a device no grant names is never approved, so leaving it out makes
  no client trust it. The response-size test models 512 grants, one device
  per grant, another 128 active devices and 32 previous enrolments. It fits
  within the 6 MB API limit. This is a test case. The recent-device cap
  excludes idle devices and there is no hard cap on reset history.

Validity (contract section 3 with the v1.2 rules, `evaluateE2eePqGrants`):
the key set starts with the root key and the unbound control key, and grants
are taken in `seq` order. A grant is valid when its signer key is in the set
and was active at the grant's `created_at` (the root, an unbound key, or a
key whose device was not revoked at or before then), the field rules hold,
the SLH-DSA signature verifies, and a nonzero approval key hash is the
device's announced key and not bound to another device. While the control
key is unbound it signs only the grant that binds it (approval key hash equal
to the control key hash, for a device that announced that key); any other
grant it signs is invalid (`control_key_unbound`), so clients post the
enrolling device's self-grant first. A valid grant binds its approval key to
its device. The server never binds the root key to a device. The suite rule
applies only to a grant being posted: a replay (the server's verdict or a
client's) never compares a stored grant's suites with the device's current
registration. A device is approved while its latest valid grant is unexpired
and the device is not revoked.

Reads (`src/api-serverless/src/e2ee/e2ee-pq-state.ts`) verify no signature.
A stored grant stays valid: only grants valid when posted are stored, each
validated and stored under the profile's lock with the device rows locked; a
revocation takes the same lock and writes `revoked_at` after the profile's
latest grant (see revocations above), so it never reaches back to or before
a stored grant; and announcements are write-once. Reads check expiry and revocation. Each `ApiE2eeDevice` carries `approval_public_key`
and `pq`: the latest grant under the profile's current enrolment with the
server's `approved` verdict (no signature), or null. `GET /e2ee/me` adds
`pq_enrolment_id` and `pq_cutoff_at`. `GET /e2ee/profiles/{profile_id}/pq`
returns what a client needs to verify for itself: the current enrolment,
earlier ones, every grant under the current enrolment with its signature,
and the devices the chain needs with their announcements: active devices
(unrevoked and unexpired) and every device a current grant names, revoked or
not. A device missing from the record is unknown to clients and never
approved (contract v1.5 section 13).

The API reads `/e2ee/me` and each profile proof in separate repeatable-read
transactions. Each response reflects a single database snapshot. Device
discovery remains available for verification, including pending devices.
A device in the discovery list may still be ineligible for a new group.

**Claims and roster changes**

- Enrolment immediately requires a current post-quantum approval to claim
  a device, to create a new group, to add it to the roster, or to restore it
  through roster repair. A missing approval on group creation, addition
  or repair returns `400 E2EE_BAD_REQUEST` with reason `pq_approval_required`.
  Until the cutoff, profiles that have yet to enrol continue to work.
- With `pq_aware: true`, clients verify the approval chain. Older clients
  cannot claim devices for a profile with a historical replacement.
  Neither kind of client receives unapproved devices for an enrolled profile.
- From `E2EE_PQ_CUTOFF`, claims and `roster_add` require approval for
  every profile. A repair still permits the requester's own devices for
  an unenrolled profile. An unenrolled creator can start a self-only group.
  Registration is unchanged.
- Claims hold shared locks on target profiles. Roster updates lock every
  added device's profile, even for existing members. The server rechecks
  eligibility after database reads and before commit. A failed claim rolls
  back the one-time package deletion. A refused addition leaves the group
  epoch unchanged. Existing MLS members still need a client-side removal
  commit to lose access to future messages.

There is no wallet reset switch. While first enrolment is paused, all new
legacy writes including replacements return `409 E2EE_PQ_CONFLICT`
(`enrolment_disabled`). When enabled the legacy route still refuses a new
binding (`first_enrolment_required`) or replacement (`enrolled`). An exact
current retry still reads the stored record. Historical superseded enrolments
remain readable, and their grants confer no approval. If someone loses all
approved devices and the recovery code, they cannot recover the authority to
approve another device. A wallet signature alone cannot restore it.

A new approval key, enrolment or grant sends a best-effort `E2EE_PQ_CHANGED
{ profile_id }` to the profile and the profiles sharing a roster with it.
A new private request and its signed receipt wake only the owner's
authenticated WebSocket connections. The hint contains the profile ID alone.
A disconnected client sees `pq_first_enrolment_pending` on its next
`GET /e2ee/me`. A hint or a status read never acknowledges delivery.

Ordinary PQ writes share a limit of 120 per profile per hour. The first
request service limits status reads separately. Valid signed writes and
valid cancellations each use a separate per-actor allowance. Contract wallet
checks have a separate RPC budget for each caller, actor and operation.
An invalid signature cannot spend the signer's cancellation allowance. A revoked
device whose approval key a grant bound is kept past the 365-day retention,
because its revocation time decides which later grants its key could sign.

Metric: at most once per UTC day across all API instances (claimed through
`e2ee_rate_counters`, tried on the write path), an EMF line in `6529/E2EE`
reports `PqActiveProfiles` (profiles with a device seen in the last 30
days), `PqEnrolledProfiles` (of those, with a current enrolment) and
`PqEnrolledShare` (percent).

`@noble/post-quantum` ships ES modules only. The API bundle (esbuild) turns
it into CommonJS like any other dependency, and Node 22.12 and later can
also `require()` it directly. Jest runs the backend as CommonJS, so
`jest.config.ts` sends `@noble/post-quantum` and the `@noble` 2.x packages it
imports, and nothing else in `node_modules`, through
`scripts/jest-esm-to-cjs.cjs` (esbuild, format `cjs`).

### First enrolment refusal reasons

The versioned inbox and both writes use the following reason codes.
The legacy write can also return `first_enrolment_required`.
Select local screen text from the error code and `reason`, never from
the developer message. Field validation (`E2EE_BAD_REQUEST`) and rate
limits (`E2EE_RATE_LIMITED`) use the error code alone. Ordinary
authentication and permission failures still apply. A missing verified
caller identity cannot share a fallback read allowance.
See `x-6529-e2ee-first-enrolment-reasons` in the OpenAPI document.

#### E2EE_PQ_CONFLICT

| Reason                       | Developer message                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `acknowledgement_too_late`   | The confirmation wait would reach or exceed request expiry                         |
| `actor_not_eligible`         | The actor cannot cancel this request                                               |
| `backup_changed`             | The active backup differs from the proposed backup                                 |
| `confirmation_too_early`     | The confirmation wait has not elapsed or the confirmation challenge is unavailable |
| `enrolled`                   | The profile already has a different post-quantum enrolment                         |
| `enrolment_disabled`         | Post-quantum enrolment is currently disabled                                       |
| `first_enrolment_required`   | Use a reviewed first enrolment request                                             |
| `independent_proof_required` | The request requires an eligible independent wallet or device                      |
| `notice_already_received`    | An actor has already acknowledged the notice                                       |
| `notice_not_received`        | The confirming actor has not acknowledged this notice                              |
| `notice_unavailable`         | The stored notice is unavailable                                                   |
| `primary_too_recent`         | The primary wallet lacks 48 hours of verified continuity                           |
| `primary_wallet_required`    | The proposal must use the current primary wallet                                   |
| `request_changed`            | The request or its identity snapshot has changed                                   |
| `request_limit`              | The first enrolment request limit has been reached                                 |
| `request_not_pending`        | The specified request is no longer pending                                         |
| `request_not_ready`          | The request is outside its confirmation window                                     |
| `request_pending`            | A different first enrolment request is pending                                     |
| `request_used`               | The request identifier has already been used                                       |
| `stale_challenge`            | The signed challenge does not match the current action                             |

#### E2EE_BAD_PQ_ENROLMENT

| Reason                        | Developer message                                                   |
| ----------------------------- | ------------------------------------------------------------------- |
| `action`                      | The post-quantum enrolment is invalid (action)                      |
| `contract_wallet_unavailable` | The post-quantum enrolment is invalid (contract_wallet_unavailable) |
| `control_key_not_listed`      | The post-quantum enrolment is invalid (control_key_not_listed)      |
| `device_keys`                 | The post-quantum enrolment is invalid (device_keys)                 |
| `device_not_active`           | The post-quantum enrolment is invalid (device_not_active)           |
| `device_set`                  | The post-quantum enrolment is invalid (device_set)                  |
| `first_enrolment_request`     | The post-quantum enrolment is invalid (first_enrolment_request)     |
| `hash_format`                 | The post-quantum enrolment is invalid (hash_format)                 |
| `issued_in_future`            | The post-quantum enrolment is invalid (issued_in_future)            |
| `issued_too_long_ago`         | The post-quantum enrolment is invalid (issued_too_long_ago)         |
| `key_type`                    | The post-quantum enrolment is invalid (key_type)                    |
| `nonce`                       | The post-quantum enrolment is invalid (nonce)                       |
| `nonce_reused`                | The post-quantum enrolment is invalid (nonce_reused)                |
| `previous_root_key_hash`      | The post-quantum enrolment is invalid (previous_root_key_hash)      |
| `profile`                     | The post-quantum enrolment is invalid (profile)                     |
| `same_keys`                   | The post-quantum enrolment is invalid (same_keys)                   |
| `signature_format`            | The post-quantum enrolment is invalid (signature_format)            |
| `signer_mismatch`             | The post-quantum enrolment is invalid (signer_mismatch)             |
| `time_format`                 | The post-quantum enrolment is invalid (time_format)                 |
| `wallet_format`               | The post-quantum enrolment is invalid (wallet_format)               |
| `wallet_not_in_profile`       | The post-quantum enrolment is invalid (wallet_not_in_profile)       |
| `zero_key_hash`               | The post-quantum enrolment is invalid (zero_key_hash)               |

## Ordering rules

- Each group has one sequence (`seq`) shared by entries and messages.
  Writers lock the group row (`select ... for update`) as the first statement
  of their transaction, so sequence assignment, epoch advance and roster
  changes are serialized per group.
- An entry (commit or proposal) for epoch n is accepted only if n is the
  current epoch, its Ed25519 signature verifies under the stored
  `pub(K_n)` over `entry_digest`, `entry_hash = keccak256(data)` and
  `len(data)` is an entry bucket.
- The first valid commit for an epoch wins. A later one gets
  `409 E2EE_EPOCH_CONFLICT` with `current_epoch`. Two database constraints
  back this up: the unique index on `e2ee_log (group_handle, commit_epoch)`
  (set only for commits) and the primary key of `e2ee_group_epochs`.
- A commit advances the epoch and stores `next_commit_key` as `pub(K_n+1)`.
- Application messages are accepted only for the group's current epoch;
  otherwise `409 E2EE_EPOCH_STALE` with `current_epoch`. Content is therefore
  never accepted under a key that a removed member still holds.
- A proposal may only remove devices of the proposer's own profile (a leave).
  Its devices get `removed_epoch = n + 1`, like a commit removal, so they can
  still read the leave proposal and the commit that removes them; they leave
  the current roster at once, so they receive no further WebSocket hints or
  wakes and cannot send. At most 64 proposals per epoch.
- `roster_add` devices must be active. A profile that is new to the roster
  must pass the caller's policy (below); otherwise the whole entry is
  rejected with `E2EE_POLICY` or `E2EE_BLOCKED`.
- Roster repair (`POST .../roster`) replaces the roster with the members'
  MLS view; it is signed by `K_epoch` over the sorted device keys. Removals
  take effect at the current epoch. A repair cannot re-add a device whose last
  roster row ended with its own profile's leave proposal, or a device of a
  profile that left and has no device in the roster, unless the requester is
  that profile (`403 E2EE_FORBIDDEN`); the members must commit the removal
  instead. Each roster row records how it ended (`commit`, `leave`, `revoke`
  or `repair`).

## Delivery windows

A device reads log items whose epoch lies in one of its roster windows
`[joined_epoch, removed_epoch)`. A commit that adds a device sets
`joined_epoch = n + 1`, so the adding commit itself is excluded; a removing
commit sets `removed_epoch = n + 1`, so the removed device still sees the
commit that removed it but nothing later. A device that was never in the
roster gets `404 E2EE_NOT_MEMBER`, whether or not the group exists.

## Policy

For "caller adds or claims target" (claims, eligibility, `roster_add` of new
profiles, roster repair additions), E2EE uses the platform's shared DM
admission, `DirectMessageAdmissionService`
(`src/api-serverless/src/direct-messages/`), the same rules legacy DMs use:

1. The caller has blocked the target: `BLOCKED` (`E2EE_BLOCKED`). This is the
   only case reported as a block, because the caller can undo it.
2. The target has blocked the caller: `POLICY` (`E2EE_POLICY`) with reason
   `DM_RECIPIENT_NOT_ACCEPTING`, exactly like a `NOBODY` policy, so the block
   is never disclosed.
3. The target's DM policy: `EVERYONE`; `PEOPLE_I_FOLLOW` (the target follows
   the caller); `NOBODY`; or `GROUP_MEMBERS` (the caller is a member of the
   target's chosen group, or the target follows the caller while
   "people I follow can always message me" is on; a missing or hidden group
   falls back to people the target follows).
4. `NO_DEVICES` when an admitted target has no active device.

Eligibility results carry the shared reason code (`DM_RECIPIENT_NOT_ACCEPTING`,
`DM_RECIPIENT_PEOPLE_I_FOLLOW_ONLY`, `DM_RECIPIENT_GROUP_MEMBERS_ONLY`,
`DM_SENDER_BLOCKED_RECIPIENT`) for `POLICY` and `BLOCKED`, and `E2EE_POLICY`
and `E2EE_BLOCKED` errors carry it as `reason`. Roster additions evaluate
admission inside the roster transaction with the recipients' profile rows
locked. Group membership is evaluated with the platform group eligibility
rules at that time; eligibility probes may reuse a membership result for 30
seconds. A claim with `group` skips admission for profiles already in that
group's roster, provided the claimer device is in it too; the caller's own
profile always skips it.

## Limits and quotas

| Limit                                     | Value                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Active devices per profile                | 10 per grant version seen in the last 30 days (see below)                                                                                  |
| Unclaimed one-time KeyPackages per device | 100 (`409 E2EE_KEY_PACKAGE_LIMIT` beyond)                                                                                                  |
| KeyPackage size                           | 8 KiB (an X-Wing KeyPackage is about 2.7 KiB)                                                                                              |
| Entry data                                | an entry bucket, at most 2 MiB                                                                                                             |
| Entry plus Welcome plus ratchet tree      | 3.25 MiB raw together (the request stays under the 5 MB JSON limit); the Welcome gets what the entry leaves, at least 1.25 MiB             |
| Message data                              | a message bucket, at most 64 KiB                                                                                                           |
| Attachment                                | at most 25 chunks of 1 MiB plaintext (each chunk at most 1 MiB + 16 bytes of ciphertext)                                                   |
| Attachment storage per uploading profile  | 200 MiB declared bytes per rolling 24 h (`429 E2EE_RATE_LIMITED`), 1 GiB live (`413 E2EE_TOO_LARGE`)                                       |
| Log and welcome ciphertext per profile    | 256 MiB per UTC day (`429`)                                                                                                                |
| Messages                                  | 120 per minute per device                                                                                                                  |
| Entries                                   | 12 per hour per group in production, 30 on staging, or `E2EE_ENTRIES_PER_GROUP_PER_HOUR` (counted after the commit-key signature verifies) |
| Roster repairs                            | 60 per hour per group                                                                                                                      |
| Claims                                    | 120 per hour per caller profile; 30 per hour per target device (over the device limit, only its last-resort KeyPackage is returned)        |
| Group creations                           | 200 per day per profile                                                                                                                    |
| Attachment uploads                        | 100 per day per profile                                                                                                                    |
| Eligibility checks                        | 600 per hour per profile                                                                                                                   |
| Reports                                   | 100 per day per profile                                                                                                                    |

The device limit counts active devices (not revoked, not expired) of the
same grant version whose `last_seen_at` (or, when unset, `created_at`) is
within the last 30 days (`E2EE_DEVICE_LIMIT_IDLE_WINDOW_MS`). Registration and
renewal set `last_seen_at`, and every request a device makes as itself
(`requireOwnActiveDevice`: group, log, welcome, message, KeyPackage, claim,
attachment and backup routes) refreshes it at most every 5 minutes. A device
idle for longer stays active, keeps its roster memberships and can resume at
any time; it only stops blocking the enrolment of another device. Renewing an
active device keeps its slot whatever its last-seen time. `GET /e2ee/me` marks
each device with `counts_toward_limit`.

Rate limits are fixed-window counters in `e2ee_rate_counters` (works without
Redis and in every Lambda instance). Reads use the primary pool so ordering
checks never act on replica lag.

## Storage of attachments

Chunk bytes sit behind one interface, `E2eeBlobStore`
(`src/e2ee/e2ee-blob-store.ts`), with a MySQL and an S3 implementation; a
content-addressed store (P51 DN9) would be a third. Blob rows and chunk sizes
always stay in MySQL, because quotas, completion and retention read them
under row locks. Each blob records its `storage` when it is created, and for
S3 the exact `storage_location` (`s3://<bucket>/<prefix>`), so
`E2EE_BLOB_STORE` decides where new blobs go and existing blobs keep being
served from where they are. A blob is read or deleted only when the
configured S3 location equals its recorded one; otherwise it answers `503
E2EE_STORAGE_UNAVAILABLE` and its objects are left untouched. Changing the
bucket or prefix of an environment with S3 blobs therefore makes them
unavailable until the old settings are restored; it never points the API
at the wrong objects. The API does not change: clients upload and
download the same opaque ciphertext chunks through `/e2ee/blobs/...`.

- **MySQL** (`mysql`, the default): chunk bytes in `e2ee_blob_chunks.data`.
- **S3** (`s3`): each chunk is a private object at
  `<E2EE_BLOB_S3_PREFIX>/<blob_id>/<index>`. Objects carry no ACL (the bucket
  enforces owner-only objects and blocks public access), are written with
  SSE-S3 (`AES256`) and a SHA-256 checksum that S3 verifies on upload and the
  SDK verifies on download, and are never served through a CDN. Chunk rows
  keep only the size.

Chunks stream through the API rather than through presigned URLs. The
request shape stays the same, every read keeps its per-request checks
(active own device, roster history, complete blob, attachments switch), the
upload size and quota checks stay in the same transaction as the write, and
no bearer URL can outlive a device revocation or leak through logs. Chunks
are at most 1 MiB, well inside the Lambda payload limit.

The chunk upload writes the object while holding the blob row lock and then
records the size; if S3 fails nothing is recorded, and if the transaction
fails the same key is overwritten on retry. Incomplete uploads stop
accepting chunks (`404`) ten minutes before retention may delete them, so a
late chunk can never land after retention removed the blob's objects. A missing object answers `404
E2EE_NOT_FOUND` (logged as a warning). Storage that is misconfigured or
unreachable answers `503 E2EE_STORAGE_UNAVAILABLE` and is logged without any
chunk bytes: an invalid `E2EE_BLOB_STORE`, `s3` without a valid bucket and
prefix, an S3 blob while the S3 settings are missing or name another
location, or an S3 error other than a missing key (a missing bucket
included). Database errors are never turned into this code. New uploads are
refused before they count against the daily upload limit; they never fall
back to MySQL. MySQL blobs keep working while only the S3 settings are
broken.

The quotas above apply to declared bytes whatever the storage. Blob
retention runs on every attachment upload (five expired or abandoned blobs
per pass, MySQL and S3 blobs selected separately so a failing store cannot
stall MySQL retention) and in the general opportunistic pruning: the stored
bytes go first (S3 objects deleted by key, which needs no listing because
chunk indexes are always below `chunk_count`), then the rows, which are
re-read under a row lock and deleted only if they still name the place the
bytes were deleted from. If S3 cannot delete, the rows stay for the next
pass (logged as an error), so no object is ever orphaned.
`E2EE_ATTACHMENTS_ENABLED=false` remains the kill switch.

### Moving existing blobs to S3

The operator-only `dbMigrationsLoop` scope `e2ee-blobs-to-s3` copies
complete MySQL blobs to S3. It never runs from the deploy workflow or the
schedule; invoke it directly:

```bash
# dry run: counts what would move, reads the bucket (HeadBucket), writes nothing
aws lambda invoke --function-name dbMigrationsLoop --region <region> \
  --cli-read-timeout 960 --cli-binary-format raw-in-base64-out \
  --payload '{"schema_scope":"e2ee-blobs-to-s3"}' response.json
# live: copy, verify and switch
aws lambda invoke --function-name dbMigrationsLoop --region <region>   --cli-read-timeout 960 --cli-binary-format raw-in-base64-out   --payload '{"schema_scope":"e2ee-blobs-to-s3","live":true}' response.json
```

Optional fields: `limit` (blobs per run, default 200, at most 2000) and
`bucket`, `prefix`, `region` (default: the `E2EE_BLOB_S3_*` settings of the
Lambda; pass the API's values explicitly when `dbMigrationsLoop` does not
have them). The location is validated exactly as the API validates it,
including the stage segment, and a live run refuses a location that differs
from the Lambda's own valid `E2EE_BLOB_S3_*` settings.

For each blob it checks the chunk rows against the blob row, uploads every
chunk with a SHA-256 checksum, reads every chunk back and compares hashes,
then in one transaction (re-checked under the row lock) marks the blob `s3`
at the target location and empties its MySQL chunk bytes. A blob whose copy
does not verify is reported, left on MySQL, and its copies are removed; a
blob that retention deleted meanwhile has its copies removed. Blobs within a
day of their 365-day retention are left to retention. A run stops starting
new blobs after ten minutes (inside the 900-second Lambda timeout) and
reports `more`. `dbMigrationsLoop` runs one invocation at a time, so do not
run the migration while a `dbMigrationsLoop` deployment is in progress. The run is idempotent: switched blobs are never selected
again and a blob that failed midway is copied again to the same keys.
Incomplete uploads are left alone (they complete on MySQL and move on a
later run, or expire after 24 hours). The response reports the inventory
before the run, `examined`, `migrated`, `bytes`, `vanished`, `failures` and
whether `more` blobs remain; repeat until `more` is false. InnoDB does not
return the freed space to the operating system on its own; run
`OPTIMIZE TABLE e2ee_blob_chunks` in a quiet window if that matters.

## Encrypted message-history backups

Optional, per profile. The client encrypts its own decrypted message history
(message content, display metadata, attachment references and their keys;
never MLS state) under a random 256-bit backup key and uploads ciphertext
chunks. The backup key is wrapped by the user's recovery code (256-bit,
shown once on the client) into an opaque _envelope_ that the server stores
with the generation. The server never receives plaintext, the backup key or
the recovery code, and cannot open the envelope (the code is not guessable,
so no guess limiting is needed).

- **Generations.** `POST /e2ee/backups` creates a _pending_ generation with a
  client-chosen random `backup_id` and envelope; any older pending
  generation of the profile is deleted. `POST .../activate` makes it the
  active one and deletes every other generation (used to rotate the recovery
  code together with the backup key). Retrying activation for the current
  generation leaves a pending rotation intact. A profile has at most one active and
  one pending generation; a pending generation that is never activated is
  pruned after 24 hours.
- **Chunks.** `POST .../chunks` appends one ciphertext chunk; the server
  assigns the next `seq`. Lengths must be one of the buckets 4, 16, 64 or
  256 KiB or 1 MiB (the client pads). `GET .../chunks` lists
  `{seq, size, created_at}`; `GET .../chunks/{seq}` returns the bytes.
  `POST .../compact` deletes chunks up to `through_seq` after the client
  re-uploaded a snapshot.
- **Delete.** `DELETE /e2ee/backup` deletes every generation and chunk of the
  profile. Saved codes can no longer open history stored on this server.
  A saved code that derives the enrolled root can still authorize recovery.
- **Quota and limits.** 256 MiB of backup ciphertext per profile across its
  generations (413 `E2EE_BACKUP_QUOTA`), 10,000 chunks per generation, 3,000
  chunk uploads and 1 GiB per profile per UTC day, 50 new generations per
  profile per day, envelope at most 8 KiB.
- **Authorization.** Profile JWT (no proxies). Writes (create, append,
  activate, compact) name an active device of the caller. Device status is
  checked again under the profile lock before changing backup metadata.
  A device identifier alone is no proof of key possession. Reads and
  delete-all still require only the profile.
- **What the server sees.** Which profile has a backup, generation ids and
  times, chunk counts, padded chunk sizes and upload times, which device
  uploaded each chunk, and the envelope size. Not message content, contacts,
  group names or keys.
- **Storage.** Chunk metadata is in `e2ee_backups` and `e2ee_backup_chunks`;
  the bytes go through the `E2eeCiphertextStore` interface
  (`src/e2ee/e2ee-ciphertext-store.ts`), whose MySQL implementation writes
  `e2ee_ciphertext_objects`. An S3 implementation can replace it without API
  changes: objects are written before the metadata that references them
  commits, and deleted only after the metadata delete committed.
- **Kill switch.** `E2EE_BACKUPS_ENABLED=false` (on by default; the routes
  also need `E2EE_DMS_ENABLED`) makes the backup routes return 404
  `E2EE_BACKUPS_DISABLED` before any database access.

The client format (key derivation, envelope and chunk layout, restore and
merge rules) is documented in the frontend repository.

## Retention

Pruned opportunistically by the API (about one write in 100, batches of at
most 100 rows), with no new Lambda: messages after 90 days, entries after 180
days, welcome deliveries after 30 days (and the welcome once no delivery
remains), complete attachments after 365 days and incomplete uploads after
24 hours (S3 objects deleted before their rows), KeyPackages at expiry, revoked devices 365 days after revocation
(except a device whose post-quantum approval key a key grant bound),
rate counters after 2 days, wake throttle rows after 1 day, and reports
after 180 days unless trust and safety placed them on hold. Group, epoch
key and roster rows (small delivery metadata) are kept, and so is the report
access log, which holds ids only.

## Unencrypted DMs (D146)

Plaintext DM waves are not part of this service. Members can export their
own history, and will be able to move it into an encrypted chat as messages
labelled imported and unauthenticated; on 2026-12-01 the plaintext copies
are deleted from 6529.io, backups included, except anything 6529 is legally
required to keep. See
[legacy-dm-deletion-runbook.md](./legacy-dm-deletion-runbook.md).

## Reports and trust and safety

Reports are for severe or illegal harm only. `reason` must be one of
`CHILD_SEXUAL_ABUSE_MATERIAL`, `CREDIBLE_THREAT_OF_VIOLENCE`,
`NON_CONSENSUAL_INTIMATE_IMAGERY` or `DOXXING`. Ordinary moderation of
encrypted conversations is out of scope by design: there is no scanning and
no moderator key. Blocking people, leaving or muting chats and the "Who can
message you" setting are the everyday tools.

- A report carries only the one message the reporter selected, its body as
  they decrypted it, and the sender's inner device signature, which the API
  verifies (`verified`). Nothing else in the conversation is revealed.
- Reports are stored in `e2ee_reports`. They never reach wave moderators or
  an AI provider, and no log, wave or notification carries their content.
- The content moderators review them: the same people, with the same check
  (`isModerationDeveloper`, membership in the 6529 Dev Team group), as the
  content-moderation queue, and in the same place (an "Encrypted reports" tab
  on `/content-moderation`). Members of the group named by
  `E2EE_TRUST_AND_SAFETY_GROUP_ID`, when it is set, may also read them. They
  use the trust-and-safety routes (newest first, paged by `before` plus
  `before_id`, so reports sharing a timestamp are never skipped or repeated)
  and can place a report on hold so retention keeps it. Every list, read,
  hold and release is written to `e2ee_report_access_log` (viewer, action,
  report ids, time) before the response is sent; a hold change and its log
  row commit in one transaction. Proxies are rejected.
- Anyone else gets `403 E2EE_FORBIDDEN` ("Moderator access is required").

## WebSocket hints and push wakes

After a transaction commits, the API sends best-effort WebSocket frames to the
primary connections of the affected profiles. Failures never fail the request.

| Type                  | Data                                                                                   | Recipients                                                 |
| --------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `E2EE_GROUP_EVENT`    | `{ group, seq, epoch, type, item? }`, `item` only when it serializes to at most 16 KiB | Roster profiles (for entries, before and after the change) |
| `E2EE_WELCOME`        | `{ device_key, welcome_id, group }`                                                    | Target device's profile                                    |
| `E2EE_DEVICE_ADDED`   | `{ profile_id, device_key }`                                                           | Owner and profiles sharing a roster                        |
| `E2EE_DEVICE_REVOKED` | `{ profile_id, device_key }`                                                           | Owner and profiles sharing a roster                        |
| `E2EE_ROSTER_CHANGED` | `{ group, epoch }`                                                                     | Roster profiles after a repair                             |
| `E2EE_PQ_CHANGED`     | `{ profile_id }`                                                                       | Owner and profiles sharing a roster                        |

Content-free wakes use the existing `firebase-push-notifications` queue with
the message `{ "type": "e2ee_wake", "profile_ids": [...], "reason":
"message" | "added" }`. For a message, `pushNotificationsHandler` sends
title `New encrypted message` and body `Open 6529 Mobile to view` in production
or `Open 6529 Staging to view` on staging. If another profile shares the same
device and push token, the title is prefixed with the recipient's handle, for
example `[alice] New encrypted message`. The handler uses the loaded
`NODE_ENV` (`development` for staging, `production` for production), independently
of Sentry monitoring configuration. For an invitation
it sends title `6529` and body `You were added to an encrypted chat`. Both
send no image and include data `{ redirect: "e2ee", target_profile_id, target_profile_handle,
notification_id: "e2ee" }`, without the badge field. It names no sender,
group or text, honours the profile's "Direct messages" notification
preference, and removes unregistered tokens. Wakes are hints and are not
retried after a send. The API sends at most one wake per (profile, group) per
60 seconds; `reason: "added"` goes to profiles new to a roster, `message` to
notify-hinted roster profiles other than the sender. The in-app feed records the
sender, opaque chat handle, and message sequence independently of the push
cooldown. Message previews come only from the exact referenced sequence in the
recipient device's local history. Entries without a sequence or a locally
readable message stay generic; enabling a new device does not transfer older
history or backfill notification entries that were never created.

## Residual powers of 6529.io as orderer

Encryption keeps content away from the server, but the orderer keeps real
powers until the log moves to the chain:

- It can stall or refuse to sequence key changes and messages, and it can
  deny service outright.
- It can withhold or reorder delivery to some members. Members detect this
  through epoch fingerprints (safety codes) and the hash-chained log.
- It sees group metadata: which groups exist, roster device and profile ids,
  join and leave times, group sizes, activity timing, notify hints and IP
  addresses.
- It maps wallets to profiles and handles. A substitution there could present
  an attacker's device as a known person; members see wallet addresses and
  safety codes to check.
- It cannot read content, forge membership changes, or add a device: commits
  must be signed by the epoch commit key that only members can derive, and
  every leaf needs a wallet-signed grant that members verify themselves.

The MLS implementation lives in the clients (OpenMLS). No public third-party
audit of OpenMLS exists; the owner decided to ship without one (D110). Pinned
versions and OpenMLS security advisories are the safeguard.

## Implementation choices

- The welcome acknowledgement schema `ApiE2eeAck` carries an optional
  `acknowledged` field so the generators emit a model; the server returns
  `{}`.
- Creating a group that already exists returns the record when the request
  is an identical retry by the creator; otherwise it is `409 E2EE_EPOCH_CONFLICT`.
- `E2EE_KEY_PACKAGE_LIMIT` (409) and `E2EE_FORBIDDEN` (403, proxies, callers
  without a profile, proposals removing others, repairs undoing a leave,
  non-uploader blob writes) and `E2EE_BAD_REQUEST` (400, malformed input) are
  additional codes.
- Proposal removals use `removed_epoch = n + 1` (contract v1 said `n`), at the
  request of the client engine, so leavers can read their leave and its
  commit.
- `POST /e2ee/devices/lookup` (`ApiE2eeDeviceLookupRequest` with
  `profile_ids` up to 200 and `device_keys` up to 500, answering
  `ApiE2eeDeviceLookupResponse { devices }`) is an addition to contract v1 so
  clients can verify a whole group's grants in one request.
- A report is stored even when its signature fails; `verified` is true only
  when the sender's inner signature verifies and the sender device was in the
  group's roster at some point.
- `E2EE_STORAGE_UNAVAILABLE` (503) reports misconfigured or unreachable
  attachment storage; see Storage of attachments.

## Deployment

Deploy `dbMigrationsLoop` first (creates the tables), then
`pushNotificationsHandler` (understands `e2ee_wake` before anyone sends it),
then `api`. The frontend follows the API.

S3 attachment storage adds the `e2ee_blobs.storage` column (default `mysql`)
and the `e2ee-blobs-to-s3` scope: deploy `dbMigrationsLoop` (full entity
sync) before `api`, because the API writes the column. Retention runs only
in the API, so no other loop is involved. To switch an environment: set
`E2EE_BLOB_S3_BUCKET`, `E2EE_BLOB_S3_PREFIX` and `E2EE_BLOB_S3_REGION` on
`seizeAPI`, then `E2EE_BLOB_STORE=s3`, check an upload, then run the
migration (dry run first). To switch back, set `E2EE_BLOB_STORE=mysql` and
keep the S3 settings so blobs already in S3 stay readable.

Post-quantum device approval adds the tables `e2ee_pq_enrolments` and
`e2ee_pq_grants` and four nullable `e2ee_devices` columns. Deploy
`dbMigrationsLoop` (entity sync) before `api`, then the clients.

Keep `E2EE_PQ_ENROLMENT_ENABLED` explicitly `false` on every revision. Never
set it to `true` again. An older API could reopen direct enrolment. The
separate `E2EE_PQ_FIRST_REQUESTS_ENABLED` defaults to `false`. Leave it off
until the owner approves the new flow and compatible clients are available.
Install the owner-approved request and revision tables and their identity
revision triggers before the API. Verify the migrations Lambda's
`SCHEMA_SYNC_DESTRUCTIVE_GUARD=block` before full sync. Under
`GET /e2ee/me`, legacy `pq_enrolment_enabled` stays false. Require
`pq_first_enrolment_version` equal to 1, boolean
`pq_first_enrolment_enabled` true and matching private inbox state. Old
API versions cannot establish reviewed enrolment. Set
`E2EE_PQ_FIRST_REQUESTS_ENABLED` explicitly to `false` to pause and refresh
all warm API instances. Drain older
versions before relying on this control. Never run an older writer.

Keep `E2EE_PQ_CUTOFF` unset until all
chat clients offer enrolment. Verify the date before setting it. Clients
keep the earliest cutoff they have seen. Moving an early date later on the
server cannot undo it on those devices. The owner policy puts the cutoff seven days
after the latest launch on 6529.io, Desktop and any independently bundled
phone clients. Record that time explicitly before changing the setting.

The rebuild check retains `e2ee_devices`, `e2ee_pq_enrolments`,
`e2ee_pq_grants`, `e2ee_pq_requests` and `e2ee_pq_identity_revisions`
as EXEMPT. Restore all five consistently from backups. After enrolment begins, a
rollback to a pre-approval API would remove server enforcement. Preserve
these records and roll forward with a compatible API.
