# Architecture Overview

This backend is a serverless, database-centered TypeScript system for 6529.io.
The main runtime pieces are:

- A single public API Lambda (`seizeAPI`) running Express.
- Many independently deployed background Lambdas for chain ingestion, derived data, media processing, notifications, and operations.
- MySQL as the source of truth.
- Redis as shared cache, rate-limit, dedupe, and short-lived coordination storage.

Legacy all-wave eligibility cache misses use a per-profile Redis lease so API
instances share one computation. Followers wait for a version-validated result
or a new lease, with a 12-second request budget. Owner-checked Lua publication
and a per-profile invalidation marker prevent stale owners from publishing
after lease replacement or explicit invalidation. See
[eligible-groups-coordination.md](eligible-groups-coordination.md).

- SQS and EventBridge as the async execution fabric.
- S3, CloudFront, Arweave, Ethereum/RPC providers, Firebase, Sentry, CloudWatch, Discord, and SNS around the core.

Cookie-consent country checks prefer the WAF country header on REST API Gateway
requests, with FindIP retained as a permanent fallback. Before deploying this
code in an environment, configure every WAF Allow path to overwrite the header.
This changes the geolocation source without changing sanctions enforcement,
EU/EEA classification or the response contract. See [country checks](country-check.md).
Only the `api` service needs deployment.

The six Sharp media packages also accept the exact direct-invocation payload
`{"operator_action":"verify_media_dependencies_v1"}` for release diagnostics.
This IAM-invoked path runs fixed synthetic codec operations in memory and
returns native versions before entering database, queue, storage or notification
processing. It adds no HTTP route; ordinary SQS, schedule and API Gateway
events keep their existing handlers. This lets operators verify each deployed
Lambda, including production-only media resizing and the three rememes
functions, without invoking whole production loops.
The resizer's HTTP API uses AWS_PROXY payload 1.0 without request templates;
request bodies remain inside the HTTP event envelope and cannot become this
top-level operator payload.

## Decision vote detail reads

The existing drop voter, vote-history, summary, and CSV endpoints resolve native
Decision submissions using their stored `COMPETITION` type outside the legacy
GET compatibility scope. Their entry lookup independently enforces the Decision
and parent wave's read permissions. This keeps standalone Decisions and migrated
original-primary Decisions on the same native vote source even when older GET
projections present their content as `CHAT` or `PARTICIPATORY`. Winner voter
lists and exports use the saved snapshot for that entry's decision; active RANK
summaries use current signed allocations. No stored drop types are rewritten.

## Anonymous competition submissions

Native competition participation configuration can opt into
`anonymous_submissions`, defaulting to false and fixed after publication. Real
drop and entry ownership remains internal. Shared public read and delivery
policies replace unrevealed authors with an entry-specific anonymous profile;
author-filtered searches and profile activity exclude those entries before
pagination. Authenticated owners retain private management access. A saved
`won_at` reveals only that entry, including in rolling competitions; other
entries by the same author remain anonymous. User-submitted content and metadata
are retained as submitted. Unrevealed anonymous entries do not inherit account
blocks, preventing block-and-check identification; explicit drop hiding and
platform moderation remain effective. Related author notices bypass account
blocks and identity mutes only while their submitter remains anonymous;
ordinary actor, wave and notification-category filters remain effective.
Deleting an unrevealed submission retains
a withdrawn membership tombstone so historical author activity stays private.
Durable WebSocket drop-reference jobs apply the same public author policy
before recipient messages are materialized; policy failures retain the intent
for retry. Deploy `websocketOutboundHandler` with this guard before enabling
anonymous submissions through the API.
Author-signing proofs also contain wallet and device identifiers. The signed-event
reader checks drop visibility first, then withholds events and grant proofs for
unrevealed entries unless the viewer has private owner read access. Winning and
ordinary entries retain their existing proofs; stored signatures stay intact.

The existing API, push notifications, Help Bot reply worker and media sanitizer
share the identity presentation policy, including nested quote/reply and
WebSocket fallback payloads. New drop
uploads use random public object paths and keep ownership in existing private
upload records. Legacy owner-bearing upload paths remain compatible for public
submissions; anonymous entries require a fresh upload instead. Privacy decisions read the writer database to
avoid exposing identities while a read replica catches up. A missing freshly
committed membership would otherwise be mistaken for a public entry, even on
connectionless reads. Every drop reader checks membership for the entire batch,
including ordinary-looking chat drops: the legacy GET facade presents native
sibling competition content as chat, so its projected drop type cannot establish
whether an author is public. Push delivery batches unique entry IDs once per recipient
batch, and WebSocket delivery batches embedded entries once per broadcast,
skipping empty audiences. Request-local deduplication never survives a transaction
or crosses viewers. Competition vote activity is an uncached viewer-scoped REST
response; its frontend query key includes the connected and proxy profiles.
The feature uses
existing JSON configuration and winner records, without a new schema, queue,
Lambda or environment variable. Deploy affected backend delivery workers and
the video conversion invoker's compatible media-path reader before the API
accepts the new setting, then deploy the frontend creation control.

## Main Stage artwork trait validation

Enabled Main Stage decisions publish their artwork trait rules on the competition
resource. The API uses the same validator for the read-only trait preflight and
the signed entry command. Artist, title, description, meme name, palette, and
card points require a valid value. Optional card text fields default to `No` and
omitted yes/no traits default to `false`. API clients omit skipped keys; supplied
metadata strings still follow the shared nonblank and length rules. The entry
command authenticates the original signed request and records both that payload
and the effective stored metadata.

The staging API enables the policy by default when the configured API URL is
`api.staging.6529.io` and the runtime is in development mode. The production API
uses the existing behavior until `MAIN_STAGE_TRAIT_VALIDATION_ENABLED=true` is
explicitly set. Setting it to `false` disables both rule publication and
validation. The policy applies to new entries. Existing entry content and mint
claims retain their prior metadata.

## Meme collaborator invitations

Artwork submissions retain one author, voting result and minting claim. The API
stores invitation status and the artwork/terms snapshot in `meme_collaborations`
and `meme_collaboration_invitations`, created by entity synchronization. Only
the invited identity can accept or decline; a proxy cannot consent. Acceptance
is final. Invitee acceptance saves a nullable, submission-specific artist credit name (up to 200 characters) separately from the profile handle. Old clients without the field save their handle; older accepted records retain handle fallback. Pending identities are visible only to the submitter and their own
invitee. Public drop V1/V2 mappings expose accepted collaborators and derive
artist/profile/Collab metadata from those records.

Native MAIN_STAGE decision transactions lock the same
collaboration row used by acceptance, save the accepted artist roster, and close
pending invitations. Claims Builder consumes that saved roster for initial
claim credits; pending invitations do not delay minting. Admins can edit all final claim credits, traits
and artwork in Craft. The Arweave API and uploader use the saved claim with
normal metadata/media validation, without consulting invitations or comparing
it with the collaboration snapshot. Admin edits do not change invitation status
or accepted-submission profile attribution. Existing submissions without a
managed record remain compatible.

Invitation, acceptance and author-cancellation notifications use the existing identity-notification
and push pipelines with cause `MEME_COLLABORATION`. New generated endpoints are
`GET /drops/{drop_id}/collaborations`,
`POST /drops/{drop_id}/collaborations` (submitter-only additions on actual ACTIVE
native MAIN_STAGE entries), and
`POST /drops/{drop_id}/collaborations/{invitation_id}/response`; both use the
existing wave visibility checks. Accepted identities participate in Main Stage
profile artwork queries, without changing submission ownership or allowances.
No new Lambda, queue, environment variable, or on-chain contract is introduced.

Invitation eligibility uses the exact native entry and MAIN_STAGE capability,
including designated siblings in other public hubs. Shared drop classification
and hub configuration grant no membership. New submission hooks receive only a
verified native content permit target or the locked original-primary target of
a new participatory command. New contexts snapshot terms from that competition
bound to the submission wave; saved consent and frozen credits remain unchanged.

## Oracle TDH API and removed Prenode registry

The existing `api` service retains Oracle TDH totals, thresholds, percentile,
cutoff, address breakdowns, season aggregations and NFT reads under `/oracle`.
`/oracle/docs` continues to describe the preserved TDH API.

Prenodes are retired and their servers are shut down. The former
`POST /oracle/register-prenode` and `GET /oracle/prenodes` routes are no longer
mounted and return 404. The `Prenode` entity and `PRENODES_TABLE` constant are
removed. Schema sync ignores tables outside the entity registry, so the
`prenodes` table (operator IP addresses, domains and locations) is dropped by
an operator after the `api` rollout, not by a deployment or migration.

## Global TDH history

`tdhHistoryLoop` stores network TDH sums in `tdh_global_history` and
`latest_tdh_global_history`. The full `dbMigrationsLoop` invocation widens
existing TDH sum columns with SQL before TypeORM plans schema synchronization.
TypeORM creates those columns as signed `BIGINT` on new databases. The
`/api/tdh_global_history` response serializes the totals and deltas as safe
JSON integers within JavaScript's safe integer range. The width migration
preserves stored values. Deploy `dbMigrationsLoop` with the full schema scope,
then deploy `api`.

## Active TDH voting discovery

`GET /v2/waves/active-votes` is an optional-auth read in the existing API Lambda.
It lists RANK/APPROVE waves using TDH, TDH_PLUS_XTDH or CARD_SET_TDH. Shared
read-context group eligibility and wave/parent visibility apply before count and
pagination; DMs and children of DM parents are excluded, even when readable.
The immutable original-primary compatibility projection supplies voting windows,
next decision state and APPROVE winner limits from native competition data. Results sort by the
nearest voting end or next decision, with open-ended votes last. This endpoint
does not assert that the current viewer can vote, and does not filter by joined,
pinned or recommendation status.

The permanent endpoint reads explicit native-backed wave/decision compatibility
views without a new cache or worker. New sibling competitions remain outside
this old wave-shaped contract; v3 resources provide competition-scoped discovery.

## Joined wave snapshot pagination

`GET /v2/waves/joined` is an authenticated, non-proxy read in `seizeAPI`.
It freezes the ordered IDs of joined, readable non-DM root waves, including
parents of followed subwaves, in a profile-bound Redis snapshot for 15 minutes.
Continuation cursors carry the snapshot ID, scan position and fixed page size.
Each page rechecks current membership and wave/group visibility, advances past
removed entries, and returns current overview data in the original ID order.
Missing metric rows do not remove a membership. New memberships appear on a new
snapshot. Snapshot creation verifies cache persistence; unavailable storage
returns 503, and an expired/unavailable continuation returns 410 for a coherent
client restart. Existing `/v2/waves` page-number contracts remain unchanged.
Snapshots have a 50,000-root capacity guard (about 2 MB of UUIDs per value);
larger lists return 503 without publishing a partial list or cursor. The normal
API rate-limiting middleware runs before the root router (`app.ts`), including
this route; the fixed TTL bounds refresh storage lifetime. Each page scans at
most 500 candidate IDs. A heavily pruned page can be empty with a non-null
continuation, keeping later memberships reachable without an excessive query loop.
Only positions strictly before the end of a snapshot are valid continuations.

The frontend opts into this endpoint only for Joined, retains loaded rows on
failure, and replaces all loaded pages together on refresh/expiry. It offers
Retry and Load more controls alongside automatic scrolling. This adds no table,
migration, queue or loop. Deploy `api` before the frontend in each environment.

## Reply placement on a single drop

The author can set reply placement on a top-level chat drop while its wave
uses inline replies. The API saves the preference on the drop and uses
existing reply ancestry to filter descendants before paginating the chat
timeline. Clients opt into the mixed timeline through the V2 feed and
drop-ID pagination APIs. Individual placement keeps the existing unread and
notification rules for inline waves. Thread reads keep returning descendants and reply
payloads identify the top-level drop for links and live updates. Placement updates
include whether the thread has replies, so empty toggles can update the message
without reloading the timeline.

The wave's `chat.replies.collapsed` setting takes precedence. When it is
enabled, all replies are collapsed regardless of the top-level drop's stored
`collapse_replies` preference. On V2 serial-number lookups, a descendant's
`collapsed_reply_thread` identifies its top-level drop under either collapse
mode, including when the top-level drop's individual preference is `false`.

Deploy `dbMigrationsLoop` first to synchronize the additive column and refresh
the compatibility view, then deploy the API and the frontend.

## Wave eligibility

The maintained direct eligibility implementation serves profile-to-groups reads;
its Redis result cache, per-profile coordination, primary freshness checks,
invalidation and catalogue performance diagnostics remain in use. Explicit-ID
checks evaluate current rules directly. Set-based SQL serves group member lists,
previews, containment and online recipients under the same eligibility spec.

The materialisation experiment has been retired: application producers no longer
write source bookkeeping, the API has no materialised or shadow reader, and the
dedicated dispatcher, worker, backfill and fixture code is removed. Existing
membership entity metadata and obsolete additive schema scopes are removed.
Manual full sync uses only current entities and does not drop unregistered tables.
The shared group-search index remains. Monitoring no longer inventories the two
retired services. [The combined retirement runbook](membership-retirement.md)
requires explicit stack deletion and an operator-only staging table cleanup after
backups and prerequisite verification; ordinary deployment never runs that DDL.
Historical migrations and private per-environment recovery evidence are retained.

Shared SQL execution budgets remain in `src/db/`: acquisition, statements and
transaction finalization share a deadline, expired physical connections are
destroyed, and stale contexts cannot reuse a released connection. The reusable
primary transaction context and its regression tests are retained there.

## Proposal card media

Authenticated `POST /drop-media/proposal-frame` builds a bounded, fixed HTML
document around the submitter's uploaded image/video or recognized decentralized
artwork. Tracked image uploads must have completed sanitization. The endpoint
uses the existing upload profile authentication and API rate limiter, accepts
no client-authored HTML, and never fetches the source. Its versioned template
embeds the original media URL, with interactive HTML confined to a sandboxed
iframe, and publishes only `index.html` through the existing IPFS directory
uploader. The returned `text/html` URL follows existing decentralized HTML drop
validation and mint animation handling; the frontend retains a separate
`additional_media.preview_image` for static previews. Submitter-provided
`proposal_frame` editing metadata is excluded from public NFT traits and is
never used to authorize publishing or select mint media. Deploy `claimsBuilder`
(which excludes that metadata from traits) and `api` before the frontend consumer.
No new service, database schema, or migration is required.

Decentralized artwork remains untrusted: accepting a reference does not verify
ownership, MIME, or content safety. The declared MIME selects a rendering element,
not a trust level. An image/video response cannot execute as a document through
those elements, and HTML always uses `sandbox="allow-scripts"` without same-origin,
popup, download, or top-navigation permissions. This preserves the existing
interactive-art submission model without fetching arbitrary source content on
the server. The template applies attribute escaping before every media branch;
its separate URL guard also protects local previews, which do not use this API.

## Drop media IPFS pins

Authenticated `POST /drop-media/ipfs-pin` pins the published file of the
caller's own, ready drop-media upload to IPFS and returns
`{ ipfs_url, cid, sha256, size_bytes, mime_type }`. The request names the upload
by its public URL, which must be an https URL on an accepted media origin with no
query or fragment. An unknown upload and another profile's upload both get 403;
an upload that is not `READY` gets 400. The service then reads the stored
`public_url` from the media CDN, never the caller's spelling of it, with no
redirect followed, a 15 second limit and at most 50,000,000 bytes (413 above
that), which sits under the IPFS node's 50 MiB add limit. A partial response,
interrupted read or declared size mismatch returns 502 before the pin request.
After an interrupted pin response, retry with the same ready media URL. The
service recomputes and checks the CID again.

The address is a CIDv1 under one fixed import profile: sha2-256, raw leaves,
262,144-byte chunks and the balanced UnixFS layout with at most 174 links per
node. A file of at most one chunk is a raw block (`bafkrei...`), a larger one a
dag-pb root (`bafybei...`). `src/decentralized-media/ipfs-fixed-profile-cid.ts`
computes it from the bytes, and the uploader adds the file on its own (the
configured `IPFS_API_UPLOAD_PATH` without `wrap-with-directory`, with
`cid-version=1`, `raw-leaves=true` and `chunker=size-262144`). The API answers
502 `DROP_MEDIA_IPFS_PIN_ADDRESS_MISMATCH` when the node's CID differs from the
computed one, so a node set up with other import defaults cannot hand out an
address that the bytes do not reproduce. The first consumer is the 6529 Stream
create page: the Stream contracts accept an `ipfs://` location only in this form.

The endpoint adds no upload path. The file's type allowlist, size budget and
image sanitizing are those of the drop-media upload flow, and the pin holds
whatever that flow published: a chat upload after privacy stripping, a
`decision_entry` upload with the artist's original bytes. IPFS pins are
permanent. A pin is not counted against the upload budget again: it re-reads one
budgeted upload, and pinning the same file again returns the same address. The
API rate limiter and the IPFS node's own add limit bound repeated calls. The
read and the add run inside one API request, so a file near the size limit can
run into the API's request timeout; retrying is safe. This endpoint writes
nothing to Arweave. No new service, database schema, or migration is required;
deploy `api`.

## Profile picture uploads

Authenticated `POST /profiles/pfp/ipfs` accepts one multipart `pfp` file of at
most 2 MiB (multer rejects larger bodies with 413), recognizes PNG, JPEG, GIF or
WebP from the file's own bytes, always strips identifying metadata with the
lossless module in `src/media/metadata-strip/` (IPFS pins are permanent, so this
ignores `DROP_MEDIA_SANITIZE_IMAGES`), and pins it with the shared IPFS uploader as a
single unwrapped file (the configured `IPFS_API_UPLOAD_PATH` without
`wrap-with-directory`). It returns `{ pfp_url: "ipfs://<cid>" }` for legacy
clients to save through `POST /profiles` in environments where database-backed
profile editing is enabled. The API bundle has no image decoder, so the strip
is verified structurally (same size and orientation, byte-identical
image data and ICC, no removed blocks left) and an image that cannot be stripped
that way is rejected with a 400 instead of being pinned. JPEG HDR gain maps are
kept under the same structural checks (byte-identical gain map image data, MPF
offsets on its SOI, allowlisted XMP only); a gain map that does not pass them
is dropped and the SDR image is pinned.

From identity switch-on, the web app saves the picture URL in the signed 6529
Network profile document. The shared identity freeze guard rejects legacy
profile writes, including the legacy IPFS upload and requests to the retired
`POST /profiles/{identity}/pfp` URL.

Once both identities and Waves have switched on, a fully authenticated owner
can use `POST /profiles/{identity}/wave` to select a curation on a public
Network Wave they created. The site stores this display choice in
`profile_waves`. It grants no Wave roles and leaves the signed profile
document unchanged. To replace a preference, including an imported one,
the owner confirms the existing Wave and curation shown by `GET`. Both
expected IDs must still match at write time. A stale choice returns 409
and leaves the preference intact. `DELETE` on the same route clears the owner's native
Wave selection, even if its curation was removed. Proxies cannot manage
these links. Explicit freezes and the original migration window still block
the changes.

A new `pfp_url` on `POST /profiles` must be an image URL on the media host,
checked exactly (`https`, that host name, no userinfo or port, a non-empty
path), or an `ipfs://` link. Profile edits resend the stored picture URL, so a
value equal to the one already stored for the profile is kept as it is (it
only has to match the earlier `ipfs://` or `https://d3lqz0a4bldqgf` prefix
rule). A bare CID (`Qm…` CIDv0 or base32 `b…` CIDv1) is what both the
API pin and the desktop app's local IPFS node produce. Other `ipfs://` forms are
logged as `[PROFILE_PICTURE_IPFS_FORM]` and still accepted unless
`PROFILE_PICTURE_IPFS_URLS_STRICT=true` (unset by default), which rejects them.
Wave `picture` URLs are checked against the same host; wave updates already
checked the exact host before, so resent wave pictures are unaffected.

## Identity content pinning and intake

The 6529 chain names each identity's profile document by a CIDv1 with the raw
codec and sha2-256 (`bafkrei…`, chain hex `0x01551220…`). Such a CID is one
IPFS block, so one sha256 checks the bytes. `src/identity-content/` keeps
those documents pinned on 6529's IPFS node so anyone can fetch them.

- `identity-content:pin-docs` (`pin-profile-docs.cli.ts`) reads the Profile
  writes (family `0x0104`) from the identity import on, reads each document
  from the gateway's document store (checked against its CID), and adds it
  through the public add API with raw leaves and a 1 MiB chunk, so the node
  stores it as one raw block under the chain's CID. Every hash the node
  answers must equal the CID, or the run stops. Adds are spaced to the API's
  6 a minute. It pins only bytes that decode as a CE ProfileDoc.v1
  (`--allow-undecodable` also pins other bytes the chain names), and needs
  `--block-list <file>`, a list as `block-list-export.ts` writes it: a CID
  on it is never read or pinned. A file without its `version: 1` and `---`
  lines (an empty one included), or with a line the run cannot read, stops
  it.
  `--dry-run` reads and checks only; `--verify-only <file>` asks gateways
  for a sample and checks the bytes.
- With `FEATURE_IDENTITY_CONTENT_PINNING=true`, `delegationsLoop` runs the
  same work as a watcher after its identity steps (with the identity mirror
  on, also after a failed earlier step). Its budget is at most 2
  minutes, and never more than the run's time left less 1 minute; under 30
  seconds it waits for the next run. Reading the feed may use half the
  budget. Pinning starts only with 40 seconds left; document reads stop 20
  seconds before the end, and an add is sent or retried only while it can
  finish by the end. A read still in flight at the deadline is left to end
  on its own and its answer is dropped.
- The watcher reads the feed on from `identity_content_watch_state`, which
  also records the chain it read (the gateway's network). Another chain stops
  it, unless `IDENTITY_CHAIN_MIRROR_RELAUNCH_ALLOWED` is set; then it starts
  again at the new import. It records in `identity_content_pins`, one row per
  CID and identity, which document each identity names and which it replaced,
  each page in the same transaction as the cursor. A failure leaves the
  cursor where the failing page starts and is written to the watch state's
  `last_error`.
- It pins only bytes that decode as a CE ProfileDoc.v1; any other bytes a
  Profile write names are recorded `refused` and never pinned. A CID that is
  not raw sha2-256 is refused without a read. A read that fails is tried
  again after 5 minutes, doubling each time, up to 5 tries; `failed` rows are
  tried again after a day. When the add API fails as a whole, the CIDs wait 5
  minutes and the try is not counted. Without `IPFS_API_ENDPOINT` it records
  and pins nothing. A replaced document stays pinned 30 days, then is marked
  `released`. Nothing is unpinned: the node has no unpin route. A watcher
  failure is logged as `[IDENTITY CONTENT WATCHER FAILED]` and never fails the
  run.
- `identity_content_blocks` is the block list. A blocked CID is not pinned,
  read or taken by the intake. `block-list-export.ts` writes the list as
  nodes read it: a strict subset of the IPFS compact denylist (IPIP-383,
  version 1), a header with `name` and `sequence`, then one rule per CID,
  sorted, as a `//` double hash by default (or `/ipfs/<CID>`). It carries
  no reasons, notes or moderator ids, and no unblock lines: a lifted block
  is left out of the next list. When both `FEATURE_IDENTITY_CONTENT_API` and
  `FEATURE_IDENTITY_CONTENT_DENYLIST` are true, `GET /identity-content/blocked.deny`
  returns a double-hash list cached for up to 15 seconds per worker. Both flags default off. No moderation
  metadata is returned. A node feed pointing to the list requires separate
  publication.
- The intake (`identity-content-intake.ts`) takes pictures (PNG, JPEG, WebP or
  GIF of at most 1 MiB, refused if any metadata block remains) and profile
  documents (at most 512 KiB, the uploader's own principal, every picture they
  name already screened, a raw CID or an `ipfs://` link to one; any other
  `ipfs://` link is refused). It fails closed: content is pinned, and its CID
  answered, only when the `ScreeningGate` says pass with a verdict it can
  record. Disabled uploads return 503 and store no bytes. Each upload that reaches screening is recorded in
  `identity_content_uploads` with its verdict before anything is pinned, and
  marked once pinned; the bytes of content that did not pass are not kept.

The four tables are created only by the `identity-content` schema scope of
`dbMigrationsLoop` (additive). Their entities are not in
`src/entities/entities.ts`, so a full-scope run leaves them alone, and so do
the rebuild schemas built from it. The disposable MySQL test fixture
adds these four entities separately. A schema built from that registry
lacks the four tables until the `identity-content` scope runs on it; until
then, with its flag on, the watcher fails and logs
`[IDENTITY CONTENT WATCHER FAILED]` on every run. Deploy order:
`dbMigrationsLoop` with `db_schema_scope=identity-content`, then
`delegationsLoop` with the flag on.

### Screened identity upload rollout

`GET /identity-content/capabilities` reports configured availability only.
The image and document routes stay closed until the API, denylist and
`FEATURE_IDENTITY_CONTENT_UPLOADS` flags are true and the pin and read
endpoints are configured. Each accepted upload pins its own bytes directly.
The independent historical watcher flag `FEATURE_IDENTITY_CONTENT_PINNING`
can stay off. Verify scoped tables, API rate limiting and moderation
controls before activation. Read back exact bytes over the API in staging.
The first denylist is version 1, named 6529, sequence 1 with zero rules on
an empty database. Existing records take precedence. Each later sequence
comes from the latest moderation timestamp, including removals.

`IPFS_API_ENDPOINT` takes adds only. The HTTPS user-content media gateway
supplies `/ipfs/{cid}?format=raw` unless `IDENTITY_CONTENT_IMAGE_GATEWAY`
overrides the origin. With the API and denylist enabled, the image
route returns pinned, format-validated image uploads as base64 in JSON so the
API front door can transmit them without a binary integration. A blocked CID returns
451. Each worker can reuse eight verified immutable image blocks, and
checks moderation before every read and before sending bytes.
Disabling uploads preserves reads and moderation.

Enabling uploads publishes format-validated images without reviewing what
they depict. Moderators can block content by CID. Confirm that this policy
is intended before enabling uploads. The audit records identify the
validation policy and the existing bio moderation check applies to text.

The API package includes the same Sharp decoder as the media services,
built for Linux arm64. It decodes every frame, bounded at 16,777,216 pixels
in total and four seconds of processing. Signature, content type, metadata
and size checks precede decode. Documents go through the mirror's field
checks, with raw image CIDs checked against the upload table. Bio text uses
the existing bio moderation service. Only a pass permits pinning and the
content CID is always computed over the original submitted bytes.

## Profile collecting and marketplace operations

The API owns `/collect/*` and `/market/*`. Collecting derives versioned catalogs
and set requirements for The Memes, Gradients and Pebbles, using the profile's
confirmed consolidated wallets. Existing Pebbles trait rankings use that same
profile scope. TDH projections reuse the production calculation kernel and
first verify parity with the official snapshot.

Meme Lab card trading resolves minted artwork from the existing `nfts_meme_lab`
index only when `/collect/assets?family=memelab`, an exact ownership analysis,
or a marketplace request explicitly names that collection. Exact analyses opt
into its indexed holdings across the same confirmed profile wallets. The known
Meme Lab contract is ERC1155 for discovery, exact-order resolution, single-order
preparation and atomic purchases, including verified criteria-offer acceptance.
This request-local extension never changes the shared planner catalog, set
goals, TDH eligibility or ranking families. API asset families include Meme Lab;
planning family schemas remain explicitly The Memes, Gradients and Pebbles.
It adds no tables or indexer dependencies; only the API service needs deployment.

Authenticated `POST /collect/tdh-target-plans` estimates a purchase subtotal for
a profile's total boosted TDH at a 1/30/90/365-day deadline, or an explicit
increase over its future no-purchase baseline. Its selected recipient must be a
confirmed wallet of that profile. It verifies official snapshot parity and
reuses one canonical projector for complete candidate portfolios, including
nonlinear set-completion bundles. Search is bounded to 128 replays, 10 million
modeled replay-work units and a 20-second request window; inventory validation
and hypothetical per-edition work are charged before each replay. It preserves
exact captured listing identities, fee-divisible steps, remaining quantities and
the atomic checkout's supported order shapes. Results distinguish best found,
no purchase needed and an unresolved target gap; captured index coverage never
claims complete live market coverage or a global minimum. Purchase subtotals
include signed fees, while gas and total funding remain unquoted until batch
review. Analysis adds no operation row, cache, table, migration, economic action
or loop dependency. Deploy `api`, then its frontend consumer. The frontend Help
Bot corpus must describe this new screen in the coupled frontend release.

Memes and Meme Lab extended data preserve `edition_size_cleaned` as supply
excluding burns and the configured Museum wallet. The new
`edition_size_ex_research` and `edition_size_ex_museum_and_research` fields
exclude burns plus, respectively, the configured Research wallet or the union
of the Museum and Research wallets. Research means `RESEARCH_6529_ADDRESS`,
not inferred identity consolidations; `research_holdings` reports that wallet's
balance. Supply ranks are ascending competition ranks, so equal supplies share
a rank (1, 1, 3). Other rank semantics are unchanged. New nullable columns and
API fields remain unavailable until the next extended-data refresh, while -1
continues to mean excluded from the ranking universe. These changes use the
shared Memes/Meme Lab pipeline and do not add Gradient or NextGen supply fields.
Deploy `dbMigrationsLoop` for entity synchronisation, then `nftsLoop` to populate
the fields, then `api` and its frontend consumer.

`GET /api/meme-labs` serves Meme Lab cards from the NFT index. It selects
market data, raw metadata, and extended stats when requested and also uses
the stats table to apply collection filters. Cards awaiting an extended-data
refresh return null stats when requested. The API serializes dates as Unix
milliseconds and Meme references as arrays. The legacy `GET /api/nfts_memelab`,
`GET /api/memelab_lite`, and `GET /api/lab_extended_data` routes are retired.
Clients can request `include_stats=true` on `/api/meme-labs` for extended stats.
Deploy `api` to roll out the route retirements.

The legacy wallet TDH listing `GET /api/tdh/gradients` is retired.
`GET /api/nfts/gradients` serves the collection and token detail pages with
per-token TDH and supports sorting by TDH. Deploy `api` to roll out the removal.

Authenticated `POST /collect/tdh-daily-plans` solves a desired acquisition base
TDH/day rate or an ETH purchase budget against the same signed listing capture.
It uses integer rates and costs, exact available quantity steps and fees, with
bounded alternative greedy portfolios. It excludes profile sellers and never
combines potentially overlapping orders from one maker for the same artwork.
The base-rate objective is separate from personalized effects: the selected
whole basket is replayed through the canonical calculator at the assumed
acquisition time to report ongoing boosted rates and the distinct revaluation
of existing TDH. Rates describe complete held days, not the next UTC snapshot
delta; a newly acquired lot starts with zero accrued days. An external recipient
can receive the artwork but adds no TDH to the requesting profile. Results keep
partial market coverage, best-found search, unspent budget and unknown gas
explicit. This endpoint does not create orders or write to the database and
does not replace the future-total target endpoint. Deploy `api` before its
frontend consumer; the coupled frontend release owns the Help Bot description.

Anonymous `GET /collect/tdh-listings` compares supported ETH asks across the
completed market-depth collection index. It reuses the marketplace adapter to
validate stored signed order identities, exact fill quantities and fees, and
applies observed cancellations and fills before ranking. Comparison uses exact
wei against the indexed base accrual rate rounded to production hundredths,
without inheriting seller holding time or applying profile multipliers. Reads
are bounded across collection partitions; freshness and index coverage remain
explicit. A short-lived cache contains only public discovery DTOs. An expiring
Redis refresh lease limits concurrent cold-cache work across API instances;
only its current owner can publish a result. Cursors
bind the ranked content, catalog and collection. Checkout still obtains a fresh
executable quote. This read-only endpoint adds no table or loop dependency and
requires only the API deployment, followed by its frontend consumer.

Private `POST /collect/offer-analyses` prices explicitly selected exact NFTs
with manual pins or transparent WETH formulas. It reuses bounded indexed books
and lifecycle observations; references remain explicitly unverified for live
funding and fulfillment. One payer funding snapshot and primary tracked
liabilities bound recommendations, while existing single-offer preparation
still performs fresh review and reserves actual exposure. The conservative
goal policy never signs, spends, or implies atomic group offers. It adds no
table or loop dependency. See [per-NFT offer analysis](../specs/collect-offer-analysis.md).

Collecting request budgets use a monotonic clock, with 20 seconds shared across
reads and parsing. The optional set-plan seed and TDH browse parser each receive
at most eight seconds within that budget. Seed expiry discards partial results
and preserves time for scanner-row persistence; browse expiry marks retained
results incomplete or returns a retryable refresh response when empty. Checks
inside synchronous order loops bound CPU work, while read wait bounds prevent
late responses from starting subsequent parsing. They do not claim to cancel
an already-issued database request. Market quote expiry still uses wall time.

The marketplace adapter obtains unsigned OpenSea Seaport actions server-side.
Closed schemas, a protocol/spender registry, independent action decoding and
chain simulation bind the exact artwork, quantity, wallet, recipient, fees and
economic limits. The client independently validates before asking its wallet
to sign or send. Purchase fulfillment delivers directly to a reviewed profile
or third-party recipient. The backend never holds user signing keys.

Browser preflights allow the required `Idempotency-Key` header only on
`POST /market/operations`, `POST /collect/rules` and
`POST /collect/rules/{id}/prepare`. These routes retain the public API's
non-credentialed CORS policy; their bearer authentication, mandatory
idempotency keys and financial validation remain enforced on actual requests.
Artwork documentation and credentialed session routes retain their separate
origin policies. This CORS repair requires only the `api` deployment.

Public `GET /market/orders/{order_hash}` resolves an exact supported Seaport
listing or offer outside the limited best-order discovery results. Required
asset, side and protocol parameters bind the requested identity. The API checks
signed terms, a fresh mainnet snapshot, maker counter and remaining fill fraction
under one request budget, returning the existing sanitized trade-order DTO.
It does not expose signatures, reserve inventory or create an operation;
authenticated preparation still revalidates financial execution. This additive
API boundary requires only the `api` deployment and no database migration.

`market_operations` and `market_operation_events` persist idempotent operations
and state transitions. A per-wallet/currency lock serializes potential offer
exposure before signable terms are revealed. `market_reviewed_transactions`
retains immutable execution payloads so an earlier reviewed transaction can be
recovered after refresh. A unique transaction-hash binding prevents duplicate
settlement attribution. Receipt reconciliation verifies canonical blocks,
Seaport events and NFT transfers; potential exposure persists until verified
fill, cancellation or safe-chain expiry.

Before the client opens a transaction prompt, a durable send attempt binds the
reviewed payload and operation revision. An unresolved attempt blocks another
send for that operation across browsers and devices. Hash recovery validates
the original approval or fulfillment; only a positively identified pre-broadcast
rejection can release an attempt without a verified transaction outcome.

Atomic Collect purchases use a separate `BUY_BATCH` request and response while
preserving the existing single-artwork contract. Each selected seller order has
an exact quantity, native-ETH cost and recipient allocations. The API builds a
Seaport 1.6 `matchAdvancedOrders` transaction with an unsigned payer mirror;
every selected order must fill or the transaction reverts. No router deployment,
new approval, automatic substitution or automatic splitting is involved.
Profile membership labels collecting and recipient scope; the directly
authenticated EOA pays, and profile or third-party wallets receive the NFTs.

`GET /market/batch-capabilities` reports bounds of 128 seller orders, 256
recipient allocations and 1 MiB of calldata. These bound parser, provider and
validator work rather than spend or editions. Preparation uses at most eight
concurrent selected-order tasks and a 20-second deadline. Complete simulation,
balance and padded gas checks must pass before review and before opening the
durable send attempt, including the current block limit and mainnet's
[EIP-7825 transaction gas limit](https://eips.ethereum.org/EIPS/eip-7825).
Exceeding a bound requires the user to reduce the selection explicitly.

`POST /market/operations/{id}/preflight` is a read-only, authenticated
`BUY_BATCH` check. Its small body binds the existing review revision and exact
transaction digest; the server loads and independently validates stored Seaport
orders, allocations and calldata. It sends only that transaction to the configured
Ethereum RPC provider, pinning both `eth_call` and raw `eth_estimateGas` to one fresh
block and rechecking the block hash. Ownership, current profile membership,
expiry, revision and recovery fences are checked again before returning. No
operation, journal, send attempt, gas cap or expiry is changed. A 12-second
abortable deadline, one concurrent check per actor, 12 checks per actor per
minute and a two-second per-operation cooldown bound work through fail-closed
Redis leases. This avoids sending large batch RPC bodies through the browser's
read provider; independent frontend validation and send-arming resimulation
remain mandatory. Only the API service must deploy before its frontend consumer.

Restricted ERC1155 seller orders currently support original and filled quantity
one. Open partial orders support multiple editions and recipients only when
every individual NFT/payment amount has an exact fill fraction. Discovery
publishes `purchase_quantity`, `quantity_step` and `available_quantity` so the
UI can distinguish an executable unit quote from a required whole lot. Batch
receipt reconciliation additionally requires every seller event, the exact
buyer mirror, complete `OrdersMatched` membership and every recipient transfer.
Uncertain evidence retains the recovery fence. Batch state and immutable mirror
terms use the existing JSON operation journal; there is no schema change.
History includes batches only with `include_batches=true`, and saved rules
continue to support single purchases only. This addition requires the API to
deploy before the dependent frontend; no indexing or migration loop changes.
Opt-in history omits batch calldata, send-attempt payloads and seller components
and bounds page bytes; clients follow its cursor and fetch the operation by ID
for complete review or recovery evidence.

`collect_plans` stores incremental listing scans with renewable leases and
profile/catalog invalidation. It distinguishes a completed asset scan from
incomplete market coverage. Plan responses optionally include `available_result`,
an uncapped comparison over the same captured candidates and evaluation instant,
alongside the result constrained by an explicitly echoed `budget_wei`. Without
a cap the same result is reused; otherwise one additional search is bounded to
20,000 states. Both use the same observed unit prices and estimated gas, make no
additional market reads and preserve incomplete coverage. Neither authorizes
spending or claims a global minimum. This additive response requires the API
before its frontend consumer, without database or loop changes.
`collect_rules` and `collect_rule_operations` store
fixed targets, review limits, one outstanding operation and monotonic verified
acquisitions. Rules only prepare transactions for owner approval. Their limits
are not a smart-contract-enforced mandate or authority to broadcast unattended.

Deploy the additive entity changes through `dbMigrationsLoop` before the API,
then deploy the dependent frontend. The exported TDH helper does not change the
scheduled TDH calculation and does not require a TDH loop deployment.
`MARKETPLACE_TRADING_ENABLED=false` stops new trade preparation/publication;
inspection, transaction reconciliation and direct cancellation remain available.
Action availability follows
[`handleGetCollectCapabilities`](../src/api-serverless/src/collect/collect.handlers.ts):

- `TdhScenario` is always enabled.
- `Cancel` requires `ETHEREUM_RPC_URL`, independently of the trading flag or
  `OPENSEA_API_KEY`.
- Other actions require both `ETHEREUM_RPC_URL` and `OPENSEA_API_KEY`, with
  `MARKETPLACE_TRADING_ENABLED` either unset (defaults to `true`) or exactly `true`.
- `RuleExecution` is always disabled; rules only prepare purchases for review.

Keep operation history and exposure tables when disabling or rolling back trading.

## High-Level Diagram

This is the compact map. Lambda boxes are intentionally just service names; trigger type is shown by the surrounding group or the queue/topic feeding the Lambda. The tables below carry the longer descriptions so the diagram stays readable.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 58, "curve": "basis"}} }%%
flowchart TD
  Client["Client / web app"] --> APIGW["API Gateway<br/>HTTP + WebSocket"]
  APIGW --> SeizeAPI["seizeAPI"]

  SeizeAPI --> Auth["auth, routes,<br/>WebSockets, OpenAPI"]
  SeizeAPI --> ReadPool["API read pool"]
  SeizeAPI --> WritePool["API write pool"]
  ReadPool --> MySQL["MySQL / RDS"]
  WritePool --> MySQL
  SeizeAPI --> Redis["Redis"]
  SeizeAPI --> S3["public S3 media bucket"]
  SeizeAPI --> DropMediaIngestS3["private drop media ingest S3 bucket"]
  SeizeAPI --> MediaResolver["Decentralized media resolver<br/>native URI + gateway URL mapping"]
  SeizeAPI --> AiRpc["AI / RPC / webhooks"]

  subgraph Scheduled["Scheduled Lambdas (EventBridge)"]
    direction TB
    EventBridge["EventBridge schedules"] --> NftsLoop["nftsLoop"]
    NftsLoop ~~~ TransactionsLoop["transactionsLoop"]
    TransactionsLoop ~~~ NftOwnersLoop["nftOwnersLoop"]
    NftOwnersLoop ~~~ NftHistoryLoop["nftHistoryLoop"]
    NftHistoryLoop ~~~ DelegationsLoop["delegationsLoop"]
    DelegationsLoop ~~~ NextgenContractLoop["nextgenContractLoop"]
    NextgenContractLoop ~~~ NextgenMetadataLoop["nextgenMetadataLoop"]
    NextgenMetadataLoop ~~~ TransactionsProcessingLoop["transactionsProcessingLoop"]
    TransactionsProcessingLoop ~~~ TdhLoop["tdhLoop"]
    TdhLoop ~~~ TdhHistoryLoop["tdhHistoryLoop"]
    TdhHistoryLoop ~~~ OwnersBalancesLoop["ownersBalancesLoop"]
    OwnersBalancesLoop ~~~ AggregatedActivityLoop["aggregatedActivityLoop"]
    AggregatedActivityLoop ~~~ MarketStatsLoop["marketStatsLoop"]
    MarketStatsLoop ~~~ MarketDepthStreamLoop["marketDepthStreamLoop"]
    MarketDepthStreamLoop ~~~ RateEventProcessingLoop["rateEventProcessingLoop"]
    RateEventProcessingLoop ~~~ WaveDecisionExecutionLoop["waveDecisionExecutionLoop"]
    WaveDecisionExecutionLoop ~~~ WaveLeaderboardSnapshotterLoop["waveLeaderboardSnapshotterLoop"]
    WaveLeaderboardSnapshotterLoop ~~~ WaveDropMetricsRefreshLoop["waveDropMetricsRefreshLoop"]
    WaveDropMetricsRefreshLoop ~~~ WaveScoreRefreshLoop["waveScoreRefreshLoop"]
    WaveScoreRefreshLoop ~~~ SubscriptionsDaily["subscriptionsDaily"]
    SubscriptionsDaily ~~~ SubscriptionCoverageReconciliationLoop["subscriptionCoverageReconciliationLoop (subscriptionsDaily stack)"]
    SubscriptionCoverageReconciliationLoop ~~~ SubscriptionsTopUpLoop["subscriptionsTopUpLoop"]
    SubscriptionsTopUpLoop ~~~ DiscoverEnsLoop["discoverEnsLoop"]
    DiscoverEnsLoop ~~~ RefreshEnsLoop["refreshEnsLoop"]
    RefreshEnsLoop ~~~ EthPriceLoop["ethPriceLoop"]
    EthPriceLoop ~~~ MintAnnouncementsLoop["mintAnnouncementsLoop"]
    MintAnnouncementsLoop ~~~ ArtCurationNftWatchLoop["artCurationNftWatchLoop"]
    ArtCurationNftWatchLoop ~~~ RememesLoop["rememesLoop"]
    RememesLoop ~~~ RoyaltiesLoop["royaltiesLoop"]
    RoyaltiesLoop ~~~ DbDumpsDaily["dbDumpsDaily"]
    DbDumpsDaily ~~~ NextgenMediaUploader["nextgenMediaUploader"]
    NextgenMediaUploader ~~~ NextgenMediaImageResolutions["nextgenMediaImageResolutions"]
    NextgenMediaImageResolutions ~~~ ValidatorRosterLoop["validatorRosterLoop"]
  end

  subgraph Queues["Queue and topic triggered Lambdas"]
    direction TB
    WaveDecisionExecutionLoop --> ClaimsBuilderQueue["SQS: claims-builder"] --> ClaimsBuilder["claimsBuilder"]
    SeizeAPI --> ClaimsMediaQueue["SQS: claims-media-arweave-upload"] --> ClaimsMediaArweaveUploader["claimsMediaArweaveUploader"]
    NftsLoop --> S3UploaderQueue["SQS: s3-uploader-jobs"] --> S3Uploader["s3Uploader"]
    SeizeAPI --> AttachOrchestrationQueue["SQS: attachments-orchestration"] --> AttachmentsOrchestrator["attachmentsOrchestrator"]
    AttachmentsOrchestrator --> AttachProcessingQueue["SQS: attachments-processing"] --> AttachmentsProcessor["attachmentsProcessor"]
    SeizeAPI --> DropMediaSanitizerQueue["SQS: drop-media-sanitizer"] --> DropMediaSanitizer["dropMediaSanitizer"]
    SeizeAPI --> NftLinkRefreshQueue["SQS: nft-link-refreshes"] --> NftLinkRefresherLoop["nftLinkRefresherLoop"]
    NftLinkRefresherLoop --> NftLinkPreviewQueue["SQS: nft-link-media-previews"] --> NftLinkMediaPreviewLoop["nftLinkMediaPreviewLoop"]
    SeizeAPI --> PushQueue["SQS: firebase-push-notifications"] --> PushNotificationsHandler["pushNotificationsHandler"]
    SeizeAPI --> WaveFanoutQueue["SQS: wave-fanout"] --> WaveFanoutWorker["waveFanoutWorker"]
    SeizeAPI --> HelpBotQueue["SQS: help-bot-replies"] --> HelpBotReplyLoop["helpBotReplyLoop"]
    EventBridge --> HelpBotDailyCreditsQueue["SQS: help-bot-daily-activity-credits.fifo"] --> HelpBotDailyActivityCreditLoop["helpBotDailyActivityCreditLoop"]
    SeizeAPI --> ReleaseNotesQueue["SQS: release-note-generation"] --> ReleaseNotesGenerationLoop["releaseNotesGenerationLoop"]
    SeizeAPI --> WaveDropMetricsDirtyQueue["SQS: wave-drop-metrics-refresh-dirty.fifo"] --> WaveDropMetricsRefreshLoop
    SeizeAPI --> WaveScoreDirtyQueue["SQS: wave-score-refresh-dirty.fifo"] --> WaveScoreRefreshLoop
    TdhLoop --> TdhDoneTopic["SNS: tdh-calculation-done.fifo"]
    TdhDoneTopic --> OverRatesQueue["SQS: over-rates-revocation-start.fifo"] --> OverRatesRevocationLoop["overRatesRevocationLoop"]
    TdhDoneTopic --> WaveScoreRefreshQueue["SQS: wave-score-refresh-start.fifo"] --> WaveScoreRefreshLoop["waveScoreRefreshLoop"]
  end

  subgraph RequestEventManual["Request, event, edge, SNS, and manual Lambdas"]
    direction TB
    CloudFront["CloudFront"] --> MediaResizerLoop["mediaResizerLoop"]
    CloudFront --> NextgenMediaProxyInterceptor["nextgenMediaProxyInterceptor"]
    S3 --> DropsVideoCreatedRule["S3 Object Created: drops/"] --> DropVideoConversionInvokerLoop["dropVideoConversionInvokerLoop"]
    S3 --> AttachmentObjectCreatedRule["S3 Object Created: attachments"] --> AttachmentsOrchestrator
    Operator["operator / deploy workflow"] --> DbMigrationsLoop["dbMigrationsLoop"]
    Operator --> CustomReplayLoop["customReplayLoop"]
    Operator --> PopulateHistoricConsolidatedTdh["populateHistoricConsolidatedTdh"]
    Operator --> TeamLoop["teamLoop"]
    CloudwatchTopic["SNS: cloudwatch-alarms"] --> AlarmEmail["confirmed email subscribers"]
    CloudWatch["CloudWatch alarm state changes"] --> MonitorBus["independent monitoring EventBridge bus"]
  end

  BackgroundWorkers["background Lambda runtime"] --> LambdaRuntime["doInDbContext runtime"]
  DropVideoConversionInvokerLoop --> EnvOnlyRuntime["environment-only runtime"]
  LambdaRuntime --> MySQL
  LambdaRuntime --> Redis
  LambdaRuntime --> Ops["Sentry / structured CloudWatch errors"]
  Ops --> MonitorBus
  EnvOnlyRuntime --> Ops

  S3Uploader --> S3
  AttachmentsProcessor --> S3
  DropMediaSanitizer --> DropMediaIngestS3
  DropMediaSanitizer --> S3
  NftLinkMediaPreviewLoop --> S3
  ClaimsMediaArweaveUploader --> Arweave["Arweave"]
  PushNotificationsHandler --> Firebase["Firebase"]
  PushNotificationsHandler -->|recipient-scoped notification invalidation| APIGW
  DropVideoConversionInvokerLoop --> MediaConvert["MediaConvert"]
```

## Lambda Inventory

### Scheduled Lambdas (EventBridge)

| Lambda                                   | Purpose                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nftsLoop`                               | Discover, refresh, and audit NFTs.                                                                                                                                  |
| `transactionsLoop`                       | Index MEMES, Gradients, and Meme Lab transfers.                                                                                                                     |
| `nftOwnersLoop`                          | Maintain current owner balance snapshots.                                                                                                                           |
| `nftHistoryLoop`                         | Maintain NFT metadata history.                                                                                                                                      |
| `delegationsLoop`                        | Discover ENS names for delegation and consolidation wallets, finish pending identities syncs and mirror identities from the 6529 chain.                             |
| `nextgenContractLoop`                    | Index NextGen contract events.                                                                                                                                      |
| `nextgenMetadataLoop`                    | Refresh NextGen metadata.                                                                                                                                           |
| `transactionsProcessingLoop`             | Normalize raw transactions into processed state.                                                                                                                    |
| `tdhLoop`                                | Calculate wallet, consolidated and per-NFT TDH before guarded Arweave CSV exports; announce completion after identities sync.                                       |
| `tdhHistoryLoop`                         | Write historical TDH snapshots.                                                                                                                                     |
| `ownersBalancesLoop`                     | Project owner balance aggregates.                                                                                                                                   |
| `aggregatedActivityLoop`                 | Calculate activity aggregates.                                                                                                                                      |
| `marketStatsLoop`                        | Aggregate market stats and archive full OpenSea order books for MEMES, Lab, Gradients, and each NextGen project.                                                    |
| `marketDepthStreamLoop`                  | Capture OpenSea order lifecycle events with overlapping scheduled subscriptions and idempotent persistence.                                                         |
| `rateEventProcessingLoop`                | Process DB-backed rating events.                                                                                                                                    |
| `waveDecisionExecutionLoop`              | Execute wave decisions and enqueue claim builds.                                                                                                                    |
| `waveLeaderboardSnapshotterLoop`         | Snapshot wave leaderboards.                                                                                                                                         |
| `waveDropMetricsRefreshLoop`             | Scheduled fallback that drains dirty drop metric refresh requests.                                                                                                  |
| `waveScoreRefreshLoop`                   | Scheduled fallback that drains dirty Wave Score refresh requests.                                                                                                   |
| `subscriptionsDaily`                     | Process daily subscription work and own the shared Serverless deployment stack for subscription reconciliation.                                                     |
| `subscriptionCoverageReconciliationLoop` | Reconcile projected subscription coverage from durable dirty keys every minute and run an hourly full sweep as a separate Lambda in the `subscriptionsDaily` stack. |
| `subscriptionsTopUpLoop`                 | Process subscription top-ups.                                                                                                                                       |
| `discoverEnsLoop`                        | Discover ENS names.                                                                                                                                                 |
| `refreshEnsLoop`                         | Refresh known ENS names.                                                                                                                                            |
| `ethPriceLoop`                           | Collect Coinbase ETH/USD every five minutes; repair missing history and dependent USD values.                                                                       |
| `mintAnnouncementsLoop`                  | Publish mint announcements.                                                                                                                                         |
| `artCurationNftWatchLoop`                | Watch curated NFT state.                                                                                                                                            |
| `rememesLoop`                            | Refresh rememes S3 files and metadata.                                                                                                                              |
| `royaltiesLoop`                          | Refresh royalty state.                                                                                                                                              |
| `dbDumpsDaily`                           | Create daily database dumps.                                                                                                                                        |
| `nextgenMediaUploader`                   | Upload NextGen media.                                                                                                                                               |
| `nextgenMediaImageResolutions`           | Generate NextGen image resolutions.                                                                                                                                 |
| `validatorRosterLoop`                    | Record the 6529 Network validator roster's accounts once per roster day (hourly runs).                                                                              |

`transactionsLoop` receipt verification fails closed and raises per-function
error alarms. The mint write queues alerts for unverified pricing. The
transaction loop retries pending wave posts independently of the scan
checkpoint. Each priority wave post, its notifications, and the delivery marks
for its transaction hashes commit together, so live and finalized scans can
share deduplication receipts. See the [transactions ingestion runbook](transactions-loop-ingestion-runbook.md)
for alert triage and recovery.

`ethPriceLoop` uses public Coinbase Exchange ticker/candle endpoints and repairs
missing price intervals together with transaction and Memes mint USD totals.
Transaction writers and mint initialization coordinate with recovery through
existing database transactions. Reset progress and expiring retries for omitted
Coinbase candles use existing Redis. Live prices commit before recovery, which
starts with at most one-hour batches and stops for the invocation on a database
failure. Repair updates indexed transaction date intervals using persisted prices
and selects affected mint tokens from those intervals. Work timeouts persist a
smaller batch window, while sustained fast successful batches gradually grow it.
Coverage is five-minute from January 1, 2026 onward and daily before that
boundary back to October 1, 2021. Any existing sample covers its older UTC day;
only absent days are filled, preserving existing rows. Reset uses the same split.
Provider pages feed continuous small database transactions until gaps
are drained or the Lambda's fifteen-minute deadline reserve is reached. Live
quotes refresh between batches during extended runs; the five-minute trigger is
not an execution deadline. Price gaps remain discoverable from `eth_price`
without schema changes. See
[ETH price recovery](eth-price-recovery.md) for timestamp semantics, bounded work,
reset behavior, and the required writer-before-collector deployment order.

### Triggered Lambdas

| Lambda                           | Trigger                                                                                                                             | Purpose                                                                                                                                                                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api` / `seizeAPI`               | API Gateway HTTP/WebSocket                                                                                                          | Public REST API and WebSocket boundary.                                                                                                                                                                                                              |
| `claimsBuilder`                  | SQS `claims-builder`                                                                                                                | Build minting claims from winning drops.                                                                                                                                                                                                             |
| `claimsMediaArweaveUploader`     | SQS `claims-media-arweave-upload`                                                                                                   | Upload claim media and metadata to Arweave.                                                                                                                                                                                                          |
| `s3Uploader`                     | SQS `s3-uploader-jobs`                                                                                                              | Mirror, compress, and upload NFT media.                                                                                                                                                                                                              |
| `attachmentsOrchestrator`        | SQS `attachments-orchestration` and S3 object-created event                                                                         | Find uploaded attachment objects, retry, and enqueue processing.                                                                                                                                                                                     |
| `attachmentsProcessor`           | SQS `attachments-processing`                                                                                                        | Scan/process attachments.                                                                                                                                                                                                                            |
| `dropMediaSanitizer`             | SQS `drop-media-sanitizer` (in production via the `provisioned` alias)                                                              | Strip metadata from private-ingest drop/wave image uploads and chat videos (when enabled) and publish sanitized originals; one warm instance in production ([setup](drop-media-sanitizer-performance.md)).                                           |
| `nftLinkRefresherLoop`           | SQS `nft-link-refreshes`                                                                                                            | Resolve external NFT links.                                                                                                                                                                                                                          |
| `nftLinkMediaPreviewLoop`        | SQS `nft-link-media-previews`                                                                                                       | Generate media previews for NFT links.                                                                                                                                                                                                               |
| `pushNotificationsHandler`       | SQS `firebase-push-notifications`                                                                                                   | Deliver Firebase pushes and recipient-scoped WebSocket notification invalidations after notification rows are durable; also content-free `e2ee_wake` notifications for encrypted chats.                                                              |
| `waveFanoutWorker`               | SQS `wave-fanout` (DLQ `wave-fanout-dlq`)                                                                                           | With `WS_ASYNC_FANOUT` on `seizeAPI`: send queued chunks of a drop/rating/reaction fan-out, and run a new drop's push, DM unread, collaborator and wave-score work after the API has replied.                                                        |
| `dropWriteOutboxLoop`            | Schedule (1 minute)                                                                                                                 | With `WS_POST_OUTBOX` on `seizeAPI`: finish `drop_write_outbox` rows older than 30 s that the `waveFanoutWorker` `drop_write_outbox` job did not (a lost hand-off or a Lambda that died after commit). Same claim-and-fence processor as the worker. |
| `helpBotReplyLoop`               | SQS `help-bot-replies`                                                                                                              | Answer `@help6529` interactions and direct follow-ups to bot replies.                                                                                                                                                                                |
| `helpBotDailyActivityCreditLoop` | SQS `help-bot-daily-activity-credits.fifo`, woken by a one-minute EventBridge rule                                                  | Complete leftover daily-activity requests without a grant; removed in a later change.                                                                                                                                                                |
| `releaseNotesGenerationLoop`     | SQS `release-note-generation`                                                                                                       | Publish production Backend, Frontend, and Desktop release notes as `ci6529`.                                                                                                                                                                         |
| `waveDropMetricsRefreshLoop`     | SQS `wave-drop-metrics-refresh-dirty.fifo`; EventBridge fallback                                                                    | Repair materialized wave/dropper drop counts and latest-drop timestamps after drop deletes.                                                                                                                                                          |
| `overRatesRevocationLoop`        | SNS `tdh-calculation-done.fifo` via SQS `over-rates-revocation-start.fifo`                                                          | Revoke over-rates after TDH changes.                                                                                                                                                                                                                 |
| `waveScoreRefreshLoop`           | SNS `tdh-calculation-done.fifo` via SQS `wave-score-refresh-start.fifo`; SQS `wave-score-refresh-dirty.fifo`; EventBridge fallback  | Refresh materialized wave REP and Wave Score discovery fields after TDH changes or wave/drop/rating/subscription mutations.                                                                                                                          |
| `mediaResizerLoop`               | Prod: S3 website 404 routing → HTTP API. Staging: media CDN failover origin (function URL) for size paths                           | Resize images on demand.                                                                                                                                                                                                                             |
| `nextgenMediaProxyInterceptor`   | Lambda@Edge / CloudFront request                                                                                                    | Provide NextGen metadata fallback.                                                                                                                                                                                                                   |
| `dropVideoConversionInvokerLoop` | S3 object-created event for `drops/`                                                                                                | Invoke MediaConvert for uploaded drop videos.                                                                                                                                                                                                        |

### Manual Or One-Off Lambdas

| Lambda                            | Purpose                                                                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dbMigrationsLoop`                | TypeORM entity synchronization, usually run from deploy workflow; plans that drop data are classified first ([schema sync plan check](./schema-sync-plan-check.md)).                           |
| `customReplayLoop`                | Operator-invoked one-off jobs, chosen by the payload's `job`; `REP_RATINGS_REMOVE` deletes one rater's REP ratings in given categories and recomputes the targets (`src/rep-ratings-removal`). |
| `populateHistoricConsolidatedTdh` | Historic consolidated TDH backfill.                                                                                                                                                            |
| `teamLoop`                        | Team CSV and Arweave upload.                                                                                                                                                                   |

## Runtime Shape

The API Lambda is the public synchronous boundary. It initializes local config or AWS secrets, opens MySQL read/write pools, initializes Redis, configures Passport JWT authentication, registers all routers, and then serves HTTP through `serverless-http`. The same handler also branches on API Gateway WebSocket route keys for `$connect`, `$disconnect`, and `$default` messages.

The API's Redis client is fail-fast: initialization waits a bounded time for the first connection, commands are rejected instead of queued while the client reconnects, and request-path cache reads/writes and rate-limit checks fail open within a short per-command budget, so per-client rate limits are not enforced while Redis is unreachable. Initialization failures are not cached; the next request in the same warm container retries setup, while route wiring runs at most once. Loops keep the default queue-until-reconnected Redis client.

Database login: both the API pools and the TypeORM data source pick their target in `src/db-iam-auth.ts`. When the shared secret sets `DB_IAM_AUTH=true` with `DB_IAM_HOST`, `DB_IAM_USER`, `DB_IAM_HOST_READ` and `DB_IAM_USER_READ`, services connect over verified TLS to an RDS Proxy that only accepts IAM tokens, as the Lambda execution role, with no database password; each new pool connection gets a token at most 10 minutes old. Both use the `mysql2` driver: the proxy asks for `mysql_clear_password`, and the `mysql2` auth plugin from `dbAuthPlugins` answers with a token signed when the connection logs in. Without those settings, services use `DB_HOST`/`DB_USER`/`DB_PASS` as before, so services built before IAM support keep working while the secret carries both. In both modes the client refuses to send a password in clear text or to a server-supplied key, as the earlier `mysql` driver did.

Driver results: the backend moved from `mysql` (mysqljs 2.18) to `mysql2`, and `src/db/mysql-driver-compat.ts` keeps results as mysqljs returned them, because callers were written against them. JSON columns arrive as text, FLOAT, DOUBLE and DECIMAL as mysqljs converted them, dates as mysqljs parsed them (the TypeORM data source's `Etc/UTC` zone made every date come back as text), and write results in mysqljs's OkPacket field order. Any new TypeORM `DataSource` should spread `mysql2TypeOrmOptions(...)`. Pools come from `createMysqlPool` in `src/db/mysql-pool.ts`, which TypeORM uses through its `driver` option. It keeps two acquire-time checks from mysqljs. First, `connectTimeout` bounds a new connection from socket open to the end of its login: a stalled login fails with `ETIMEDOUT`, frees its pool slot and fails only the request that waited for it. Second, a reused connection is pinged and replaced if it is dead.

Background Lambdas that read or write application state use a shared `doInDbContext` wrapper. That wrapper prepares environment/secrets, initializes TypeORM-backed DB access, initializes Redis, runs the job, then disconnects. The `dropVideoConversionInvokerLoop` is intentionally environment-only: it reads only its function environment (no shared secret, no VPC), filters the S3 object key, and invokes MediaConvert without opening MySQL or Redis connections. Its production stack runs in `eu-west-1`, next to the media bucket it watches, while other production services run in `us-east-1`.

The API's SQL executor lives in `src/db/api-sql-executor.ts`: the legacy competition GET facade's rewrite, the API's type casting (`CustomTypeCaster`) and its pool factory. `db-api.ts` builds the API's executor from it. A CLI that must read exactly what the public API's mappers read, such as the waves export, runs inside `doInDbContext` and then swaps in the same executor over its own pool (`src/waves-export/waves-export.db.ts`): TypeORM's default executor applies neither the rewrite nor the casting. The DB services keep the executor they first read, so such a swap runs once per process, before any service is used. The export's pool is one read-only pool on `DB_HOST` (`SET SESSION TRANSACTION READ ONLY` on each connection).

MySQL is the integration contract between nearly all modules. API routes, scheduled pollers, queue workers, and derived-data loops all read and write shared tables. Redis is secondary and mostly disposable: API request cache, rate limiting, webhook dedupe, locks, and selected feature caches can fail open or be repopulated from MySQL.

### API request records

On Lambda the API writes one JSON record per HTTP request to its log when
the response closes (`requestLogMiddleware` in
`src/api-serverless/src/request-log.middleware.ts`, record in
`api-request-metrics.ts`). It replaces the `API_REQUEST` text line and is
written whatever `LOG_LEVEL_API_REQUEST` says. Off Lambda (local runs, tests)
the text line is written as before and there is no record. Writing a record
never fails, delays or changes the response.

The record is a CloudWatch Embedded Metric Format document with
`_type: "6529.api.request.v1"`. CloudWatch turns it into the metric `Latency`
(milliseconds, one-second resolution) in namespace `6529/Api`, with the
dimensions `Environment` and `Route` only. Its fields carry everything the text
line did, and the caller's network data:

| Field                                                | Value                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `Environment`                                        | `prod` or `staging`, and `unknown` on any other deployment, as for the other API metrics (`metricEnvironment()`).               |
| `Route`                                              | The route label, below.                                                                                                         |
| `Latency`                                            | Milliseconds from the request log middleware to the response closing.                                                           |
| `Method`                                             | As received; a HEAD request stays `HEAD`.                                                                                       |
| `Path`                                               | The URL as received; without the query string for private archive, CMS agent and telemetry (`/api/e`) requests.                 |
| `Status`, `StatusClass`                              | The response status and its class, such as `4xx`.                                                                               |
| `Authenticated`                                      | `"true"` when the request carries a valid access token, whatever its route requires (the rate limiter's check), else `"false"`. |
| `Level`                                              | `info`, or `warn` when slower than `SLOW_API_REQUEST_THRESHOLD` milliseconds (default one second).                              |
| `SqlOps`, `SqlAcquireMs`, `SqlAcquireMaxMs`, `SqlMs` | The request's SQL totals, rounded as in the text line.                                                                          |
| `RequestId`                                          | The Lambda request id, also returned as `X-Request-Id`.                                                                         |
| `Ip`                                                 | The address API Gateway received the request from: `getIp` in `policies/policies.ts`, as the rate limiter reads it.             |
| `UserAgent`, `Origin`                                | The `User-Agent` and `Origin` headers as sent.                                                                                  |
| `Referer`                                            | The `Referer` header's origin and path, without query string or fragment; only for a URL with a host.                           |
| `Country`                                            | The two-letter country that WAF sets in `x-amzn-waf-country` (`getWafCountry`); requests through API Gateway only.              |
| `Timings`                                            | The request timer's step report; slow requests only.                                                                            |

The record carries no wallet or other account identifier, but it does carry
the caller's network data: `Ip`, `UserAgent`, `Origin`, `Referer` and
`Country`. They are log fields only, never metric dimensions, and each is
left out when the request has no value for it. `Ip` is API Gateway's source
address (`requestContext.identity.sourceIp`), never `X-Forwarded-For`, so a
client cannot choose it. It is the last hop API Gateway saw, such as a
proxy, a VPN or the web server that renders a page. A client can
send any `User-Agent`, `Origin` or `Referer`. `Country` is only as reliable
as the WAF set-up in [`docs/country-check.md`](country-check.md), which
overwrites the header on every request WAF allows. `RequestId` is how a
request is matched to a user-sent diagnostics bundle. Control characters
and line separators are removed from the caller fields. Provider secrets are
redacted from the text fields before the record is serialized. The caller
fields are then cut to 45 (`Ip`), 256 (`UserAgent`), 200 (`Origin`) and 300
(`Referer`) characters.

`Route` is `<METHOD> <template>` for a request that ended in a route registered
with a string path on a router made by `asyncRouter()`: the registration's
method in upper case (a HEAD request served by a GET route is `GET`), then
every mount path from `rootRouter` down and the route's own path, joined as
written in the source with parameter names and modifiers kept, repeated
slashes collapsed, a trailing slash dropped and an empty result written `/`;
for example `GET /api/identities/:identity_key`. Labels are built from route
registration (`route-templates.ts`), never from the URL, so they carry no
handle, wallet or id, and a new route is labelled with no code of its own.
Routes registered with an array or RegExp path, anything registered on `app`
itself and the routes of a router mounted in more than one place have no
template. A request without one is labelled `OPTIONS (preflight)` when its
method is OPTIONS, else `(rate limited)` when it was answered 429, else
`(unmatched)`. `(unmatched)` covers 404s, Swagger UI (`/docs`,
`/oracle/docs`), requests refused before they reach a route (body parsing,
the API password gate, freeze checks) and the array-path route
`GET /notifications` / `/v2/notifications`. A request refused while the API is
still initializing gets no record, as it got no text line.
`API_ROUTE_LABELS_FILE=<file> 6529 run test -- src/api-serverless/src/app-route-labels.test.ts`
writes every label the API can produce to `<file>`, one per line.

To find request logs, query `/aws/lambda/seizeAPI` (`us-east-1` for prod,
`eu-west-1` for staging) in CloudWatch Logs Insights with
`filter _type = "6529.api.request.v1"`, for example:

```sql
filter _type = "6529.api.request.v1" and RequestId = "<X-Request-Id>"
```

```sql
filter _type = "6529.api.request.v1"
| stats count(*) as requests, pct(Latency, 95) as p95_ms by Route
| sort p95_ms desc
```

The per-endpoint dashboard `seize-monitoring-{env}-api-endpoints`, the saved
queries, the latency policy and the alarm catalog built on these records live
in [`ops/monitoring`](../ops/monitoring/README.md).

In production, every busy endpoint has a latency alarm; staging has none.
The scheduled Lambda `seize-monitoring-prod-api-latency-sync` in the
production monitoring source stack reads
the `6529/Api` `Latency` metric every 15 minutes and keeps one CloudWatch
alarm per route that had 100 requests in an hour: p95 over a sliding hour
against the default threshold (2,000 ms) or the route's bucket in
`ops/monitoring/api-latency-policy.json`. Its role can write alarms under its
own name prefix only. The alarms' state changes take the existing alarm
forwarding rule to the monitoring account, where the normal lane's rule
delivers them to the normal collector and queue as warnings that name the
endpoint, the threshold and the measured value, at most ten a minute. The API
itself is unchanged. See
[the latency policy](../ops/monitoring/README.md#latency-policy-for-every-endpoint).

### API request budgets

The rate-limiting middleware charges each request to per source address
buckets keyed by the API Gateway source IP, with IPv6 addresses grouped by
their /64 prefix (zone ids ignored, IPv4-mapped addresses keyed by their IPv4
address, and any address that cannot be parsed sharing one `ipv6-unparsed`
key). Anonymous requests use `ip:<address>` with the
unauthenticated limits. For authenticated requests, each wallet gets a
separate budget per verified sign-in. A v2 session keeps its budget across
renewals. A legacy token uses its issuance ID. The limiter stores the budget
under `wallet:<digest>`, a SHA-256 digest of the wallet and sign-in identity.
If neither ID is available, the wallet shares one budget. Except for session
refresh, authenticated requests with a known source address also count
toward the shared ceiling `ip-auth:<address>` (defaults 240 burst, 60 requests per
second over 60 seconds; `API_RATE_LIMIT_AUTH_IP_BURST`,
`API_RATE_LIMIT_AUTH_IP_SUSTAINED_RPS`,
`API_RATE_LIMIT_AUTH_IP_SUSTAINED_WINDOW_SECONDS`). `GET /api/auth/nonce`,
`GET /api/auth/session-nonce`, `POST /api/auth/login` and
`POST /api/auth/session-login` also use a per-address sign-in budget
(defaults 10 burst, 60 per minute; `API_RATE_LIMIT_SIGN_IN_*` with the same
suffixes). Any rejecting bucket answers 429 with the existing body; headers
come from the primary bucket unless another one rejects. Signed internal
requests still skip rate limiting. A request admitted because a check could
not run logs one `rate_limit_fail_open` warning per minute per container with
the admitted count and emits the `6529/RateLimit FailOpen` metric.

### Session refresh recovery

`POST /api/auth/session-refresh` uses a separate Redis rate-limit namespace.
Its defaults are 90 requests per second for bursts and 30 requests per second
across a 10-second window, configured by `API_RATE_LIMIT_REFRESH_BURST`,
`API_RATE_LIMIT_REFRESH_SUSTAINED_RPS`, and
`API_RATE_LIMIT_REFRESH_SUSTAINED_WINDOW_SECONDS`. The network identity remains
the rate-limit key; client-supplied addresses do not create new allowances.
Credentialed auth responses preserve their allowed origin on 429 and expose
`Retry-After` for browser recovery.

Native/desktop refresh accepts an optional UUID `refresh_request_id`. Clients
persist it with the old credential before sending a refresh, then reuse the
pair after an interrupted response. The API derives the successor with a
server-keyed HMAC and atomically rotates the existing stored hash. A duplicate
can recover only that immediate successor while the session remains active;
it does not rotate again or extend expiry. A different request ID, another
client type/address, revocation, expiry, or a later rotation prevents recovery.
Legacy clients without the request ID retain only a 30-second race-recovery
window. No raw token or request ID is stored server-side and no schema changes
are needed. Deploy `api` before the frontend, whose native request body adds
this optional field. Existing frontend clients remain compatible with the new
API. Once new clients are deployed, retain this API contract during rollback.
Keep `AUTH_SESSION_HASH_SECRET` (or its existing JWT-secret fallback) stable
through rollout and rollback: both stored session hashes and recovery derivation
depend on it. Rotating that secret invalidates existing session proofs; it is
not part of this release. Recovery deliberately stops at the rotated session's
expiry and never extends it. The legacy 30-second allowance starts at the
successful rotation's `last_used_at`; repeated recovery does not reset it.

### Native push logout reconciliation

Push installation logout persists its original revocation targets on the client.
When logout precedes the first registration, the API requires a live native
session before writing a fence scoped to that installation secret. An optional
`reconciliation_sessions` supplies connected-account proofs when the original
targets are missing or no longer live; at least one must be live. These proofs
authorize only this fence and are not revoked unless also present in `sessions`.
Existing installation credentials, legacy
token ownership checks, and revision ordering still apply. Replayed logout cannot
delete profiles registered after the acknowledged revision.

Deploy `api` before the frontend uses the optional proof. Existing clients remain
compatible, and no schema or notification-worker deployment is needed. Retain
this API support while new clients are deployed; roll back the frontend first.

## Main Data Flows

1. Client requests enter through API Gateway and land in `seizeAPI`.
2. The API validates input, authenticates JWT or anonymous context, reads/writes MySQL, uses Redis for cache/rate limiting, and sometimes publishes SQS work.
3. Scheduled ingestion Lambdas poll Ethereum/RPC/Alchemy, normalize chain state, and write canonical rows into MySQL. Ordinary mainnet reads use `ETHEREUM_RPC_URL`, independently of Alchemy NFT REST and indexed transfers. [Ethereum RPC provider portability](ethereum-rpc-provider-portability.md) records the explicit tracing and bulk-indexer exceptions and rollout requirements. NextGen's `addRandomizer` history entries optionally enrich the contract address with a name from the public Sourcify V2 API on the configured NextGen chain. The lookup needs no API key, has a five-second timeout, and falls back to the address on unavailable or malformed responses; enrichment failures do not stop indexing.
4. Derived-data Lambdas read canonical tables and write projections such as TDH, owner balances, aggregated activity, wave decisions, leaderboards, metrics, and reputation aggregates.
5. SQS workers handle slow or retryable side effects through named queues: claim building, claim media Arweave uploads, S3 media mirroring, attachment orchestration/processing, NFT link resolution/previews, Wave Score dirty refreshes, and notification delivery through Firebase plus recipient-scoped WebSocket invalidations.

6. S3 and CloudFront serve media. All new drop/wave image multipart uploads use private ingest and the image worker, regardless of `DROP_MEDIA_SANITIZE_IMAGES`. The worker checks the container format against the declared MIME type before publication and rejects HEIC/HEIF with export guidance. The API captures the privacy choice in private multipart object metadata: false preserves original image bytes and true retains metadata stripping; missing policy preserves sanitization for older queued uploads. Published validation and privacy markers are separate. Single-PUT image preparation and legacy untracked public image multipart sessions cannot bypass the gate. Transport length failures remain operational. See [image-upload-format-validation.md](image-upload-format-validation.md) for scope, limits and compatibility. AVIF still-image drop uploads always convert through this worker, even when `DROP_MEDIA_SANITIZE_IMAGES=false`. The worker applies orientation, strips metadata, and publishes WebP at quality 95 for compatibility with older supported mobile viewers. Multipart completion/status responses return the published `mime_type`, and drop references validate that type. AVIF admission rejects sequences, invalid content, images over 64 million pixels, dimensions over 16,383 pixels, and file-type headers over 4 KiB before publication. These AVIF decoder and header bounds remain separate from the PNG and other codec preview policies below. Image processing uses a shared 256 MiB source ceiling; other media retains the existing 500 MB transport limit. Verify shared ingest storage, then deploy the sanitizer in each environment before enabling AVIF through the API and frontend. API deployment verifies the ingest bucket and sanitizer queue exist.

   Metadata verification hashes decoded pixels band by band within the pixel check bounds described above (268 MP over all frames, 64 MP per frame for whole-frame decoders, the PNG upload limits, 240 seconds); the separate 512 MiB re-encoding work budget remains unchanged. Non-PNG preview and sanitization budget admission happens from metadata before lossless stripping: an image beyond the preview budget, or one the pixel check cannot verify (`canVerifyDecodedPixels`) and the re-encoding budget cannot hold, fails at once with its dimensions and how to reduce them. Failed jobs remain terminal on ordinary delivery. An operator can explicitly retry one upload through the authenticated Lambda/SQS path with `{"media_upload_id":"<id>","retry_failed":true}`: the worker conditionally resets only `failed` to `processing`, clears the old error/completion time, and runs the normal validation/publication pipeline. A concurrent claim is not overwritten, and a ready upload only retries source cleanup. The private ingest object must still exist (or be restored from an authorized original backup) before retrying. Success publishes to the same keys, marks the existing upload ready and broadcasts the existing drop update.

   Other drop and wave image uploads can first land in a private ingest bucket, then `dropMediaSanitizer` strips metadata and publishes the sanitized full-size original to the public bucket before CloudFront/resizer paths serve it. Other specialized media paths include on-demand resizing, video conversion, and NextGen metadata placeholder interception. Drop-video multipart completion can accept a bounded device-generated JPEG, validate and strip its metadata, and store it before completing the original video. Conversion always keeps the existing HLS/MP4 renditions and adds bounded first-frame/one-second JPEGs only if a validated device poster is unavailable. Chat prefers the device image, then the later backend image, falling back to the first for legacy or short clips, and displays it before Play without fetching video bytes. The worker reads and expands the existing MediaConvert template without modifying it; its deployment includes template-scoped read and device-poster access policies. Before a job it skips objects that are gone, superseded or over a configurable size (2 GiB default), and allows one job per object version and a configurable number of jobs per key per window, recorded in a per-key S3 ledger (`_video-conversion-ledger/` in the media bucket) written with conditional writes. The HEAD and the ledger rely on the shared execution role's existing access to that bucket; the function adds no inline grants for them. The API execution role also needs narrow device-poster write and pending-upload read access. Existing uploads need a separate authorized replay. See [chat video previews](chat-video-previews.md) for storage and rollout details.

   Chat videos (MP4 and QuickTime drop uploads with purpose `chat`) also complete into private ingest when the API runs with `DROP_MEDIA_SANITIZE_VIDEOS=true` (repository variables `DROP_MEDIA_SANITIZE_VIDEOS_STAGING`/`_PROD`, default off). The API stores the device poster while the private multipart upload is still pending, then queues the same sanitizer message as for images; how an upload started decides how it completes. The sanitizer streams the video to temporary storage (2 GiB of function storage: a source and its stripped copy, each up to 500 MiB) and rewrites it losslessly in TypeScript (`src/media/video-metadata-strip/`): it keeps only the audio and video tracks with their sample descriptions (codecs, colour, HDR boxes), edit lists, display matrices and sample tables unchanged, copies their sample bytes verbatim into one `mdat` after the movie header (fast start), zeroes creation and modification times, empties handler names, and drops `udta`, `meta` (Apple `mdta` keys), `uuid` (XMP), `©xyz`/`loci`, chapters, and timecode, telemetry (GoPro GPMF, camera motion, Apple `mebx`) and text tracks together with their samples. A separate verifier re-reads the written file and checks the kept-box policy, zero times, that the media data holds only the kept samples, unchanged track and movie headers, sample descriptions and sample tables, and per-track SHA-256 of the sample bytes, before the stripped copy is published at the public key; publishing starts the existing video conversion, which reads the stripped file. A video that is already clean (no findings, padding empty or all zeros) is published unchanged. A video whose structure is not supported (fragmented MP4, samples in another file, compact or byte-counted sample tables, encryption, metadata or vendor `uuid` boxes inside a kept sample description, non-MP4 bytes) or whose strip does not verify fails the upload with a message asking for a re-export; it is never published with its metadata. Decision-entry videos, AVI, audio and models keep the direct path and their exact bytes. Single-PUT preparation refuses chat videos while stripping is on. The conversion worker skips objects the chat media backfill rewrote (`metadata-backfill-run` user metadata): their renditions were made from the same frames.
   The on-demand media resizer spools each S3 source into its own temporary file before metadata inspection and conversion. A shared 256 MiB source limit rejects oversized inputs with HTTP 422. PNG uses measured 100 MP/8-bit and 64 MP/16-bit admission, a 100,000-pixel input-side limit, and disposable Sharp child processes. PNG output is capped at 4096 pixels per side, two million pixels and 10 MiB encoded; ordinary fit/orientation behavior is preserved and oversized results are fitted inside a bounded box. Each PNG child has a 256 MiB JS heap, a 30-second lifetime and a sampled 1 GiB combined parent/child RSS watchdog. These are guards with headroom under the 2 GiB Lambda allocation, not hard native allocation guarantees. Corrupt/over-limit input is permanent; timeout, allocation/worker, monitor and I/O failures remain operational. Source and output files live until upload completes and are removed after success or failure. Non-PNG codecs retain the conservative 512 MiB decoded-work estimate; animated GIF admission counts every frame. Baseline 8-bit JPEG admission accounts conservatively for the decoder shrink used by the requested resize; progressive JPEGs and other codecs retain the full-input estimate. When a GIF animation exceeds the budget, only its first frame is resized if that frame independently fits. Otherwise it remains HTTP 422. Originals are unchanged, and already-posted images can receive previews on demand without re-uploading. Resize, rotation and output contracts are preserved for ordinary accepted inputs. Multipart upload concurrency is one, and the temporary directory is removed after completion or failure. These admission limits reduce resource risk; they do not guarantee a maximum native allocation for every codec. The specific HEIF missing-compression-plugin error is returned as `422 UNSUPPORTED_CODEC`, regardless of the filename or MIME label. One operational report is claimed per original S3 key and source version (VersionId, or ETag for unversioned objects), across resize variants and Lambda instances, using an empty conditional-write marker under `_resize-rejections/v1/` in the existing source bucket. Later requests retain warning logs and the controlled response; replacing the source enables a new report. Marker failures remain operational errors. Detected HEIF/HEVC inputs now use an isolated, pinned WebAssembly HEVC decoder and explicit JPEG output, independent of the source suffix/MIME label. The child has separate source/pixel, JS heap, WASM memory and time budgets. Confirmed permanent HEVC decoder rejections use `_resize-rejections/v2/` markers keyed by source revision and decoder policy: later requests still spool/inspect the source but skip pixel decoding and return HTTP 422. Source or decoder-policy changes permit another attempt. S3/worker/timeout/allocation failures remain operational; the generic Sharp HEIF `(7.0)` error is not broadly suppressed. A source length mismatch remains operational before decoding or caching. See [media-resizer-unsupported-input.md](media-resizer-unsupported-input.md) for decoder, alert and recovery limits.
   Chat image stripping is lossless when it verifies (pixels and ICC profile unchanged, Orientation kept); decision-entry uploads are never stripped and keep the artist's file name, while chat and wave uploads get neutral `<upload id>.<ext>` public names. The Wave picture multipart route accepts WebP alongside JPEG, PNG and GIF. Newly initiated Wave picture uploads always require the shared metadata stripping policy, including when chat-drop stripping is disabled. See [image-upload-format-validation.md](image-upload-format-validation.md). Chat images published before stripping can be rewritten in place by an operator-run CLI (no Lambda) that skips decision entries, keeps private safety copies in the ingest bucket and batches CloudFront invalidations; see [chat media metadata backfill](chat-media-metadata-backfill.md).

   Drop/wave image finalization now generates and verifies both legacy `AUTOx450` and `AUTOx1080` previews using the same admission and PNG renderer as on-demand resizing before it can mark media ready. All image source handling and re-encoding privacy stripping are file-based; full source and encoded-original buffers are not retained in the parent, except that lossless stripping reads sources of up to 256 MiB (the upload limit) into memory and frees them before previews are rendered. Its pixel check decodes in bands of at most 64 MiB, so memory does not grow with image size; it is bounded by a 268 MP pixel ceiling, a 64 MP frame cap for whole-frame decoders, the PNG upload limits and a 240-second budget (see [image-upload-format-validation.md](image-upload-format-validation.md#pixel-check-bounds)). PNG original stripping uses an isolated child when the lossless strip does not verify; other original re-encodes must fit the conservative full-decode budget without preview shrink or discarded GIF frames. The original and both derivatives are stored in parallel and must all be stored before the ready transition and ingest deletion; every write settles before a failed attempt ends. Each run logs one `drop_media_sanitizer_timing` line with per-step milliseconds. Production keeps one provisioned (warm) instance behind the function's `provisioned` alias, which the SQS mapping then targets; staging keeps none (see [sanitizer warm instance, timing and publishing](drop-media-sanitizer-performance.md)). Derivative storage failures remain retryable and never imply ready. A retry regenerates the previews and overwrites the same keys; a ready-message redelivery only retries best-effort private-source deletion. Other formats retain their format/privacy transformations and existing animated-GIF first-frame fallback. The sanitizer reserves 1 GiB ephemeral storage for source, sanitized original and derivatives. Existing ready uploads are not requeued; the corrected on-demand PNG path can populate their missing derivatives without changing source/drop URLs.
   The animation-preview implementation (requires `mediaResizerLoop` deployment) handles versioned GIF requests (`AUTOx450_gifv2`, and the other existing sizes with `_gifv2` appended) with animation-preserving processing instead of the legacy first-frame fallback. The suffix is removed before checking the existing size whitelist and resolving the original key, but retained in the S3 derivative key. AUTO sizes use a sequential native decode and one resize directly to bounded output dimensions; fixed crop sizes retain individually coalesced frames and a repeated-scan guard. The bounded RGBA strip is spooled before encoding; output resolution can shrink further to bound the complete animation. The deployment catalog sets this worker to 2048 MiB for CPU headroom while retaining its processing deadline and source/output safety limits. Frame timing, loop count, and transparency are retained. Admission limits cover source bytes, per-frame pixels, frame count, repeated decoder work, retained output, and processing time. An eligible original that already fits an AUTO dimension is copied unchanged. See [GIF animation previews](gif-animation-previews.md) for limits, rollout, and compatibility. Originals and legacy derivative keys are not overwritten.
   Public media objects carry `Cache-Control` set when they are written, because the media CloudFront distribution also serves the desktop app's update feeds (`6529-core-app/`, `6529-staging-core-app/`), which must not be cached long. Keys that never receive different bytes use `public, max-age=31536000, immutable`: drop, wave and distribution uploads (random id per upload; multipart uploads set it at creation), sanitized drop media, profile pictures, rememe images (write-once), device video posters and NFT link previews. Per-token NFT originals and derivatives under `images/` and `videos/` are rewritten in place when a token's media source changes, so they use `public, max-age=86400`, as do on-demand resizer outputs and upload-generated previews at those same derivative keys. Single-PUT presigned uploads and MediaConvert renditions do not set it yet.

7. Operational signals flow to Sentry, CloudWatch alarms, Discord, and SNS.

### 6529 chain gateway boundary

Identities (profiles, handles, consolidations, delegations, REP, NIC and
levels) move to the 6529 chain. `src/chain-gateway/chain-gateway.client.ts`
(`chainGatewayClient`) is the backend's one client for it: reads through the
chain gateway's service access (`CHAIN_GATEWAY_URL`, bearer
`CHAIN_GATEWAY_SERVICE_KEY`), relays signed operations (`POST /v1/draft`,
`POST /v1/submit`), and fetches profile documents from the gateway's document
store by CID, checking each against its CID. Reads are pinned to the latest
finalized height it knows (refreshed every two seconds, never going back)
and cached in memory by network and height, except answers of the node's
own data (wallet histories, saved days, TDH lists, the feed), which can
change at one height and are never cached. Reads retry network errors, 429
and 5xx. A submit is sent again only after a 503, a 429 or a connection that
never opened; after anything else it throws `outcome_unknown` with its txId,
and callers ask `getTx` rather than wrapping it in a retry of their own.
Uploads to the document store go through the gateway's public name, not
service access. Every answer must name the chain the gateway's status names
(`wrong_network` otherwise), and answers that can't be read, such as feed
pages that don't hold together, throw `bad_answer` rather than reading as
empty. Settings are read at first
use, so loops that never call it need none. Loops and API code that read
identity data from the chain add calls to this client, not their own.

`/api/chain` relays operations people sign with their wallets: `POST
/chain/submit` passes a signed operation to the gateway's `/v1/submit`, and
`/chain/pending` holds an identity join, which needs two wallets, in
`chain_pending_operations` and `chain_pending_operation_signers` until both
have signed, checking each signature against its signer, then relays it.

Only identity joins are held, and only the identity's wallet (role 0)
holds one (`POST /chain/pending`, signed; 403 for any other wallet); the
joining wallet signs it after (`POST /chain/pending/:tx_id/signatures`).
What is held is read from the join's typed data, which must hash to its
`tx_id`: the principal, the window, and the signers (role 0, the wallet the
header's key id names; role 4, the body's joining wallet). A given
`principal`, `expires_at` or `required` that says otherwise is refused. A
new join is held only when the role-0 wallet belongs to that principal now,
read through the gateway at the latest finalized height (400 if not; 503
when the chain can't be read, or doesn't answer in 5 s), its window is one
the chain takes (at most `maxValidityMs` from `GET /v1/ops`, a day when
unreadable), its envelope is at most 4 KiB and its typed data 8 KiB, and
the wallet holding it has fewer than five pending joins (429
`TOO_MANY_PENDING`; counted under a lock on that wallet's joins, so two
posts at once can't both pass at four, and a repeat of one that landed
meanwhile answers its state. A wallet that has never held a join has no
row to lock: a first burst of posts sent at once can go over five).
Posting a join again once it was sent answers its state, also after its
expiry. No signature is ever returned
(`signers[].sig` is always null; `signed` says who has signed): the relay
submits, and a signature handed out could finish a join its signer had
withdrawn. A pending join past its expiry shows as `EXPIRED`. The list of
joins waiting for a wallet (`GET /chain/pending`, one query, at most 50)
carries each join's `unsigned` and `typed_data`, which the joining wallet
checks and signs.

Every operation the API answers has `final`: true once nothing about it
will change (the chain's tx is final, or it is `FAILED`, `CANCELLED` or
`EXPIRED`). Poll `GET /chain/pending/:tx_id` until it is final. Only a
party reads a join there (the wallet that holds it, or one of its
signers); to any other signed-in wallet it answers 404, as for a join that
doesn't exist, and asks nothing of the chain.

Every submit carries its draft's txId, the digest every signer signed: a
direct submit's body needs `tx_id` (400 without it), and a held operation
uses its own. The client checks that the node's answer is of that
transaction. A direct submit answers the node's answer with `outcome:
'accepted'`; a failure answers `tx_id` and an `outcome`: `refused` (422
`CHAIN_REFUSED`), `not_taken` (502 `CHAIN_UNAVAILABLE`, safe to send again)
or `unknown` (502 `CHAIN_OUTCOME_UNKNOWN`, with `node_tx_id` when the node
took another transaction): it may have landed, so ask the chain rather than
send it again.

A held operation is sent at most once. It is claimed under its row lock,
moving from `PENDING` to `SUBMITTED` before anything is sent. Its `result`
always says its `outcome`: `accepted` (the node's answer, and the chain's
`tx` once a read has asked), `unknown` (with `txId`, and `nodeTxId` when the
node named another), or `refused` (with the node's `code`, the chain's
result name for a join that ran and failed, or `expired`). It stays
`SUBMITTED` with an unknown outcome while it is sent, and when the answer
is lost. A read of a sent join (`GET /chain/pending/:tx_id`) asks the
chain, bounded, at most every 10 s (the time is kept in `result.checkedAt`),
until it is final: held in a block or the pool, `accepted` with the
chain's `tx`; run and failed, `FAILED`, with `last_error` worded as the
node words a refusal (`0x210E REJOIN_WAIT`, and `, detail N` when it has
one); held nowhere as of a chain time
five minutes past its expiry (the answer's read time, not this backend's
clock), `FAILED` (`expired`). Each of these writes applies only while
the outcome and `checkedAt` are still the ones read (every one moves
`checkedAt` on), so a slower read never undoes a faster one; the send's
own applies only while the outcome is still unknown. Only an answer that
the node surely didn't take it puts it back to `PENDING` for a retry, and a
refusal of the operation marks it `FAILED`. A cancel takes the same lock
and moves it only from `PENDING`, so a withdrawn join is never sent and a
sent one is never shown as withdrawn; a cancel also drops the signatures it
held, and is tried once more when MySQL rolls it back to break a deadlock
with a post of the same wallet.

A scheduled run of the delegations loop first discovers ENS names for the
wallets in `delegations` and `consolidations`, then finishes any identities
sync left pending. From switch-on it also runs the identity mirror
(`src/identity-chain-mirror`, `FEATURE_IDENTITY_CHAIN_MIRROR`) after those
steps, also when one of them failed (the failure still fails the run).
Consolidations, delegations, re-keying and primary addresses come from the
chain. The loop does not read Ethereum's NFTDelegation contract: nothing
moves `nftdelegation_blocks` or writes `nftdelegation_logs_after_freeze`
(the logs it recorded after the freeze block, which were never applied).
Both tables stay as that reading left them. Each step's
time comes from what the Lambda has left: the mirror (at most six minutes),
the re-keying (as many wallets as the time left allows, at 50 ms each, and
half the last batch when that one didn't finish, the marks counting the last
batch only; a failure there is logged,
and a mirror error stays the run's), then the
profile site followers (once a full sync has ended, and while none runs). A gateway node
that says it isn't ready is logged and still read (its finalized state); a
feed page of another chain ends the run without moving on. Another network id
than the mirror's is a misconfiguration in production: the run stops with an
error and nothing is wiped; only a test stage with
`IDENTITY_CHAIN_MIRROR_RELAUNCH_ALLOWED=true` starts again on a relaunched
chain.

The mirror keeps `profiles`, `identities`, `address_consolidation_keys`,
`consolidations` (confirmed pairs), `delegations`, REP and CIC `ratings`,
`cic_statements` and the `rep`/`cic`/`level_raw` aggregates equal to the
chain, so the SQL readers keep working. It follows the gateway's change feed;
a full sync (the first time, after a relaunch, when more than 10,000 keys wait
to be retried or the feed no longer holds its height, and when a person sets
`last_full_sync_at` to NULL in `identity_chain_mirror_state`, row `identity`;
never on a timer, so a restart or a deploy doesn't start one) walks every
identity, delegation and pair over several runs, and the feed goes first in
each of those runs with its share of the time, so a full sync never holds the
site's changes back (it never moves the feed's place back either). Every full
sync clears `last_full_sync_at` while it runs, as the first one does, so the
profile site followers and the levels off the chain wait for it to end; a full
sync under way while `last_full_sync_at` is set (one an earlier version
started: its six-hourly timer, the retry overflow or a lost feed height)
stops at the next run, and the feed goes on from its place. A NULL
`last_full_sync_at` is set again only by the end of a full sync, so a run
already going doesn't undo a person's NULL. Delegations are walked one use case at a time, only the
use cases the chain's records take (1 to 17, 997, 998), the wallets of each in
order, with the use case and the last wallet written saved (a new full sync
starts from the first); rows of other use cases go at the end. Every chain
identity's `rep`, `cic` and `level_raw` are written from the chain by each
full sync, the first one at switch-on included (an imported identity with too
many wallets for a key is still mapped to its profile); a full sync page
stops at the run's deadline or an old pin, and the next run goes on from the
identity after the last one written. Profiles that are not chain identities
keep 6529.io's REP and CIC, without the help bot's credits, and a level of
REP + TDH: when a full sync has written every chain identity, the REP of a
profile with credits becomes its REP ratings outside the credit category, and
then, after each level sweep and, 20,000 rows a run from where the last run
got to, every run (so the levels follow 6529.io's TDH days), `level_raw`
becomes `rep + tdh` where it differs, a row without a profile included; the
ids an identity waiting to be retried could have are left out. A feed page
writes the identities, rating targets and wallets it touches (a rating touches
its target, not its rater, and a rater's own records touch nothing; a
delegation of use case 997 touches its holder identity too, whose `primary`
it sets; a 997 record that only expires, with no new record, shows at the
identity's next change or the next full sync)
until the run's deadline, for at most 2,000 keys and while its pin is under
eight minutes old; the keys it doesn't reach go to the retry list, and its
place moves on. Each key's reads are its own: one that fails is tried again
and the page goes on (a refused pin still stops it).
Each feed page, retry batch and full sync page reads the identities, ratings
and delegations it touches pinned to one finalized height at or past the one
it needs, and never below a height read before, in this run or an earlier one
(`pin_floor`), so another gateway node behind can't make it write older
state; a pinned read the gateway refuses (a height it no longer holds, about
13 minutes on, or an answer from another chain) ends the run without moving
on. A run that fails part way returns what it did, with the error.

`identity_chain_principals` maps each principal to the 6529.io profile id its
rows use: an imported identity's legacy id; for an identity made on the
chain, its founding wallet's placeholder profile when no principal holds it,
the import didn't take it, and the identity is the first the wallet was ever
bound to (from its creation); else the principal id's first 16 bytes written
as a UUID. Which identity a wallet was first bound to comes from the mirror's
own `identity_chain_first_bindings`, recorded while the wallet bindings follow
the feed without a break from the import's start, else from the gateway's
history of the wallet (the gateway client keeps its first range, up to the
read, counted from the import's start, before which no wallet was bound). When neither can say (the import's start unknown, or the node's
history starting after it, or ending before a read past the creation: a gap),
the identity is tried
again for six hours (`identity_chain_founder_waits`), since another gateway
node may answer meanwhile; when it stays so, it is mapped to its derived id
and the placeholder is logged and reported as orphaned, for the later merge.
A merged or closed identity is filed under its mapping, else the id the same
rule gives, without a mapping: an id decided from its founder is kept
(`identity_chain_founder_waits`), so it is filed under one id only. An
answer the gateway's node doesn't hold (`not_held`) or gives unreadably
(`bad_answer`) for these reads is tried again later, as another node may
give it. The
placeholder profiles are listed once, before the mirror's first write
(`identity_chain_placeholders`), and 6529.io makes none from switch-on, so a
rebuild from the chain gives the same ids. A placeholder profile whose wallets
all join an identity is left without an identity row and logged; its ratings
and follows are not moved.

`identity_chain_mirror_state` holds the mirror's place in the feed. An
identity, a rating target or a wallet whose rows fail to be written is logged
and kept in the state (`retry_json`), saved with the feed's place, and tried
again by later runs, up to 500 keys a run (one that fails again goes to the
back), until it is written; a full sync starts that list again, and with more
than 10,000 keys left the mirror starts one instead. An identity whose profile
id has more than one `profiles` row is parked: it is listed under `parked` in
`retry_json`, alerted when it is parked and then at most once a day, and tried
again when those rows change or a day has passed, or when the feed or a full
sync reaches it. The parked list doesn't count toward the 10,000 keys, and a
full sync keeps it: a full sync that reaches the identity parks it again. It is
written once its profile id has only one row left. A rater whose profile id can't be settled yet is left as it is:
its rows under the ids it could get stay, the target's other ratings
(removals included) are written, and the target is kept to try again. Raters
already mapped are named from the mapping without reading their identity. A
delegation expiry of 0 never expires. Profile documents come from the
gateway's store; a value 6529.io can't hold (longer than its column, or a
classification or statement group it doesn't have), or one 6529.io's API
checks refuse, is left out and reported in the run's `docProblems`, and
the rest of the identity is written as the document gives it. The checks
are the API's own code (`src/identity-chain-mirror/profile-doc-checks.ts`).
The rule they follow: what the chain takes and a person paid to write is
not dropped by the mirror, except for safety. They are of two kinds:

- SAFETY, for every document, the import's included: the avatar an image
  on the media host (checked exactly) or an ipfs:// link of any form; each
  banner a hex colour or a URL on the media host (checked exactly), alone
  or in any pair; the website, and every link-like statement (social media,
  NFT account and verification post statements, WEBSITE and LINK in any
  case), an http or https link, its scheme in any case.
- FORMAT, for the statements other than the bio, in documents written
  after the import only: the CIC statement checks (its type for its group,
  NFT account and Ninfa hosts, art link labels, value and comment lengths;
  one refused only for its comment is kept without it), with at most 20 NFT
  accounts and 100 statements kept in the order they are written. The
  chain's profile editor writes the avatar, banners, website and bio as
  free text (the bio up to 2,000 characters) and the chain takes up to
  65,536 bytes a field, so these get no FORMAT check: a bio is kept up to
  its column (16,000 characters), and one longer is left out, named in
  `docProblems`, logged and counted in the run's `biosTooLong`.

A document is the import's (`isImportedProfileDoc`, from the chain alone)
when its Profile record is version 1 (the number, or the string "1") and
was written at or below the import's done height (`GET /v1/membership`,
read every run): no identity existed before the import, identity
operations are refused while it runs, and PROFILE_REPLACE counts the
version up from 1. The start height isn't read (a gateway can leave it
out, or report a later one after a restart from a checkpoint). In the
block the import completed in, its units run before that block's
transactions; a person's own version 1 there is taken as the import's
too, without reading the import's document list as the profile site
follower does, and gets the SAFETY checks only. While the gateway gives
no done height (or one that isn't a whole number), no profile document is
applied: the profile columns and statements stay as they are, and the run
logs an error and notes it once in `docProblems`. A document held back, or
one not in the gateway's store, is applied by the identity's next change on
the feed or by the next full sync a person starts; a document whose read
fails keeps its identity on the retry list, so a later run applies it.
6529.io's API keeps its stored values as they are; the import's documents are those
values, so only what SAFETY refuses is left out of them. A document a
person writes after the import gets the statements' FORMAT checks whole,
statements they didn't change included, so until values unchanged from
the import's own document are exempt (#2669), the profile pages the API
serves may hide an imported profile's legacy statements that fail them. Nothing is lost on the
chain: the site writes each new document from the current one, every
field kept, and a full sync a person starts after that change restores
them. The
media host comes from `FILE_SERVER_URL`, which the API and the delegations
loop read from the same secret; the rebuild check's steps don't get it
(the prod CDN), and the import's heights and each Profile record are chain
reads, so the seed and the rebuilder write the same rows and problems.

One writer per `identities` column: from switch-on the mirror alone writes
`rep`, `cic`, `level_raw` and the profile columns, all from the chain (the
level is REP + TDH), and the TDH sync writes only `tdh` and `basetdh_rate`. A
level changes with REP, which the feed carries, and with each TDH day, which
it doesn't: when the chain's TDH day (`/v1/tdh`, read once a run) or the
identities a run reads show a day later than the last one seen
(`levels_tdh_day`, with the height it was first seen at), the mirror sweeps
the chain's level ranking (`/v1/identities/by-level`, its latest finalized
state, 500 identities a page), writing only `level_raw` of the mapped
identities, one statement a page. A page ranked below the height the day was
first seen at, or with a level of an earlier day, stops the sweep for the run
without saving. Every level write (feed, full sync or sweep) records the
chain height it was read at on the mapping (`level_height`; a sweep's is the
height its answer was read at, and a level the ranking leaves out is read
there), and no write puts an older level over a newer one. The sweep goes first in each run with a quarter of the time,
keeps its place in the state across runs, and starts again from the top for a
newer day. The help bot's credit category stays in 6529.io's ratings table as
a site feature, not counted as REP, and the mirror never touches it (written
in any case or spacing). It never
updates `tdh`, `basetdh_rate` or the xTDH columns of a row that exists (the
TDH loop owns them, and the xTDH columns stay at xTDH's last run), and a row it creates for a new consolidation
key starts from the profile's previous values. When wallets change keys, the
mirror calls the handlers in `src/identity-chain-mirror/membership-change.ts`
in its own transaction; the first queues every wallet of the rows before and
after into `transfer_reconciliations` for the holdings loops. In the same
transaction the regrouped wallets go to `identity_chain_regroups`; the
delegations loop re-keys TDH, owners, balances, activity and subscriptions for
them (up to 5,000 a run) and only then takes them off, so a run cut short
loses none. The pairs of identities it doesn't write (merged, closing, too
many wallets for a key) stay as they are.

From switch-on `identity_chain_rating_events` is the source of REP and NIC
notifications. The rating events follower
(`src/identity-chain-mirror/rating-events-follower.ts`, reading with
`rating-events.ts`) writes it. Like the wallet bindings follower it reads the
feed from the import's first block, whole blocks of the mirror's chain, only
the rating families: Rating (0x0701), RatingTotal (0x0704) and Category
(0x0705). Its place is in the `events_` columns of the mirror's state, which
only it writes: the next height (`events_next_height`), a ledger rebuild
under way (`events_rebuild_height`, `events_rebuild_after`), a gone height
seen once (`events_gone_at`) and the runs it has been stuck
(`events_stuck_runs`). It starts once the import has completed and the
identity sync has a place (`next_height`, set when the first full sync
starts), never goes past that place, and doesn't wait for the first full sync
to end: during one the feed goes first in every run and moves the place on.
So REP and NIC rating rows start once the import completes and the follower
reaches its end, normally within a run or two; the rows of ratings made
during the import come then. For the rows that notify (origin OPERATION) the
follower maps a rater or target the identity sync hasn't mapped yet itself,
up to 200 a page: it reads the identity at a finalized height at or past the
page and takes the identity sync's own id (`ProfileIds.profileIdOf`, stored,
so the sync later finds the same one; a merged, closing or walletless one
named without storing, as the sync names such a rater). The two never map at
the same time: the follower runs after the identity steps, and one Lambda runs
at a time. A failure that passes on its own (of the gateway: a height not
held, a timeout, the network, 429 or 5xx; of the database, by its MySQL
code: a deadlock, a lock wait, too many connections, read-only during a
failover, a new connection's handshake or connect timing out, refused,
reset, broken or lost, a host not found, or any error the driver marks fatal)
ends the follower's run before the page is written; one that keeps
coming back for a principal holds the page, and the stuck alarm calls a
person. When more than 200 are left to map
after some were newly named, the page is read again while time is left, going
on from there; ids named without storing (merged, closing or walletless
identities) are kept for the page in memory (forgotten when the chain
changes), not read or counted again, and
only ids stored count as a step on for the stuck alarm. An id that can't be settled yet
(a chain-made identity in its founder wait, an answer another node may give),
one whose mapping fails some other way (reported with the principal, as the
identity sync isolates such an identity), and the rows of other origins (the
import's above all) are written with a null id, which the fill below sets
once the identity sync maps it. Each page's rows, ledger
changes, category names, notifications and place are written in one
transaction. The REP and NIC notifications
(`rating-event-notifications.ts`, through `UserNotifier` as a rating given on
the site notified) are of the page's OPERATION rows with both ids mapped, of
someone else, that change the value, and whose block is at most 6 hours old
when the page is written, and only those not in the table already (by its
unique key, as the database compares it): a change notifies once, and the
follower catching up after a long stop or reading the feed again from the
import's start sends no news of the past. A row whose ids are set later by
the fill notifies no one. Each notification runs in a savepoint: one that
fails is undone, logged and reported in the run's rating event problems, and
the page goes on; one that fails in passing (a lock wait, a lost connection)
or a deadlock fails the page, which is written, and notifies, on the next run.
Notifications are rows (with their push outbox rows) in the same transaction:
nothing leaves before the commit. The
follower keeps its own copy of every rating in
`identity_chain_rating_ledger`, keyed by the record's key fields (rater,
matter, target kind, target, category) with the value, the height it was set
at and a `stale` mark, and the REP category names it has read in
`identity_chain_rating_categories`, so a cold start reads none again. Nothing
comes from 6529.io's ratings table, which the identity sync writes at newer
heights, so that sync can't change an event. Each run fills in profile ids,
then runs the follower last, after the identity steps (which leave it a
quarter of the time, and at least a minute when they run into it, never more
than a minute past the mirror's budget), also when one of them threw. Its first start clears the
ledger, the rows and the names in the transaction that saves its first place;
without the import's start it logs an error and builds the ledger at the
latest finalized height (as after a gap), with no rows before it.

Each Rating record of an identity gives one row: the block's height and time
(`block_time_ms`, the block's slot start), the rater and target principals
and, when mapped, their profile ids (made here only for the rows that notify,
as above; each run fills in those of the rows whose principal is mapped since,
by primary key, 5,000 ids a statement, at most 500,000 ids and a quarter of
the follower's time a run, going on next run from where it got to: every row
until a whole pass has run after a full sync ended, since the import's rows
wait on the first one, which can take more than a day, then the rows written
in the last day. Where a pass got to, and whether that whole pass has run,
are kept in memory only: a cold start begins again from the window's first
row, and runs one whole pass again. A principal never mapped, merged or
closed, can leave one null), the matter
(REP, or CIC for NIC), the REP category's name (`''` for CIC; cut to 100
characters, noted), the value before and the new one (`old_rating` and
`new_rating`, bigint; 0 when removed), `total_after`, the record's `byImport`
and raw `writer` (`tx:<op>` or `system:<step>`), and `origin`: IMPORT below
the height the import ended at, and from it OPERATION for a RATING_SET
transaction, CAP_CUT for the daily rating reduction (RATING_SCAN), IMPORT for
no writer on a record the import wrote, UNKNOWN otherwise. Only OPERATION
notifies.

The value before is the ledger's (0 without a row). A key whose ledger row is
marked stale (a record of it the follower couldn't read) reads it from the
chain at the height before; when the gateway no longer holds that height the
row is still written, with the ledger's value and origin UNKNOWN, and noted
in the report. `total_after` is the target's total in that matter and
category after the block: its RatingTotal record; without one, the ledger's
total plus the change when none of its rows is stale, else the chain's
totals of the target read at that height (when the gateway no longer holds
those, the ledger's guess, noted). The node serves pinned reads of its last
64 views only, so these reads work only for recent heights; a refusal from a
node that hasn't finalized the height yet is not taken for gone: the page
waits.

When the gateway no longer holds the follower's place, the follower notes
the height, and only when the next run finds it gone too (one answer may be
a node's) does it rebuild the ledger: it empties it and lists every rating
of the identities with raters at the latest finalized height (500
identities a page, eight targets read at once, a page per transaction, all
pinned to that height, its time logged); then it goes on from the next one. The heights from the gap to that height give no rows (logged).
When the gateway drops the pin during the rebuild, it starts again at a
newer one.

Rows are written with `on duplicate key update id = id` (one row per height,
rater, target, matter and category), so a page read again writes no row
twice and a run cut short loses none. A record that changes nothing (a value
before equal to the new one) or of the help bot's credit category writes no
row but still updates the ledger. A record whose key can't be read, or a REP
category the chain has no name for, is left out, logged and listed in the
run's report, and the place moves on; a value without its fields, or one it
can't hold exactly, is never taken for a removal and marks its key stale.
Any other read that fails (a category name, a value before, a total), or a
run's time running out before a read, ends the follower's run before the
page is written, so the page waits; that failure goes to the run's report
(the first 50 problems listed, the rest counted) and doesn't fail the run.
When the follower hasn't moved for five runs while behind the identity sync
(or in a gap), it logs an error and the delegations loop fails the run, so it
alarms, once the profile site followers have run. A Rating
record from the import's end on with no writer (an old gateway) has origin
UNKNOWN and notifies no one; the run logs one error and counts them in its
report. A full sync and a retry of keys write no rows. A relaunch clears the
ledger, the rows, the names and the place, and the follower starts again
from the new import.

`identity_chain_wallets` holds each bound wallet's principal and the chain
height it has been bound to that principal since
(`wallet-bindings-follower.ts`). It follows the feed's AddressBinding records
with its own cursor (`bindings_next_height`) from the import's first block;
rows and cursor are written in one transaction. When the gateway no longer
holds the cursor's height, the import's start is unknown, or a record's wallet
can't be read, it lists the membership at one pinned height and stores every
wallet as bound since then: later than the truth, never earlier; from then on
no first binding is recorded (nor after a binding whose principal can't be
read). The mirror names its chain by the network id (`chain_id`); on another
one, read three times a second apart (one answer from a node of another chain
wipes nothing; while the answers differ the mirror doesn't run), as after a
relaunch, which only test chains have, the bindings and first bindings start
again empty, the mappings of identities made on the old chain go (and every
mapping's level height), and a full
sync rewrites the identities of the new chain; rows of identities only the old
chain had are not deleted. `IdentityChainLookups` (`identity-chain-lookups.ts`)
answers "the principal of wallet W at height H" from that table below its
cursor, on the chain the gateway serves, else from the wallet's history on the
chain where that history is exact (a history held from the import's start
says "bound to none" before a wallet's first change), and throws
`WalletPrincipalUnknownError` when neither can say; and "the principal of
profile id X" from the mapping or the import. As its last step the delegations
loop calls `followProfileSites()`, which runs the followers in
`PROFILE_SITE_FOLLOWERS` with `GatewayProfileSitePort` (`profile-site-port.ts`)
for at most four minutes: the profile site index's chain reads, served from
the gateway client and the mirror's profile ids.

The rebuild check (docs/rebuild-check.md) rebuilds the mirror's tables with
the mirror's own code (`identity-chain-mirror.rebuild.ts`). The rebuilder
`identity.chain-mirror` runs it from empty tables against the run's gateway
source, run after run, until a full sync has ended and the feed, the wallet
bindings and the rating events are past the source's finalized height, which
must be the mark; a source that moves on during the step fails it. The seed
`identity.probe-profiles` first writes 6529.io's rows from before switch-on
that the chain doesn't hold (placeholder profiles, a TDH-only identity, and
an address-only identity on the founder's wallet), takes the switch-on
record from them, then runs the mirror the same way, as the delegations
loop does from switch-on, so the world's actors get their profiles from the
chain, then 6529.io's own writes after it (TDH on an identity):
`rebuild-world/site-rows.ts`. The switch-on record (`switch-on-record.ts`,
in the TDH-only record's format) holds every identities row with no handle
and no chain identity, and its address keys, as 6529.io held them right
before the mirror's first run; the rebuilder loads its rows first, so the
mirror adopts the same ids on equal keys (the founder's chain identity
takes the address-only row's id on both sides). The rebuilder then reads
the placeholder profiles from the "placeholders at freeze" file
(`placeholder-restore.ts`, pinned by its SHA-256), since after a drop the
mirror has no profiles to list them from: it lists them as the mirror's
first run does, runs the mirror, then restores each one no chain identity
took, its profile and, without the wallets bound on the chain, its
identities row and wallets, refusing one whose profile id a `profiles` row
already holds. A second seed
plants one reference of each kind to an untaken placeholder
(`rebuild-world/placeholder-references.ts`). Neither step calls the
membership handlers: the holdings queue is the holdings loops' input, and
the check rebuilds the holdings tables from `address_consolidation_keys`
itself. For the same reason both take the regrouped wallets off
`identity_chain_regroups` at their end, as the delegations loop does once
it has re-keyed them, without the re-keying. Without a gateway whose status
has an identity import (another area's run, with that area's recording)
the seed writes the world's actors as plain rows instead
(`seedProbeIdentities`). The source is a
devnet's identity world, captured in the shared gateway recording beside
the waves area's world, with its profile documents in the recording's files
directory; `rebuild-world/world-ids.ts` holds its ids, from the capture's
identity-world.json.

What the chain alone does not give back: values the mirror takes from its
own clock or makes up (ratings' `last_modified`, delegations' and profiles'
`created_at`, profiles' `updated_at`, consolidations' `created_at` and
registration times, statements' ids and `crated_at`), EXEMPT by name until
they come from block times; the placeholder profiles, which the rebuild
reads from the placeholders file; the rows only the switch-on record
carries, which the rebuild loads from the rebuild world's own take until the
team's is pinned (`SWITCH_ON_RECORD_PINS`), planned rows until then; and TDH
on identities rows (`tdh`, `basetdh_rate`), which only the TDH loop writes,
column plans until the TDH area's `tdh.chain-days` writes those columns.

#### Identity lookups from the chain

`FEATURE_IDENTITY_READS_FROM_CHAIN` moves the lookups of one identity onto
the chain: by wallet, handle and profile id in the identity fetcher, the
login context (`getAuthenticationContext`, on every HTTP method) and handle
availability. `ChainIdentityReads`
(`src/identity-chain-mirror/chain-identity-reads.ts`) reads them through the
gateway and answers in 6529.io's identity row shape. The flag merges off and
stays off at switch-on: with it off, these lookups read the `identities`
table, which the mirror keeps from the chain, about a minute behind. It is
turned on later, after a day of the shadow counter's figures (below) and the
gateway's capacity checks.

To turn it off, set `FEATURE_IDENTITY_READS_FROM_CHAIN` to `false` in the
API Lambda's own environment: read the function's current environment,
change that one key, and write the whole environment back (a write of that
one variable alone replaces all the others). New invocations get new
instances within about a minute. Never put the flag in the shared Lambda
secret: the secret is loaded over the environment at cold start, reaches only
new instances, and would switch the flag on for the other Lambdas that run
the same code.

The lookups have their own gateway client (`identityReadsGatewayClient`):
the same URL, key, head time and cache size as `chainGatewayClient`, with
`CHAIN_GATEWAY_IDENTITY_RETRIES` (default 1) and
`CHAIN_GATEWAY_IDENTITY_TIMEOUT_MS` (default 3,000 ms), so a request waits
less on a gateway that doesn't answer. Relayed submits and every other
reader keep the process-wide client and its settings.

When the gateway can't answer any of a lookup's reads (the identity, its
profile document, the import's answers about its profile id) for a lookup by
wallet, handle or profile id (a network error, a timeout, `not_held`,
`height_gone`, `bad_answer`, `wrong_network`, or HTTP 429, 500, 502, 503
or 504), the lookup is answered from the `identities` table, the rows it
reads with the flag off, and the response carries
`X-6529-Identity-Source: mirror` (exposed to browsers through CORS). This
holds only while the mirror is fresh: its identity sync saved a page, or
ended a run caught up with the feed's head, within the last 30 minutes
(`identities_synced_at` in `identity_chain_mirror_state`, written with each
page's place), and its tables are of the network the lookups' client last
read (not compared before that client has read a head). Otherwise the lookup
answers 503 (`IDENTITY_READS_UNAVAILABLE`). Only the identity sync sets that
time: a save of the wallet bindings or the rating events follower doesn't,
a page that fails moves nothing, a run that stops before the head without
an error (reads behind the feed, a pin refused, a page of another chain) or
throws after reaching it counts only the pages it saved, and a relaunch
clears it. A mark says the identity sync is writing, not that its tables
have caught up: a mirror working through a backlog marks with every page.
In normal operation the gap between marks is a few minutes. The window
covers the delegations loop's worst stacked run, about 24 minutes between
marks on a healthy mirror (a run whose rating events, re-keying and profile
site followers take the whole Lambda, followed by a TDH resume and a wallet
bindings backlog): a 503 on a healthy mirror is worse than a read a little
stale. A fallback whose read of the mirror's tables fails (a database error,
say) answers the same 503; its WARN names the error's code (or its class),
never its message, and is counted apart from the stale mirror's. A
TypeError, ReferenceError or RangeError there is taken as a bug and goes
through as before. Handle
availability never falls back: a gateway failure there answers 503. A
profile document that can't be read (bytes that don't decode, a CID that
doesn't match) is left out: the identity is answered without it. Any other
failure goes through as before. A login context with a profile is kept in
memory for a minute on the instance, so a login answered from the mirror's
tables can be reused for that minute without the header. Each fallback or
503 logs a WARN, at most one a minute per instance for each lookup kind and
outcome, with the count since the last. A profile document a lookup reads
gets the mirror's SAFETY checks of the avatar and banners (one refused is
answered as none); its statements, which a lookup doesn't give, aren't read
or checked.
The mirror's state row is read only with the flag on or on the fallback
path, at most once per head time (`CHAIN_GATEWAY_HEAD_TTL_MS`) on each
instance. With the flag off, the lookups make no gateway call and no
database read they didn't make before.

The shadow counter (`src/identity-chain-mirror/identity-reads-shadow.ts`)
says what the lookups would ask the gateway, with the flag off or on. Each of
the five call sites notes the lookup's kind (`login`, `by_wallet`,
`by_handle`, `by_profile_id`, `availability`) and key, in memory only: no
gateway call, no database read. A lookup is a would-send when its kind and
key weren't seen on the instance since the head was last read (the client
answers a repeat from its cache while its head is fresh), and counts two for
a placeholder handle (`id-0x...`). Like the client, the counter counts a
head read on the first lookup after the last head read's TTL has run out,
which `would_send` includes, and then counts every key again, as the pinned
height may have moved. Once a minute each instance logs one line, written by
the first lookup after the minute ends (there are no timers):

```
[IDENTITY READS SHADOW] window_start=2026-11-28T10:41:00.000Z window_s=60 flag=off login=12 by_wallet=3 by_handle=40 by_profile_id=7 availability=1 would_send=55 head_reads=4 head_ttl_ms=2000 mirror_fallbacks=0 mirror_503=0
```

The figures are estimates. An instance's last minute before it is shut down
isn't logged. A lookup may need more than one read (a profile document, an
identity the mirror hasn't mapped yet). With the flag off, handle
availability also runs the fetcher's handle lookup (and the wallet's, when
signed in), which are counted too, though with the flag on it asks the chain
once.

To read a day of it, run this in CloudWatch Logs Insights on the API
Lambda's log group over 24 hours. Each line gives one instance's counts for
one minute; the first `stats` adds the instances up for each minute, and the
second gives the median, p95 and max per second over the day. Minutes
without any lookup have no line and aren't counted.

```sql
filter @message like /\[IDENTITY READS SHADOW\]/
| parse @message /window_start=(?<window_start>\S+) window_s=(?<window_s>\d+) flag=(?<flag>\w+) login=(?<login>\d+) by_wallet=(?<by_wallet>\d+) by_handle=(?<by_handle>\d+) by_profile_id=(?<by_profile_id>\d+) availability=(?<availability>\d+) would_send=(?<would_send>\d+) head_reads=(?<head_reads>\d+) head_ttl_ms=(?<head_ttl_ms>\d+) mirror_fallbacks=(?<mirror_fallbacks>\d+) mirror_503=(?<mirror_503>\d+)/
| fields (login + by_wallet + by_handle + by_profile_id + availability) / window_s as lookups_per_s,
    would_send / window_s as sends_per_s,
    head_reads / window_s as head_reads_per_s
| stats sum(lookups_per_s) as lookups, sum(sends_per_s) as sends,
    sum(head_reads_per_s) as heads by window_start
| stats pct(lookups, 50) as lookups_per_s_median,
    pct(lookups, 95) as lookups_per_s_p95,
    max(lookups) as lookups_per_s_max,
    pct(sends, 50) as sends_per_s_median,
    pct(sends, 95) as sends_per_s_p95,
    max(sends) as sends_per_s_max,
    max(heads) as head_reads_per_s_max,
    count(*) as minutes
```

`sends_per_s_*` is the figure for the gateway's capacity check: the requests
a second the lookups would send with the flag on, head reads included. If
the console refuses the two `stats` commands, run the query without the
second `stats` over the day, export it, and take the median, p95 and max of
`sends` from the export.

#### Chain ids of 6529.io objects

`chainIdResolver` (`src/chain-ids/chain-id.resolver.ts`) maps a wave,
group, entry (drop), competition or identity between its chain id (`0x` and
64 hex digits) and its 6529.io id, one indexed query per call, by the
mirror's id rules (`src/waves-chain-mirror/waves-chain-mirror.ids.ts`). It
reads the chain index's tables (`chain_waves`, `chain_groups`,
`chain_decisions`, `chain_entries`) while the index's state row is of
`WAVES_SETTLEMENT_NETWORK_ID` (any network when that is unset; no full read
needed), counting a legacy id only on a row the import made, and
`identity_chain_principals` only once the identity mirror has listed its
placeholders on that network. An object they don't name is unknown, never
guessed. A principal merged on the chain resolves to the
identity it was merged into (asked of the gateway, a bounded number per
call, only when its profile has no identity row); a closed one is unknown. A group is
linked through `community_groups.chain_legacy_uuid`, the UUID the import
derives from the group id (`legacyUuidOfGroupId`), written on insert and
filled by `dbMigrationsLoop`; a UUID two groups share is unknown.

The API takes these chain ids wherever it takes a 6529.io id.
`chainIdInputs()` (`src/api-serverless/src/chain-ids/chain-id-inputs.middleware.ts`),
mounted on `apiRouter` before the freeze middlewares, rewrites a chain id in
a path segment, query value or body field that its rules
(`chain-id-inputs.rules.ts`) name to the object's 6529.io id: a drop by its
entry, a v3 `entry_id` within the decision of the path. It makes one resolver
call per kind per request, and none when the request holds no chain id. A
chain id the resolver does not know stays as sent. When the lookup fails, a
write fails with the error and a read goes on with the ids as sent (an object
made on the chain is stored under its chain id), except that a competition's
chain id becomes the UUIDv5 a decision made on the chain is stored under.
Spec validation, the freeze
checks and signature checks see the 6529.io ids, so clients sign 6529.io ids.
`chain-id-inputs-coverage.test.ts` fails when an id slot in `openapi.yaml` is
neither covered by a rule nor excluded with a reason. The identity key lookups
(`getIdentityAndConsolidationsByIdentityKey`, `getProfileIdByIdentityKeyFast`)
also take an identity's chain id.

### Ordinary Ethereum RPC boundary

The shared provider in `src/ethereum-rpc/` reads the server-only
`ETHEREUM_RPC_URL` for mainnet after environment/secrets loading. Sepolia and
Goerli compatibility paths require their own explicit URLs; missing configuration
or unsupported chains never fall back to mainnet or an Alchemy key-derived URL.
Ethers retains chain-ID verification. Standard compatibility reads keep their
retry and response-shape contracts; CMS ENS owns a separate bounded transport
using the same URL, and marketplace batch preflight retains its abortable raw
transport with an explicit mainnet chain check.

`src/alchemy-sdk.ts` now owns only NFT REST and `alchemy_getAssetTransfers`.
Mixed indexing jobs use both clients without changing pagination or checkpoints.
Non-standard `trace_transaction` has a separate provider policy: Alchemy normally,
or the existing mainnet 6529 trace endpoint with Alchemy fallback where selected.
Selecting traces does not select the transaction/receipt provider. ENS no longer
has a hidden 6529 endpoint fallback; its Universal Resolver fallback uses the
configured ordinary provider. The shared provider (`getEthereumRpcProvider`)
keeps CCIP-Read disabled, so request-path forward lookups and reverse lookups
through it (identity search, ratings, drop nominations, primary-address
changes, ENS discovery) resolve on-chain records only; off-chain names are
filled in by ENS refresh, whose isolated provider performs CCIP-Read over the
public-network transport. API forward lookups have a ten-second deadline.
Fallback errors retain their null result and emit only allowlisted
categories, separating resolver reverts from transport and off-chain failures
without logging raw errors or revert arguments.

ENS refresh uses an isolated provider per wallet with a ten-second total lookup
deadline, shortened to the remaining work budget. It owns and cancels both RPC
and CCIP gateway HTTP requests, retaining mainnet verification and CCIP callback
handling. Refresh reserves at least one minute for persistence and teardown.
Resolver-controlled CCIP gateway requests require public IP literals and public
DNS answers pinned to the connection, including on redirects. The configured RPC
endpoint retains its trusted network policy. Redirects strip credentials across
origins, and HTTP responses and decoded gzip output are limited to one MiB.
Provider failures preserve the cached name and timestamp; failed wallets are
excluded from subsequent batches in that invocation and retried on the next
schedule. Successful lookups, including authoritative resolver absence, retain
the existing persistence behavior. Refresh stops after 500 unavailable lookups
per invocation to bound retry-exclusion query size during an outage. Discovery and other ENS callers keep their
existing lookup contract.

`NFT_INDEXER_RPC` remains the independently configured NFT-link capacity
boundary (the external collection indexers that also used it are removed). The unused API-root AWS Managed Blockchain `/rpc` proxy,
including `/rpc/test` and all sub-paths, has been removed; requests fall through
to the normal 404 response. The separate `rpc1.6529.io` endpoint, still used for
app-wallet fallback and mainnet tracing, is not deployed from this repository
and was not changed by this API retirement. The `rpcProxy` Lambda is not in this
repository's deploy catalog and is no longer in the production monitoring
inventory; see [operational monitoring](../ops/monitoring/README.md). The bulk
indexer and tracing exceptions are not controlled by `ETHEREUM_RPC_URL`.
See the [implementation and rollout record](ethereum-rpc-provider-portability.md)
and the historical [foundation record](../ops/workstreams/ethereum-rpc-foundation/README.md).
Configuration is loaded once by warm services; redeploy/restart affected services
when changing endpoints. No database, API schema, queue or deployment-workflow
change is needed.

### NFT link preview job recovery

The resolver records `media_preview_queued_at` using database time when it claims
an enqueue. During a normal metadata refresh, an unchanged-source `PENDING` or
`PROCESSING` preview can be requeued only when both its enqueue timestamp and
worker lease are older than ten minutes. This exceeds the preview worker's
120-second runtime and the queue's 300-second visibility timeout. A row lock
serializes concurrent producers, and the new enqueue timestamp prevents repeated
refreshes from flooding the queue. Legacy pending rows with no enqueue timestamp
are eligible when they have no recent worker lease. Recovery preserves cached
preview URLs and invalidates the old completion lease; READY records and the
existing oversized-media cooldown are unchanged. This is demand-driven recovery,
not a scheduled sweep: the NFT must be refreshed again.

The nullable column is added by the existing entity-sync deployment. Deploy
`dbMigrationsLoop` before `nftLinkRefresherLoop`, `api` (`seizeAPI`), and
`nftLinkMediaPreviewLoop`. Old producers remain compatible but do not recover
stalled jobs until updated. No API schema or alert configuration changes.

### NFT link media preview size failures

Preview images and unrecognized content retain their configured byte cap (30 MB
by default; production currently uses 200 MB). Byte-identified video has a separate
250 MB default cap (`NFT_LINK_MEDIA_PREVIEW_VIDEO_MAX_BYTES`); MIME headers alone
do not grant that allowance. Videos are copied, not transcoded. A typed header or streamed
byte overrun records FAILED and preserves cached preview URLs. A repeated
resolution of the same original source under the same observed image/video policy waits one
hour before enqueueing another preview attempt. The first failure is still
reported; ordinary decoder, HTTP and network failures retain their existing
retry behavior. Expiry permits the next demand-driven attempt, not scheduled
work. Source changes, a newly observed cap/policy version, malformed state and
successful generation reset eligibility. A smaller asset at an unchanged URL
can wait one hour plus the time until another resolution request.

The private preview error/state column holds bounded versioned oversize data,
or a UUID lease marker while PROCESSING. Public API and drop mappers exclude
this field. Every terminal worker update requires the exact marker, source
hash and PROCESSING status; READY clears the marker and failures replace it.
Worker lease and completion timestamps use the database clock. Active legacy
leases are respected; expired leases can be reacquired. Invalid timestamps
cannot impose an indefinite cooldown, and locks more than one lock TTL into the
future are treated as invalid. The owning AbortController disposes rejected response
bodies and requests. The existing HTTP timeout covers headers; a separate
`NFT_LINK_MEDIA_PREVIEW_DOWNLOAD_TIMEOUT_MS` deadline covers DNS, all redirects
and the full body, defaults to 90 seconds, and cannot exceed 90 seconds.
Each download owns cancellable A/AAAA DNS queries (without OS hosts-file
lookup), checks both families for private addresses, and pins the selected IP.
The header byte limit is intentionally coarse because MIME types can mislabel
video; byte sniffing applies the image or video cap during streaming. This
reserves time within the 120-second preview worker for upload and persistence.
For animation/video cards with a distinct metadata image, the worker falls back
to that image when the preferred animation exceeds the byte limit, returns
HTTP 404/410, or is HTML. The fallback shares the original download deadline,
uses the image byte cap and the same URL/DNS/redirect guards, and must decode
successfully through the existing image renderer. Other HTTP errors and timeouts
remain failures. A successful fallback stores an image preview while preserving
the original animation metadata and source hash for lease fencing/cache reuse;
missing or failed fallbacks retain the existing failure/unsupported behavior.
A READY image fallback is reused under the original source hash; recovery of
the same animation URL does not automatically replace it with a video preview.
Oversize records include both limits so scheduling and processing share the same
policy; legacy records become eligible once under the new policy.

Secrets are loaded once per warm process. A cap change resets eligibility only
after each caller observes that configuration; deliberate changes must refresh
the affected preview worker and resolver/API producer processes. Old in-flight
workers do not enforce the new lease marker. A coordinated rollout must drain
the preview event source for the old worker's full 120-second timeout before
claiming universal completion fencing. The resolver/API inline fallback can
enqueue preview work, but only the preview worker downloads and renders it.
Old producers may still enqueue during mixed rollout, so cooldown acceptance
also requires the relevant producers to be current. No schema synchronization
or media deletion is needed, and rollback treats the private marker as ordinary
error text. None of these controls guarantees preview output for oversized
assets or identical fallback behavior across frontend views.

### NFT link refresh outcome monitoring

The SQS refresher opts into one metadata-only Embedded Metric Format record
(`6529.nft.refresh.v1`, namespace `6529/NftLinkRefresher`) after each successful
persistence. Retry attempts and lock/eligibility skips do not count as completed
refreshes. Dimensions are the fixed environment and provider; canonical-link
hashes are source-log evidence only. The API's synchronous resolver keeps its
existing notification policy, and refresh timing/cache semantics are unchanged.

Recognized required-page 404s, bounded HTTP timeouts, retryable HTTP statuses
and known network faults retain warning logs and outcome counters. Intermediate
retries do not notify. Unknown errors, access denial, noncanonical 404s,
persistence failures, preview/notification failures, and Lambda platform errors
retain operational notification paths. Cancellation caused by the refresher's
HTTP timeout is explicitly typed; arbitrary abort messages are not classified.

The source monitoring stack owns provider-level CloudWatch incidents: 5% failed
eligible outcomes with at least 20 samples in each of three consecutive
five-minute periods; and a 15-minute newly-unavailable surge with at least 20
completed outcomes and either five new failures comprising 10% of completions,
or five previously working links newly failing. A link contributes to the new
count only when its persisted failure episode starts; repeated 404s contribute
to unavailable counts only. Success resets the existing failure episode.
Both alarms require successful observations and at least 20 outcomes for
recovery as well as detection; missing or sub-gate traffic preserves state. These are initial operational thresholds,
not a product freshness SLO or proof that every affected link recovered.

Existing platform/OOM alarms remain. The NFT queue additionally alarms on a
30-minute oldest-message age in three of five minutes and on any visible dead
letter. The source stack owns the dedicated NFT outcome dashboard and must deploy before the worker.
See [monitoring policy and rollout](../ops/monitoring/README.md#nft-refresh-outcomes).

### NFT link refresh bounds

The `nft-link-refreshes` SQS event source caps concurrent invocations at the
worker's reserved concurrency (20), so polling does not exceed its execution
capacity. The source monitoring stack requires throttles in three of five
one-minute periods before raising the refresher throttle alarm; invocation
errors and OOMs still alarm immediately.

`nftLinkRefresherLoop` applies a 90-second resolution budget, reduced to leave
10 seconds before the Lambda deadline and processing-lock expiry. Its RPC
transport cancels connections and response bodies after five seconds; metadata
HTTP requests also observe the overall budget. Retries stop when the remaining
budget cannot cover their backoff and another RPC. Failed resolution preserves
cached metadata and releases the existing processing lock.

For a verified Manifold listing whose selected token has no media, the resolver
can read an Ethereum mainnet ERC-721 token's `tokenURI` through `NFT_INDEXER_RPC`.
It retrieves the metadata through the bounded public HTTP client and sends the
resulting image or animation through the existing preview pipeline. Successful
media recovery skips the listing page's Open Graph fetch.

An exact HTTP 404 from a required Transient or Manifold canonical page ends
further attempts in that eligible run. The internal nullable
`nft_links.refresh_retry_state` JSON records a versioned, page-scoped delay:
5 minutes, then 15 minutes, then at most 60 minutes, with 0–10% negative jitter.
Both API enqueue paths and the worker's primary-row transaction enforce it.
This remains demand-driven: future reads or queued work can retry after the
delay; there is no periodic retry sweeper and no terminal invalid-NFT state.
Success clears the delay and retains the ordinary two-minute refresh interval.
Failure keeps cached metadata, media, price and last-success time. A processing
lock timestamp fences late writes after another worker takes ownership.

Only typed errors from the required canonical HTML fetch qualify. A Transient
HTTPS redirect from `transient.xyz` to `www.transient.xyz` also qualifies when
the path and query are identical and neither URL introduces credentials,
an explicit port or a fragment. Only a boolean identity result is retained;
the final redirect URL is not stored on the error. Optional title enrichment,
all other URL redirects, asset/metadata API 404s, 429s, 5xx responses and
contract reverts retain their existing retry policy. Retry
state is internal to persistence and is not added to the public NFT-link model.
Old writers invalidate stale retry state by advancing the attempt timestamp or
clearing the failure fields. Queued messages from older producers remain
subject to the upgraded worker gate.

Before deploying these callers, explicitly run `dbMigrationsLoop` with
`schema_scope=nft-link-page-retry`. This inspects the single NFT entity and
permits only `ALTER TABLE nft_links ADD refresh_retry_state json NULL`; it
rejects unrelated schema drift and skips full synchronization, migrations,
backfills and retention. Leave the nullable column in place during application
rollback. The resolver worker and API are primary callers; help-bot reply,
release-note generation and media-sanitizer broadcasts can also enqueue via
drop mapping. Updating an entity import alone does not require a fleet rollout.

The SuperRare adapter preserves the ERC721 `tokenURI` path. A contract revert
can fall back to `uri` only after positive ERC1155 interface detection; transport
failures and unsupported interfaces remain failures. ERC1155 `{id}` placeholders
in the metadata URI and consumed metadata strings use the standard 64-digit
lowercase hexadecimal token ID. Existing URI normalization and bounded HTTP
handling apply; this does not establish token existence or media availability.

Foundation links resolve through on-chain `tokenURI` and token metadata only;
the indefinitely closed Foundation marketplace is never fetched for Open Graph
enrichment, including when only the title is missing. Required token-URI RPC
transport errors and metadata HTTP/JSON failures propagate unchanged through
the existing retry and operational health policy. A confirmed EVM revert with
returned revert data, an empty token URI, or successfully read metadata without
media produces a typed, canonical-ID-scoped unavailable outcome instead.
Inline `data:application/json` metadata is decoded locally (literal UTF-8,
percent-encoded or base64), with a 2 MB decoded limit. Malformed or unsupported
inline payloads use the unavailable outcome rather than HTTP retries. Embedded
base64 PNG, JPEG, GIF and WebP images require matching file signatures and an
encoded URI no longer than 65,535 characters to fit the existing media column.
The 65,535-character URI cap limits embedded rasters to about 48 KiB decoded,
even when the preview worker's general byte budget is larger. A configured
preview byte limit below that size is also enforced. The worker decodes those
images locally and runs the existing Sharp sanitization and WebP derivative
pipeline. Inline SVG, HTML and other active content remain unsupported; external
HTTPS media retains the existing network guards.
The full inline source remains in storage and REST responses. `MEDIA_LINK_UPDATED`
WebSocket patches substitute an existing preview card URL or null for inline
`media_uri`, keeping image bytes out of the 32 KiB frame budget; clients retain
their current preview when that field is null. A newly resolved inline image
without a cached preview becomes visible on the next REST read. Preview queue
messages carry only the canonical ID and source hash, and preview success logs
do not include embedded image bytes.
Collection naming and market reads remain optional enrichment.

A Foundation media-unavailable refresh ends its immediate retry loop, stores
`MEDIA_UNAVAILABLE`, preserves the complete prior card, media URI, price,
last-success time and preview derivatives, and releases its processing lock.
It does not enqueue an empty preview or emit an individual operational error.
The existing `refresh_retry_state` JSON uses the distinct
`FOUNDATION_MEDIA_UNAVAILABLE` code and the same demand-driven 5-, 15- and
60-minute bounded backoff as required-page failures; no schema change is
needed. Availability outcomes feed the existing provider-level unavailable
metrics and surge alarms, while actual upstream failures remain in failure
health. Successful media resolution clears the retry state; omitted descriptive
fields retain their previously cached values unless discovery identifies a
different token. Foundation link acceptance and the frontend card/preview API
shape remain unchanged.

The Manifold adapter requires selected-token and token-asset responses to match the requested
instance ID and rejects known ID mismatches on legacy responses too.
When present, it reads string metadata from `publicData.selectedToken`
or `publicData.tokenAsset` (the latter also supports animation metadata)
and normalizes supported decentralized media to HTTP(S) without credentials;
the existing preview download safety checks still apply. Complete title and media
avoid an unnecessary canonical-page OG fetch. Listing metadata does not prove an
active sale, so these cards use the unknown sale state and a view action. Legacy
claim and edition field extraction remains available when both token shapes are absent,
including older responses without a recognizable instance ID. A listingType-only
response keeps those legacy assets and uses an unknown market state with a view
action, without inferring a claim price.

NFT resolution and preview transitions capture a WebSocket outbox event in the
same database transaction. The post-commit notifier wakes `websocketOutboundHandler`;
its scheduled fallback recovers a lost wakeup. The worker resolves current NFT
state, materializes durable recipient jobs, and queues `MEDIA_LINK_UPDATED`
frames for capable clients. Legacy connections retain immediate NFT broadcasts;
a producer deadline cannot discard capable-client committed delivery intent.
See [WebSocket outbound delivery](./websocket-outbound-delivery.md).

A refresh broadcasts `MEDIA_LINK_UPDATED` only when the client frame changed:
it compares the frame built from the row it locked with the frame built from
the updated row, leaving out `last_successfully_updated`. That timestamp counts
as a change only when the previous success is unknown or at least a day old, so
clients' 3-day stale badge stays correct. Each decision emits
`MediaLinkUpdateSent` or `MediaLinkUpdateSkipped` in `6529/NftLinkRefresher`.
On this branch the check gates only the legacy direct broadcast: the refresh
transaction still captures the outbox event, and an unchanged refresh still
wakes `websocketOutboundHandler`, so capable clients keep their delivery.

### NFT market depth and activity

`marketStatsLoop` legacy price pagination and market-depth REST requests share
the existing Redis OpenSea request quota. Atomic grants space requests across
workers; HTTP 429 responses publish a shared cooldown that honors Retry-After
and cannot shorten another worker's pause. Waiting workers recheck the cooldown
before acquiring quota. The existing rolling-window key remains compatible with
older workers during deployment. Without Redis, pacing and cooldowns apply per
client. The added keys use a hash tag containing the full legacy quota key, so
all Lua keys share its existing Redis Cluster slot without renaming it.
Throttled pages can make up to twelve attempts within the caller's
deadline, with capped exponential backoff; other failures retain their existing
attempt limits. Successful price pages proceed as quota permits, and incomplete
scans never replace stored prices.

`marketStatsLoop` publishes complete OpenSea order snapshots atomically with
current orders and a persistent queue for reconciling disappeared orders.
Publication uses a `READ COMMITTED` transaction, locks the collection state and
inserts its archive, then acquires the same exclusive row in
`market_depth_publication_locks` across all four collectors before replacing
current orders. The shared
transaction lock prevents reciprocal PRIMARY-index insertion deadlocks between
different collections and releases on commit or rollback. Fetching, normalization
and compression, partition locking and archive insertion remain outside the
shared lock. Each publication logs `lock_wait_ms`,
`lock_held_ms` (through transaction finalization), `insert_ms` (order mapping,
SQL construction and all insertion chunks), total time, row count and outcome;
failed phases retain their measured timing without logging order payloads.
Snapshot reads retain their existing transaction isolation so metadata and
orders come from one consistent view.
Existing price statistics run concurrently with an independent deadline; both
tasks finish before the database context closes. Collection books are attempted
before lifecycle maintenance, which prioritizes status reconciliation and
checkpoints bounded REST catch-up batches.
`marketDepthStreamLoop` records live order lifecycle events, while REST event
catch-up and per-order status checks recover supported missed observations.
Stream appends opt into the shared SQL execution budget, with a five-second
total deadline and one-second finalization reserve within the remaining run
budget. The SQL owner finalizes the transaction or disposes of its connection
before the stream retries or closes its database context. Pre-commit failures
can retry after cleanup; an unacknowledged COMMIT leaves the batch unconfirmed
and stops retries and final draining. Acknowledged commits remain confirmed
through connection cleanup failures. REST appends retain their existing session
and transaction behavior.
Seven `market_depth_*` tables coordinate publication and retain immutable
compressed archives, current orders, collection state, events, cursors and retry
work. All amounts and quantities
needed for normalization preserve exact integer strings.
After each refresh, a bounded retention pass removes the collection's events
older than 30 days, snapshots older than 14 days and reconciliation rows older
than 7 days. It keeps the latest snapshot and the history of orders in the live
book; the activity feed applies the same 30-day event window. In production,
completed hours of events and snapshots are first archived to S3
(`Prod-MarketArchive`), and retention deletes nothing past the archive
watermark.

The API exposes currency-specific quoted depth for an individual token and a
merged feed of canonical transactions and market actions. Quoted quantities can
share inventory or funding and are not a verified executable security budget.
The activity feed uses the API read pool, including partition discovery and
history metadata. Token activity selects bounded token and collection-event
pages separately, then merges their IDs before fetching public event fields.
Without an action filter, the token/time index is forced for the token's own
page, and for the collection page unless a wallet filter applies. With an action
filter, the token's page hints a token/time/kind index instead, which filters
the action on index entries. Without a wallet filter, the collection page is
then read once per kind of the action through a token/kind/time index, so each
read stops at the page limit; with one, MySQL chooses. MySQL also chooses while
a migration-managed index is missing.
Collection-level cancellations for a single
collection and wallet select bounded maker and taker pages with wallet/time
indexes and deduplicate the IDs before fetching the final page. Other
single-collection requests without a wallet read a contract/time/kind index in
order and filter the action on its entries. Order-book
snapshots, critical partition discovery and order-status validation continue to
use the writer.
See the [market depth runbook](../ops/runbooks/market-depth.md) for interpretation,
provider limitations, deployment order and verification.

### Alchemy NFT metadata proxy

`GET /alchemy-proxy/contract` retains its existing address lookup: `address`
must be `0x` followed by 40 hexadecimal characters; missing or malformed input
returns HTTP 400. It uses V3 `getContractMetadata` on mainnet and returns the
provider metadata with `_checksum` (the canonical checksum of the address, in
any input casing), or JSON `null` when the provider returns 404. The route
retains its five-minute request-cache middleware, keyed only by network and
checksum address. FE uses this endpoint as fallback for its address-only
picker.

`GET /alchemy-proxy/owner-nfts` serves chain IDs 1 (mainnet) and 11155111
(Sepolia), the chains the web and desktop apps use; other chain IDs return
HTTP 400 before any provider call. Its one-minute request cache is keyed only
by the validated network, lowercase contract and owner, and page key, so
unrelated query parameters share an entry. `POST /alchemy-proxy/token-metadata`
keys its cache by the resolved network and checksummed addresses rather than
the chain name or address casing. Each provider call on these three routes is
cancelled after 15 seconds, retries and Retry-After waits included. Provider
failures on these three routes return HTTP 502 with a fixed message; a
sanitized summary of the provider error is logged, not returned.

`POST /alchemy-proxy/contracts` accepts up to 50 Ethereum contract addresses
and deduplicates case variants before lookup. It returns `{ contracts: [...] }`
with checksummed addresses, chain, and provider metadata including `_checksum`.
Provider 404 produces null metadata; other failures remain per-contract errors
so successful entries are preserved. Lookups run at most ten at a time with
five-second timeouts and no retries. A 20-second lookup scheduling budget
reserves time for initialization and response handling within the API Lambda's
30-second timeout. Once another full lookup cannot fit, remaining entries
receive per-contract 504 errors while completed results are preserved.
Responses use `Cache-Control: no-store`.
The bounded lookup client reuses centralized Alchemy configuration and is
cached per shared client. Provider initialization failures are logged and
return HTTP 500 before individual lookups. Invalid provider payloads are
reported as per-contract lookup failures.
This completes the fallback used by the desktop xTDH Granted list without
requiring a desktop update. Its OpenAPI path overrides the `/api` server base
because the existing proxy router is mounted at the root.

Collection-name search is retired: `GET /alchemy-proxy/collections` returns
HTTP 410 with `Cache-Control: no-store` and the error message
`Collection name search is no longer available. Use a contract address.`
It makes no upstream or cache request, including for missing or empty queries.
The removed search wrapper has no remaining callers; ingestion, ownership
queries, and token metadata continue using their existing supported endpoints.

### Content moderation

See [Content moderation](./content-moderation.md) for the complete feature
policy, publication decision flow, API surface, posting-suspension lifecycle,
data ownership, retention, and rollout contract.

Drop text passes a permissive pre-publication gate for new posts and edits. It
checks profile suspension and narrow deterministic signals first; only
signaled, ambiguous text is sent to a dedicated Bedrock evaluator. Known
malicious destinations may be rejected directly, while evaluator errors and
uncertain classifications fail open. Drop attachment contents remain in the
existing asynchronous attachment safety pipeline rather than this text gate.

Authenticated non-proxy viewers can report drops, hide individual drops, and
block profiles through `/content-moderation`. Reports, private evidence
snapshots, and requested personal hide/block actions commit atomically before
the reported-content Bedrock assessment runs. Only a high-confidence urgent
recommendation can temporarily quarantine a drop; ordinary results remain in
the developer review queue. Authorized developers can restore,
quarantine, or remove drops and suspend or reinstate posting profiles.
Privileged access requires a directly authenticated, non-proxy 6529 identity
eligible for the saved 6529 Dev Team group
(`6529-dev-team-xuahLBqRGQr6yX9R5yna4V`). All moderation access and action paths
use the existing targeted eligibility rules without cross-request membership
or group-definition caches. The actor must match the authenticated identity.
Mention recipients and broader roles do not grant access. A missing group
denies access; failed lookups return HTTP 503 and a bounded operational diagnostic.
The prioritized queue uses opaque
stable cursors. There is no continuous review queue or hold-before-publish
state.

The developer [moderation review API](../ops/docs/developer/moderation-review.md)
captures REP, About, signaled pre-publication and reported-content
evaluations in `content_moderation_items` and `content_moderation_evaluations`.
It replaces moderation's Discord notifications with database evidence and
versioned, idempotent human actions. Existing stricter public-field prompts
remain separate from permissive wave-content prompts. Exact rejected content
can receive a seven-day single-use resubmission permit; approval never publishes
an archived draft. About suppression uses an exact-revision presentation
overlay while preserving the source value. Routine successes expire
after 30 days, resolved evidence after 90 days, and compact history after one
year; unresolved evidence and active rules retain their required provenance.

Group visibility changes and replacements commit their idempotency receipts in
`community_group_visibility_requests` alongside the group write. Historical
group-name reviews remain stored for legacy save replays and exact-revision
suppression. WatchTower excludes these reviews. Synchronize the additive table
with `dbMigrationsLoop` before deploying the API.

Standalone moderation capture uses bounded five-second SQL units with at most
three total attempts; it retries only after acknowledged deadlock rollback.
Finalization and retention
lock the moderation item before evaluation/audit rows; retention discovers
candidates without locks and rechecks them under the item lock. Caller-owned
transactions retain their own retry/lifecycle authority. Private moderation SQL
callbacks bind the issuing invocation's logging and operational contexts so a
reused socket cannot attribute an error to an earlier request. See
[Moderation capture recovery](./moderation-capture-recovery.md) for the limits,
privacy contract, and rollout scope.

MySQL stores viewer blocks and hides, reports, global drop and profile states,
moderator roles, pre-publication decisions, and an append-only audit history.
Pre-publication decision records are retained for 30 days and pruned daily by
`dbMigrationsLoop` in bounded batches of 1,000 rows, capped at ten batches per
invocation; this exceeds the ten-minute duplicate-detection window.
Drop API mappers retain structural graph metadata but redact globally
unavailable content across V1, V2, light-drop, reply, quote, and WebSocket
surfaces. Notification writes, reads, badge counts, and push delivery suppress
blocked authors and globally unavailable drops. Global state takes precedence
over viewer block and hide state; authors retain access to their own globally
moderated content, while other clients may locally reveal personal tombstones
but never globally quarantined or moderator-removed content.

CI deploy and WEB E2E signals enter the API through the signed pipeline-alert
route. The API renders and posts the deploy drop, then retains successful WEB
deploy reply targets in Redis by deploy run ID. Terminal E2E signals carry those durable identities back to the API; only
an unambiguous match becomes a drop reply, while missing or inconsistent state
falls back to a standalone result. Workflows never own Seize drop IDs. See
[CI Pipeline Alerts](./ci-pipeline-alerts.md) for the request, formatting,
retention, rerun, and rollout contract.

Clients mark all notifications as read with `POST /api/notifications/read`.
`POST /api/notifications/{id}/read` marks an individual notification as read.

Individual, bulk and wave notification reads enqueue a `badge_refresh` job with the affected profile ID on the existing `firebase-push-notifications` queue. `pushNotificationsHandler` combines shared-device refreshes within each batch, discovers current iOS registrations, and computes aggregate unread counts from the primary database using the existing push settings, visibility and moderation filters. The API performs only the queue handoff, not device lookup, counting or Firebase delivery. Normal iOS alerts and badge-only refreshes share a per-device Redis lock covering count calculation and submission. Android delivery and installation logout use the same lock to fence removed recipients. Failed or invalid profile contributions never become partial badge totals. See [Mobile badge synchronization](./mobile-badge-sync.md) for the payload, failure handling and rollout boundaries.

The push worker's SQS event source is capped at 18 concurrent batches, below the Lambda's reserved concurrency of 20. This leaves two slots of headroom and keeps excess burst traffic queued instead of allowing the poller to exceed the function limit. The same cap applies in staging and production. Batch size remains 10; partial-batch retries, visibility timeout, dead-letter routing, and monitoring thresholds/frequency are unchanged. Queueing can increase during bursts, so queue-age and dead-letter alarms remain important. Deploy only `pushNotificationsHandler` to apply this event-source configuration.

Artist artwork alerts use an independent `artist_artwork_alerts` preference keyed by recipient and artist, with the opt-in timestamp as the no-backfill boundary. The identity preference API permits direct profile sessions only, resolves only the target profile ID, and never changes feed subscriptions. Confirmed non-anonymous Main Stage entry creation freezes eligibility in the existing competition outbox.

`waveDecisionExecutionLoop` reads pending recipients in batches of at most 100 and continues through additional batches within a 20-second artwork budget. It checks the deadline before each batch and between recipients, within the dispatcher's overall budget. These are cooperative bounds, not cancellation of an in-flight database or group lookup. Completed effect receipts identify progress; partial delivery releases the existing outbox lease for another pass. Notification rows, effect receipts and push-outbox handoffs commit together. The existing push worker publishes the saved IDs, so resuming delivery does not repeat completed recipient work or lose a push after committing its notification. Terminal content decisions use the primary database. Public waves with public parents skip group eligibility work; private access resolves only the relevant groups before taking receipt/preference locks and rechecks visibility and global preferences in the effect transaction.

Each `waveDecisionExecutionLoop` invocation delivers the competition outbox first (up to 60 seconds), then runs the decision pass, then delivers again with what is left (at most four minutes). Each delivery claims decision results (`COMPETITION_DECISION_COMPLETED`, `COMPETITION_OUTCOME_CREATED`, `COMPETITION_ENTRY_STATUS_CHANGED`) first, then alternates batches with the other events, oldest first; while other events are waiting, decision results get at most every other batch and half of the delivery's time, so both make progress every invocation. The decision pass starts after the competition the previous pass last started, kept in the `competition_worker_cursors` table (`CompetitionWorkerCursorEntity`, created by `dbMigrationsLoop`; an in-memory cursor is used while it is missing), and wraps around. It starts no competition after 5 minutes or with less than 5 minutes of the invocation left, and moves on from a competition still running after 2 minutes; that run is never cut short and the pass waits for it before returning, with at most two such runs at once (`WAVE_DECISION_LOOP_DISPATCH_FIRST_MS`, `WAVE_DECISION_LOOP_DECISIONS_BUDGET_MS`, `WAVE_DECISION_LOOP_COMPETITION_DEADLINE_MS`). A bounded pass logs `native_competition_decision_pass_bounded` and reports the native execution health as pending. Scoring and decisions are unchanged; each competition still replays its full vote history, and incremental scoring is future work.

Profile consolidation remaps both preference IDs, preserves the earliest opt-in when pairs collide, removes self-pairs, and transfers completed recipient receipts for unfinished events. Current wave/parent access, mutes, blocks, moderation and profile preferences apply, and both reads and push delivery suppress hidden attribution or withdrawn entries. The existing push queue, device settings and registration capability gates are reused. Deploy the preference schema, compatible push/competition consumers and profile-consolidation consumer before the API producer, then the frontend contract.

Notification invalidation is emitted only after the push worker loads durable notification rows. It intentionally remains independent from mobile push registration, mute settings, and delivery success because those controls affect Firebase delivery only; the durable row remains visible through the authenticated REST feed. Duplicate SQS deliveries may repeat this idempotent invalidation without duplicating notification data.

WebSocket registration and re-authentication persist the identity, JWT expiry and notification grants atomically. Existing connection mutations lock the connection row before subscription rows; identity resync and deletion use the same order, and missing connections cannot gain grants. Repository-owned mutations use transaction-scoped `READ COMMITTED` to avoid shared subscription-gap locks when different sockets replace empty grants. Pooled session defaults, caller-owned isolation and sampled cleanup keep their existing policies. Only a transaction's owner retries confirmed deadlocks, with at most three whole attempts and bounded jitter; caller-owned transactions and ambiguous failures propagate. Socket acknowledgements follow persistence, and socket/provider operations remain outside the retried transaction. New connections, re-authentication, and identity resyncs each retain a one-percent chance of running bounded cleanup of expired and orphaned subscriptions after persistence. The repository identity update method remains the sole write path for `ws_connections.identity_id`.

If authentication or notification identity sync finds that the stored connection has disappeared, the API requests transport closure and then removes orphan subscription state before returning 410. This condition does not reject the credential and sends no authentication or subscription acknowledgement. Unexpected operation, close or cleanup failures remain 5xx, with fixed action/stage warning labels alongside the existing response error envelope. The mounted web application's health check can reconnect a disconnected socket using its current token; reconnect timing depends on client lifecycle and browser scheduling. The local WebSocket adapter follows the same closure path. This defensive recovery does not establish the cause of any historical connection loss.

A socket may declare its purpose once on `$connect` with `purpose=typing`, stored in nullable `ws_connections.purpose`. `WSConnectionEntity` is registered in `src/entities/entities.ts`, so the full `dbMigrationsLoop` schema sync adds the column; every connection query reads it, so `dbMigrationsLoop` must deploy before `api`. Typing-purpose sockets receive only `USER_IS_TYPING` for their subscribed wave; drop, deletion, rating, reaction, competition, attachment, notification and NFT-link broadcasts from the API leave them out, so each tab gets each of those frames once through its app socket. Sockets without a purpose keep the legacy audience rules.

Typing updates use the server-authenticated connection profile when resolving private visibility groups. The sender must appear in the current child/parent membership intersection for the active wave before a typing message is sent; recipients retain the same intersection. Successful typing is acknowledged with 200, expected access failures keep client-error status, and unexpected failures emit only bounded operation-stage and error labels.

Inbound `$default` frames other than PING spend a per-connection token bucket before any database read: 30 frames burst refilled at 5 per second (`WS_FRAME_BUDGET_BURST`, `WS_FRAME_BUDGET_PER_SECOND`), and USER_IS_TYPING also spends a typing bucket of 5 refilled at 0.5 per second (`WS_TYPING_FRAME_BUDGET_BURST`, `WS_TYPING_FRAME_BUDGET_PER_SECOND`). Both buckets live in Redis under one hash tag per connection; while Redis is unavailable each container keeps a bounded in-memory copy. An over-budget frame gets a 429 route response and no further work. A typing notification for an identity and wave covers further typing frames from that identity on that wave for `WS_TYPING_COALESCE_MS` (default 3000, below the web client's four second send interval and five second display window); covered frames are acknowledged with 200 without a fan-out. Typing fan-out serializes the frame once and sends it through the same bounded recipient pool as other wave fan-outs; a frame accepted by a socket or by a durable-capable recipient's queue keeps the window, and the window is released when no recipient accepted it. Frame logs carry the frame type and byte size, never the body.

Public-wave frames reach an anonymous socket only for the wave it subscribed to (`SUBSCRIBE_TO_WAVE`) or declared open (`SET_OPEN_WAVE`), with or without `WS_AUDIENCE_FOLLOWERS`. The web client disconnects its app socket without a token, and its signed-out wave view uses a socket subscribed to that wave, so signed-out live viewing is unchanged. Signed-in audiences are unchanged.

Non-429 WebSocket send failures retain the existing operational error event with an allowlisted frame type, error category, final HTTP status and SDK attempt/retry-delay metadata. Diagnostics also include frame byte count, a SHA-256 hash of the random connection ID, and a fixed SDK/queue-full/deadline failure label; they never include raw connection IDs, payloads or exception text. These describe failed sends, not confirmed client delivery.

Persistent WebSocket-producing mutations write `websocket_outbox` in their business
transaction. Post-commit SQS wakeups and a one-minute EventBridge schedule drive
the existing `websocketOutboundHandler`. Resource events resolve current state
and audience on the writer and atomically materialize recipient jobs; only SQS
acceptance deletes a recipient job. Hashed per-resource/per-connection partitions
prevent later jobs from overtaking a deferred head. Stable envelope IDs aid FIFO
deduplication, while client-side canonical reconciliation and stale/deletion
guards handle at-least-once delivery. Drop events carry compact canonical-fetch
references. The encrypted FIFO consumer retains failed Gateway sends with
randomized backoff and a monitored DLQ. Throttling never deletes a live connection.
Outbox-age/missing-health alarms cover the database-to-queue boundary. Deploy
`dbMigrationsLoop` before the worker and capability-aware API/producers. The
frontend opts into durable delivery with `delivery_capability=durable_updates_v1`
on every connection, including anonymous sessions. `ws_connections.durable_updates`
defaults to false and remains fixed across reauthentication. Updated producers
split legacy immediate Gateway delivery from capable-client outbox delivery;
older clients and Core builds retain their legacy path until their frontend
updates. Backend and frontend can therefore roll out independently. Previously
accepted unmarked work retains its original delivery contract until drained. See
[WebSocket outbound delivery](./websocket-outbound-delivery.md) for capture
coverage, mixed-version rollout, limits and rollback.

Outbound WebSocket delivery uses one policy in `src/ws-delivery/`, shared by the API, background senders and the worker-specific NFT-link notifier. Final 429s retain a hashed connection identifier and bounded SDK metadata in warnings and low-cardinality EMF metrics; they do not emit per-send operational errors. Shared Redis cooldowns use exponential backoff with jitter and a short endpoint pause for broad throttling. Normal healthy sends remain concurrent. Atomic leases apply only to recovery probes. Each connection has one content-free pending refresh marker; user content and credentials are never queued. A revision prevents an in-flight recovery from acknowledging newer missed updates.

Reply after commit (waves 1.1) is behind `WS_ASYNC_FANOUT=true` on `seizeAPI`. When a drop, rating or reaction fan-out has more than `WS_INLINE_WHOLE_AUDIENCE_MAX` (default 16) recipients, the request sends only to open-wave viewers (sockets subscribed to the wave, and the other sockets of profiles that have it open), up to `WS_INLINE_FANOUT_MAX` (default 64), and puts everyone else into `wave-fanout` jobs of `WS_FANOUT_CHUNK_SIZE` (default 150, at most 500) recipients. If the viewers cannot be read, the request sends to everyone. Jobs carry the audience-neutral drop, the anonymity inputs and each recipient's connection, profile and stored JWT expiry; `waveFanoutWorker` reads viewer contexts and credits once per chunk and sends with the same payload classes, JWT fence and delivery policy as the API. A new drop also hands its push, DM-unread, collaborator and wave-score work to the worker. Every hand-off is awaited: work the queue does not accept runs in the request instead. A caller that is still inside a database transaction never splits: its frames are sent whole by the request, as with the flag off, so the worker never reads uncommitted state. A short Redis record (`wave_fanout:*` keys, 65 minutes) keeps queued delivery in step with the request. Each fan-out has an id. With the flag on, the request records every frame as the newest of its kind (drop, frame type and update reason) before it sends or hands off, also a frame it sends whole. The worker checks the record when a chunk arrives, again after it has read the payload inputs, and between batches of 50 sends. It stops once a newer frame of that kind was recorded, so an older queued frame can follow a newer one only within a batch that was already being sent. A new drop's own frame is never replaced. A delete is recorded too, and the same checks stop the deleted drop's queued frames. A chunk is claimed just before its first send. A redelivery of a claimed chunk is skipped, and when a hand-off times out the request and the worker both claim the chunk, so only one of them sends it. A chunk is retried only when it fails before the claim. If a worker dies after the claim, the recipients it had not reached miss that frame; clients repair missed frames from REST. The record fails open: while Redis is unavailable, chunks are sent as if it did not exist, so a frame can then repeat or arrive late. The worker does not send a job older than an hour (`skipped: expired`): only a dead-letter redrive delivers one, and the record has forgotten it by then, so dead-lettered jobs are not redriven. Each hand-off makes one attempt per message. After three failed hand-offs in a row a container stops splitting for 30 seconds and sends to everyone itself, so a failing queue does not hold requests; the first hand-off after that is a probe. Skipped chunks carry `skipped` (`superseded`, `deleted`, `duplicate` or `expired`) in their record.

Post outbox (waves 1.8) is behind `WS_POST_OUTBOX=true` on `seizeAPI`. A drop create or edit from the API writes one `drop_write_outbox` row in its own transaction instead of inserting notification rows and updating the shared hourly DROP rollup, `wave_metrics`, `wave_dropper_metrics` and score-dirty rows, and reads the API drop after commit on the writer. After commit the request only hands the row id to `wave-fanout` as a `drop_write_outbox` job. The processor claims the row (a 60 s lease with a fencing token), then in one transaction inserts the notifications and push-outbox rows, applies the rollups, wave metrics delta and score mark, and deletes the row with its token; a lost lease rolls the work back, so each row's effects apply exactly once. Pushes are published right after commit, and the per-minute push publisher sends any it could not. `dropWriteOutboxLoop` is the backstop for rows the worker never finished. A row that is claimed 10 times without finishing is quarantined (`quarantined_at`) and reported once as `DropWriteOutbox.QUARANTINED`; to retry it, reset `attempts` to 0 and `quarantined_at` to null. The `DropWriteOutbox.BACKLOG` error counts only rows that are waiting: not leased by a live processor and not quarantined. A drop deleted before its row runs gets no notifications; its rollups apply, and its wave metrics are re-counted by the wave drop metrics refresh instead of getting the delta. Other drop writers (bots, competitions, wave descriptions) keep the in-transaction path.

Gap markers (waves 1.5): a new drop's `DROP_UPDATE` frame carries a top-level `prev_serial_no`, the serial of the previous surviving drop in the same wave, read from the primary after commit (`idx_drop_wave_serial_no`), or null for the wave's first drop. Queued chunks carry it to the worker. A client that holds a lower highest serial for the wave fetches the gap; edits, ratings and reactions carry no marker. If the read fails, the frame goes out without one rather than failing the POST.

Senders call the API Gateway `@connections` management API at `API_GATEWAY_WS_ENDPOINT`, the WebSocket stage's execute-api URL (`https://<api-id>.execute-api.<region>.amazonaws.com/<stage>`). Clients connect to the public `ws.` hostname, which CloudFront fronts for hybrid post-quantum TLS. CloudFront forwards the origin's Host header, so a SigV4 request signed for the public hostname would fail. The `execute-api:ManageConnections` grants name the API ID and stage, not a hostname. `deploy.yml` sets the variable per environment, but Lambdas that load the regional `prod/lambdas` secret (the API with `API_LOAD_SECRETS=true`, and loops through `doInDbContext`) use the secret's `API_GATEWAY_WS_ENDPOINT` instead, so change both together. Retry state is keyed by this value, so changing it starts a new retry scope; the old one expires on its normal TTL.

Because the execute-api endpoint stays enabled, a client could open a socket there and skip the distribution's web ACL (sanctions blocks) and its post-quantum TLS. The distribution adds `X-6529-Origin-Verify` to its origin requests, from one version of the Secrets Manager secret `ws-origin-verify` in the API's region. Before authentication, `$connect` compares SHA-256 digests of that header with the `header` and `also_accept` values of the secret's current version (`src/api-serverless/src/ws/ws-origin-verification.ts`). The secret's `mode` is `off`, `report` (count and log, allow) or `enforce` (answer 403 with no database read, so no connection row and no `$disconnect`). No secret means off. Each container caches the policy for five minutes and rereads it in the background once it holds one; a failed read keeps the last policy, and a container that never read one allows handshakes and logs an error. A deleted secret is unreadable through its recovery window, so rollback is a `mode` change, not a deletion. `seizeAPI` reads the secret with its existing Secrets Manager grant. Each checked handshake adds one `OriginChecks` count to `6529/WebSocketConnections` by `Environment`, `Mode`, `Outcome` and `Path`; no header value is logged. The `@connections` calls never reach `$connect`.

The scheduled `webSocketDeliveryLoop` drains due markers every minute, rechecks stored JWT expiry, and sends `RESYNC_REQUIRED`. It never replays competition outbox events, notifications or winner effects. Updated clients invalidate active HTTP queries after a staggered delay, including after reconnect and app/tab resume. Only an isolated persistently blocked listener that advertised `recovery_capability=resync_v1` may be closed, after observing healthy peers; confirmed transport closure precedes subscription deletion. Widespread failures inhibit that close policy. Existing 410 cleanup and error reporting for non-429 provider failures remain intact. Authentication and notification-identity acknowledgements have priority; legacy failures return an explicit failed outcome and never enqueue a substitute refresh marker.

The scheduled worker uses a dedicated Redis Cluster client against the existing ElastiCache Serverless primary. The client follows slot redirects for recovery queue reads, health snapshots, and send bookkeeping. The worker and the API use the same Redis keys and Lua scripts, so deploy or roll back `webSocketDeliveryLoop` independently while the API continues writing recovery state. Local runs use the shared standalone client unless `WS_DELIVERY_REDIS_CLUSTER=true` is configured.

Build adoption: a client may declare its frontend build on `$connect` as `client_version=<git sha>` (7–40 hex characters; anything else is ignored). It is stored on `ws_connections.client_version`. Each `webSocketDeliveryLoop` run then emits the EMF gauge `6529/WebSocket ConnectedSockets`: the primary (non-typing) sockets per `ClientVersion`, with the top 20 builds by name, `other` for the rest and `none` for undeclared sockets, plus an undimensioned total. The gauge records only builds and counts, never who is connected. It is best effort and never fails the recovery run. Deploy `dbMigrationsLoop` (adds the column) before `api`; if the column is missing, `$connect` still registers the socket without its build and logs once, so a deploy-order slip or a rollback never fails a connect.

Rolling fleet counters distinguish widespread throttling, a persistent outage even with a single listener, and an old retry backlog. The recovery worker emits the `6529/WebSocketDelivery` Degraded, WorkerHealthy and Pending metrics. CloudWatch alarms report sustained degradation, worker failure/missing heartbeat and repeated recovery-store failures, with explicit operational guidance in the isolated monitor. Application metrics retain SDK retries, 429s and cooldown suppressions because API Gateway metrics may omit 429s. Redis operations are bounded; unavailable recovery state fails open for direct sends, returns an explicit failed result when retry persistence is unknown, and retains independent monitoring. Retry state is versioned, endpoint-scoped and expires after two hours and five minutes without activity; deploying the worker before producers and the additive frontend consumer preserves a compatible rollout.

Durable SQS frames retain their existing retry contract. Cooldown deferrals retain the FIFO record without per-attempt error alerts; the generic repair marker bypasses the durable payload queue.

## API Boundary

The API is organized by domain routers under `src/api-serverless/src`. The OpenAPI file defines the public contract and generated models. Legacy routes are wired manually, while newer OpenAPI operations can opt into generated route wiring through `x-6529-router` and thin domain handlers. Generated routes carry log-only contract validation (Ajv standalone validators generated from the spec, off by default) that reports request and response drift to CloudWatch EMF, logs and Sentry without changing responses; see `docs/openapi-contract-validation.md`.

The profile Brain tab uses `GET /api/drops` to page through an author's public
drops and replies. Drop details, boosters, boosted drops and curated profile
wave drops are read through `GET /api/v2/drops/{id}`,
`GET /api/v2/drops/{id}/boosts`, `GET /api/v2/boosted-drops` and
`GET /api/v2/curated-profile-wave-drops`. Drop edits and boost actions continue
to use the unversioned write operations.

`GET /api/drops/{dropId}` (`getDropById`) is deprecated but served again
for outside clients that still call it. It was retired on 4 December 2026 and
restored on 17 December 2026. It answers the full `ApiDrop`, as before, with
optional auth and no response cache. Its replacement is
`GET /api/v2/drops/{id}`, which answers a different shape. The other three
reads retired at the same time stay retired.

`GET /api/public/waves` and `GET /api/public/waves/{id}` are retired. Anonymous
callers can list waves with `GET /api/waves` and read wave details with
`GET /api/waves/{id}`. Roll out the route removal by deploying `api`.

The approved Phase 0 compatibility exception retires
`GET /api/groups_im_eligible_for`. Wave and competition access evaluates group
eligibility internally. Roll out this route removal by deploying `api`.

`GET /api/delegations/minting/{wallet}` is retired. It served the former NextGen
Pebbles profile Mints tab. Wallet Checker reads `GET /api/delegations/{wallet}`.

`GET /api/profile-subclassifications` is retired. Profile saves validate the
optional `sub_classification` against the backend catalog. Deploy `api` to roll
out the route removal.

`GET /api/profiles/{identity}/rep/ratings/received/category-raters` is retired.
Profile REP category details use the paginated
`GET /api/profiles/{identity}/rep/categories/{category}/contributors`.
The existing profile NIC-by-rater, Collected, and received REP routes keep
their manual wiring and are documented in OpenAPI.

`GET /api/ratings/snapshots` is retired. The `overRatesRevocationLoop` publishes
ratings snapshots to Arweave when enabled. Deploy `api` to roll out the route
removal.

NextGen minting uses `GET /api/nextgen/allowlist_phases/:collection_id` for
collection phases and `GET /api/nextgen/proofs/:merkle_root/:address` for
wallet proofs. NextGen token pages use `GET /api/nextgen/tokens/:id` for
token details and `GET /api/nft-activity` for activity. The
[route census](../src/competitions/contract-fixtures/phase-0/README.md) lists
the four retired NextGen GET routes. Roll out their removal by deploying `api`.

`/e2ee/...` is the end-to-end encrypted messaging delivery service (D109),
behind `E2EE_DMS_ENABLED` (off in production). It is a ciphertext-only
orderer for MLS groups; see [End-to-end encrypted messaging](#end-to-end-encrypted-messaging-d109)
below and [e2ee-messaging.md](./e2ee-messaging.md).

`POST /api/e` is the first-party telemetry collector (C52), reached by
browsers as same-origin `6529.io/e` through a CloudFront behavior that adds
`CloudFront-Viewer-Address`/`-Country` and a secret origin header
(`TELEMETRY_EDGE_SECRET`); edge headers are ignored without that secret. It is
mounted ahead of the shared JSON parser and rate limiter, reads at most 8 KB of
text, keeps only schema v1 (`telemetry.schema.ts`, published as
`telemetry-collector.v1.schema.json`) and increments daily counter tables
`analytics_daily`, `vitals_daily` (log-scale histogram buckets) and
`health_daily`. No raw events, IPs, user agents or request bodies are stored or
logged. Its rate limit is keyed on an HMAC of the viewer IP under a daily salt
that lives only in Redis memory and expires at UTC midnight. The first request
of each UTC day sweeps rows older than 25 months.

Daily counts of people (C52 D2/C52a) are stored only as numbers in
`uniques_daily`. Anonymous visitors: each page view's HMAC of (daily salt, IP,
browser family, optional coarse client `fp`) goes into a per-day Redis
HyperLogLog and is discarded; a Redis-locked flush persists the count at most
every five minutes. Signed-in DAU/WAU/MAU are snapshotted by the same daily job
from `wallet_auth_sessions.last_used_at` (distinct consolidated identities) and
from the existing `ACTIVE_IDENTITY` hourly rollup (authenticated write
activity).

`POST /api/e/diag` (`6529.io/e/diag`) stores a user-sent diagnostics bundle in
`telemetry_diagnostics`: gzip, AES-256-GCM under `TELEMETRY_DIAG_KEY` with the
short code as associated data, no sender data, hard-deleted 14 days after upload
(by uploads and the daily job). Bundles are read through
`GET /api/telemetry/diagnostics[/{code}]` by profiles that can currently write
in the wave set as `TELEMETRY_DIAG_READER_WAVE_ID` (the dev-team chat), checked
live against that wave's chat group on every request; unset means nobody.

`GET /tdh/rules` publishes current TDH boost definitions evaluated against the
latest completed snapshot's eligible Meme card range. The latest row in
`tdh_blocks` is the completion marker because consolidation persists its TDH
rows before publishing that block. The API combines the block timestamp with
Meme mint dates and current season definitions, then applies the calculator's
shared eligibility and boost helpers. Rule definitions are current server
configuration, not historical or versioned inputs persisted with the snapshot.
The public current-season rules and configured future schedule remain
independent of any collector identity.

Authenticated profiles prepare a chat-history purge through
`POST /waves/{id}/my-chat-history`, which freezes the author's latest CHAT serial number
in a signed token bound to the author and wave without deleting anything. Clients
retain the token before `DELETE /waves/{id}/my-chat-history?purge_token=...`, reuse
it across retries, and continue until `has_more` is false. Each transaction locks
the wave and at most 101 eligible CHAT rows, deletes at most 100 through set-based
SQL, and preserves the current pinned drop. An indexed serial range avoids
locking the complete history. Newly sent messages remain outside the cutoff.
Legacy DELETE without a token completes histories of at most 100 eligible drops
and rejects larger histories before mutation, preventing false partial success.
Proxies remain forbidden; former wave members can still remove their own chats.
The batch repository mirrors single-drop dependent-data cleanup, including poll
and voting children, tombstones, curation order compaction and empty token-watch
cancellation, and additionally removes boost/NFT-link associations. Metrics deltas,
latest timestamps, DM unread versions and dirty repair markers run once per batch;
post-commit refresh requests, unread-cache invalidation, and bounded batches of
existing DROP_DELETE notifications preserve current client behavior. No schema,
queue, worker or deployment-unit changes are required; deploy `api` before the
frontend continuation UI.
The range queries use the existing `idx_drop_wave_type_author` index declared
on `DropEntity` in `src/entities/IDrop.ts`; TypeORM schema synchronization already
owns this index. Wave and dropper metrics rows are initialized by
`applyInsertedDropMetricsDelta` in the drop-creation transaction, and this path
preserves the existing deletion-delta/full-resync invariant. Tokens are signed
but readable and contain only the caller's own scope. Clients treat them as
opaque handles. They deliberately have no expiry so a delayed retry retains its
original cutoff; authentication and author/wave binding remain required on every
request.

Waves are chat, visibility and administration hubs containing zero or more native
competitions under `/v3/waves`. Competition configuration and entry state own
submissions, eligibility, voting, weighted scores, decisions and winners.
Competition detail and list responses include `your_active_entries_count` for the
acting read profile (null for anonymous readers). Counts include only ACTIVE
entries in that competition, match the entry-creation limit, and are batched for
each list page. The frontend uses them for submission capacity in headers and
forms. This additive response needs only `api` deployed before the frontend;
there is no entity or migration change.
Current navigation/settings/entries/voting/My Votes/leaderboards/winners/admin use the
competition resources for every competition. The scoped `entry-contexts` GET
batches up to 50 visible entries, current/at-decision vote summaries and their
awards; it resolves competition access once and applies content visibility to the
batch. Leaderboard, winners and entry-context responses accept `include=cards`
to return visible first-part content, complete metadata and native voting state
in the same response. This projection bypasses legacy full-wave voting reads;
summary refreshes reuse cached content, while opening a drop retains the full
drop reader. The option is additive, with no schema changes; deploy `api` before
the frontend that requests it.
TDH publication discovers native overvotes in one set-based query per locked
competition, using absolute active-entry spending and current TDH (TDH alone
for XTDH and TDH_PLUS_XTDH waves too, since xTDH's retirement) or the
configured NFT set. WAVE credit compares the shared total; DROP credit compares
the largest individual allocation. Only over-limit voters enter the existing
credit-reduction/history/notification path, and the leaderboard is rebuilt once
after all reductions. Fully funded competitions do not reload vote history or
rewrite leaderboards. Revocation finds candidate competitions first, without
locking: active and published ones holding votes it could reduce (any non-zero
active vote for TDH; the rating recipient's active votes for REP), whose stored
configuration it applies to. It locks only those, re-checking each under its
lock, so other competitions' snapshot and decision runs are never blocked by it.

A consolidated-TDH run (`persistConsolidatedTDH`, from `delegationsLoop` and
`tdhLoop`) is a sequence of short transactions rather than one:

- A: the TDH tables, their `tdh_blocks` row (so the block record always
  matches the TDH rows, even if the Lambda is killed later) and a pending
  generation in `identity_tdh_sync_state`. A full rewrite (`tdhLoop`) also
  arms its "TDH calculations done" announcement. A partial write
  (`delegationsLoop`) also records, in `identity_tdh_sync_scope`, the
  consolidation keys it replaced and those whose boosted TDH or rate it
  changed (unchanged values are not recorded). A partial write computes every
  group's row again (other groups are re-ranked) but sends only the rows that
  change: computed rows are compared, column by column as MySQL stores them,
  with the stored ones (read `for share`, so a concurrent writer waits for it
  to commit, and kept only as SHA-256 digests); new and changed rows are
  written, and the affected groups' stored rows that changed or are gone are
  deleted first, so the tables end as deleting the affected groups and
  writing every row did. A recomputed group's row carries its computation
  time (`date`), so one that is otherwise unchanged gets only that column;
  `boosted_tdh_rate` is not compared, since the same transaction sets it
  again for every row. The same applies to the wallet-level TDH tables it
  writes first (`updateTDH`).
- B: identities for new consolidations and profile merges, with the merged
  profiles' wave subscriber counts recounted (not every wave's), and the
  primary wallets of only the profiles it touched (the identities it wrote and
  the merged profiles), which it also records in `identity_tdh_sync_scope`.
  Its unread-cache and wave-score effects run as soon as it commits.
- C: identity metrics (`rep`, `cic`, `tdh`, `basetdh_rate`, `level_raw`),
  recomputed from ratings and consolidated TDH in chunks, each one short
  transaction writing final values, so no reset value is ever visible. After
  partial writes C covers only the recorded keys and profiles plus the targets
  of ratings modified since the previous walk started, less 20 minutes (every
  ratings writer stamps `last_modified` with the database clock and commits
  within the Lambda limit, so no rating is missed). It walks every identity
  in primary-key order after a full rewrite (or any write that recorded no
  scope), after a scoped walk that did not finish within one budget, before
  the first ratings watermark, and at least every 25 hours; each walk chunk
  records the walk's position in the same transaction. A walk in progress
  carries on from that position for a newer partial generation, and the
  recorded scope is rechecked after every full walk. Each full walk is
  followed by the all-profiles primary-wallet check, outside any
  transaction, as a backstop for writers other than B.
- D: TDH overvote revocation, against the synced identities, one transaction
  per candidate competition. A competition busy past the lock wait is skipped,
  logged and counted (`failed=n`), and picked up by the next revocation.
- E: TDH consumers are told: a full rewrite's "TDH calculations done" event
  (over-rate revocation, wave scores) is published exactly once; any other
  write announces nothing (xTDH is retired). Then the generation is marked
  synced with C's ratings watermark, and its scope rows are deleted.

`tdhLoop` runs only A and leaves B to E to `delegationsLoop`, which syncs
after its own partial writes (a scoped C; a full walk waits) and resumes
pending generations after its ENS discovery, also when that step fails. Each
`delegationsLoop` invocation spends at most five minutes on the sync, except
that the resume always gets at least 150 s (never past 12 minutes into the
invocation), so a long earlier step cannot starve a full walk: it stops
cleanly between chunks or steps and the next invocation resumes, skipping B
when it already committed for that generation and continuing after the last
committed chunk. B to E run under a renewed lease row, one run at a time; a
failure is logged and sent to Sentry, without stopping delegations, and stays
pending. A lease taken over by another invocation is logged as a warning only.
TDH consumers run after the identities are synced, as before. Nothing else
writes the TDH columns C reads since xTDH was retired (see `### xTDH
retirement`), so a pause between invocations stays consistent. Any
transaction writing both `ratings` and `identities` takes the `ratings` locks
first. A rating write that checks its rater's credit (single and bulk REP,
CIC and wave REP ratings) and the over-rate revocation first take that
rater's `rating_credit_locks` row for the matter, which nothing else locks:
one rater's credit checks run one at a time without changing that order.
Profile merges also move the ratings, xTDH grants and other profile-id-keyed
data of merged identities without a handle (a profiles row). The TDH tables
and identities are no longer updated atomically: until C
reaches a row, readers combining them see the previous run's identities, and
a vote is checked against the pre-run credit, as just before any run. Deploy
`dbMigrationsLoop` first (the marker, scope and rating credit lock tables),
then `api` (rating writers stamp `last_modified` with the database clock),
`delegationsLoop`, `tdhLoop` and `overRatesRevocationLoop`. Profiles are
created with their identity's primary address as `primary_wallet`.

Winners paginate by win time, newest first; My Votes excludes completed winners
without deleting historical allocations. Personal votes sort by signed vote value
descending, allocation update time ascending and drop ID ascending by default.
The optional `sort` parameter accepts `vote_amount`, `leaderboard` or
`last_voted`, applied before pagination. Leaderboard order uses the materialized
competition rank with null ranks last and the same identity tie-breaker as the
leaderboard (legacy drop ID, native entry ID). Last voted uses confirmed changed
values in competition vote history plus retained competition-scoped
`DROP_VOTE_EDIT` logs, excluding system reasons and unchanged saves. Missing
history sorts last; timestamp ties use drop ID. Retained logs have second precision;
exact linked native log projections are excluded so rounding cannot override native
millisecond history. Allocation `updated_at` is not
user recency because credit reconciliation and no-op commands also update it.
Cursors bind actor, competition and sort; omitted and explicit `vote_amount`
remain compatible with existing cursors. No schema migration is needed; deploy
`api` before the frontend sort selector. Its optional
`include=cards` response reuses the authorized lightweight competition card reader;
deploy `api` before the frontend that requests this additive projection.
Personal-vote cursors describe a live list, not a snapshot. After a vote edit,
clients must refresh loaded pages from the first cursor before loading more,
because changing a value can move an entry across page boundaries. The frontend
invalidates the scoped My Votes query after each confirmed vote. The existing
competition/voter index restricts reads to that actor's allocations; an additional
sort index is deferred until query-plan evidence justifies a schema rollout.
Wave metadata and Configuration edits use `PATCH /v3/waves/{wave_id}` with
partial wave-owned fields. Omitted fields are retained; nullable fields can be
cleared explicitly. The command locks the physical shared wave, archives its
revision and preserves both stored hub policies without changing any competition.
V3 wave reads expose the shared `configuration`, independent of the original
competition projection. Legacy wave creation and editing accept and discard
competition settings before validation; competition configuration mutations use
the competition commands exclusively. Legacy wave pause commands are accepted
without changing pauses. Compatibility wave names come from shared wave metadata;
competition titles remain separately owned. Refresh the compatibility views with
`dbMigrationsLoop` before deploying `api` and then the frontend.

Creating a hub always creates a
CHAT wave; competition creation is a separate native command. Historical RANK/APPROVE wire types are projected from native original-primary
configuration; shared wave storage no longer owns a competition type.

Shared CHAT participation and voting settings are live typed policies in
`waves.hub_participation_config` and `waves.hub_voting_config`. They preserve
independent nullable roles, credit settings, periods, signatures, required
content, terms, retained credit-NFT tuples and existing typed decision-strategy
metadata. Strategy metadata preserves current GETs and explicit clearing; it does
not enroll a competition or enable CHAT decision execution. Current hub creation,
editing and reading own these policies; `waves_archive` holds their snapshots.
Original competition configuration continues to own original competition GETs.
One-time policy preparation and all fourteen temporary capture triggers are
retired. Current nullable strategy members never reimport obsolete physical values.

Permanent unversioned/v2 wave/drop GETs use explicit native-backed compatibility
views. Their ownership is the immutable `legacy_wave_id=wave_id` original primary,
independent of default-competition selection. Sibling competitions do not appear
as old competitions; their shared content retains CHAT classifications in those
contracts. Views explicitly list public columns and never discover columns from
or union retired physical competition tables. Wave metadata remains shared:
primaries inherit it while `presentation_config` is null; native arrays override
it, including an explicit empty array. Weighted snapshot publication is distinct
from live standings and has its own native `published_at` marker.
Published historical snapshots without an entry remain in the existing native
leaderboard relation for permanent GET compatibility, including nullable hold
thresholds. They create no membership and cannot participate in native listings,
voting, ranking, decisions or claims.

Independent AGGREGATE and VOTER observations live in `competition_score_history`.
Retained source IDs/timestamps/values and inconsistent observations stay intact,
including observations without a current entry. A native mutation sequence orders
accepted votes across rolling versions without pairing streams by timestamp.
Weighted scoring consumes these native observations. Entry content revisions
retain complete score history and use existing native update events to delimit
the scoring revision. Current allocations, immutable decision voter snapshots,
and awards retain their existing separate native tables.

Leaderboard-only refreshes read AGGREGATE observations; decision and curation
execution retain both streams for immutable per-voter winner snapshots. History
reads start at active entries and use the competition/entry history index before
sorting, avoiding the history of departed entries. `competition_score_resets`
projects the latest full-content reset's revision and three independent sequence
cutoffs. Reset events and their projection commit in the same transaction;
presentation-only edits never replace a reset. The outbox stays the audit source.
`competition_score_reset_state` records resumable backfill progress and an
explicit reader cutover. Readers use the event-based lookup until the operator
completes and verifies the copy and enables the projection. The operator-only
`dbMigrationsLoop` scope can compare both readers in one snapshot and disable
projected reads for rollback. See [score history rollout](competition-score-history-rollout.md).

Live competition vote activity is served from `competition_vote_history`.
The backfill linked shared logs to exact
`<competition-id>:<sequence>` identities and retains unmatched logs as historical
activity rows. This preserves original IDs, payloads, timestamps, proxy and
deleted-drop attribution. Vote calculations exclude display-only archive rows.
Original-primary vote writers populate the wave log projection and update the
voter's latest-activity timestamp in the same transaction. The retained
migration checkpoint lets waves exports choose the vote source for older
snapshots. See [vote activity operations](native-competition-runtime-runbook.md#vote-activity).
The public profile API omits the internal competition scope column. Native
outbox receipts preserve historical starts/transitions; a configuration update
first enqueues due transitions for its prior version before replacing it.

The competition Activity list
(`GET /waves/{id}/competitions/{competition_id}/activity`) takes the first
`offset + limit` rows of three sets and merges them in the API: native votes,
retained logs that kept their original id, and retained logs without one.
Retained logs with an id come newest first from
`idx_competition_vote_history_retained_time` (`competition_id`,
`activity_only`, `activity_created_at`, `legacy_activity_id`). The index holds
the list's order, so the read stops after those rows instead of sorting the
competition's whole archive. `idx_competition_vote_history_retained_id`
(`competition_id`, `activity_only`, `legacy_activity_id`) finds the logs
without an id. Those sort by an id built from their sequence, which no index
holds, so the read takes and sorts all of them on every request. The backfill
stored every log's id and nothing writes retained logs now, so none are
expected. A retained log is hidden when a native vote of the competition
carries its id. The id names that vote's sequence, so the check is one
primary-key lookup per log. The read names both indexes in optimizer hints and
returns the same pages without them, at the earlier speed. `dbMigrationsLoop`
builds the indexes online through its
`competition-vote-history-retained-indexes` scope; entity synchronization
leaves them out. See [deployment](deployment.md#competition-activity-list).

`GET /waves/{id}/logs` reads a whole wave's activity (no `drop_id`) from two
tables: `profile_activity_logs` for created, commented and clapped drops, and
`competition_vote_history` for vote edits. A read that asks for more than vote
edits takes each requested type's first `offset + limit` rows from an index and
merges only those: `profile_activity_logs(additional_data_2, type, created_at)`
for the log types, and vote history's `(activity_wave_id, activity_created_at)`
index for vote edits. The log index is declared on `ProfileActivityLog` with
`synchronize: false` and built only by the `profile-activity-log-wave-index`
scope of `dbMigrationsLoop`, never by a full run. The API looks for it on the
read pool at most once a minute and remembers it once found. Without it, the
read falls back to scanning and sorting all of the wave's activity under the
five-second budget. Rows of one second are ordered by source, then by vote
sequence or log id, so pages do not repeat or skip rows. See
[whole-wave activity logs](deployment.md#whole-wave-activity-logs).

`waveLeaderboardSnapshotterLoop` and `waveDecisionExecutionLoop` remain existing
Lambda units and execute only native work. Per-competition execution mode,
lifecycle, locks, command idempotency receipts, signature nonces, outbox leases,
per-effect receipts and delivery receipts remain authoritative. Draft/DISABLED
competitions cannot vote or execute. MAIN_STAGE/CURATION/QUORUM capabilities,
claim mapping, curation transfers, nomination cleanup, REP/TDH revocation,
profile consolidation and winner notifications use native
configuration/entries/snapshots. Capability restrictions remain independent of
storage history or sharing a special wave. Mixed chat handlers retain chat
posting/reactions/visibility/notifications.
Native vote saves reconcile the acting voter's credit inside the command
transaction; background workers reconcile competition-wide credit and refresh
weighted standings. WAVE credit checks batch identity and spending reads, while
DROP credit checks retain per-entry reconciliation. Leaderboard and threshold
writes use batches of 100 on the same connection, preserving atomic scores,
cleanup and events. Each worker competition pass records elapsed time including
lock acquisition and commit.
Curation token watches register only explicit eligible CURATION entry content.
Pre-entry creation carries its verified competition permit; existing drops use
locked active membership. A shared hub or default selection grants no watch
behavior, and unresolved orphan drops remain inert. Independent transfers sharing
a timestamp retain distinct effects and rank-one winners under a nonunique rank
index; decision/entry identity remains unique.

Native command receipts include the effective actor and commit with domain writes,
nonce consumption and events. Publication and current eligibility are rechecked
under the competition lock. Shared-chat competition context selects scoped
credits/votes and never falls back to an old executor. Dedicated native content
remains immutable; imported submissions retain their allowed pre-winner edits,
content revisions and atomic vote resets. Deletion hides entries through existing
visibility/tombstone rules and does not replay accepted effects. Wave deletion
still rejects competition history and chat purge preserves submissions.

Original Settings applies the native rule policy under the owner lock before
saving. Credit rules freeze after any native voter history; permitted title and
presentation edits remain available through both command routes.

The original creation/write/read/execution/shadow flags, storage selector and
migration/reverse/reconciliation commands are removed. The inert
`competitionMigrationLoop` and its dedicated continuation policy, version,
invocation configuration, alarms and monitoring registrations are retired. Its
private recovery artifacts remain independently retained; the native decision
and leaderboard units remain deployed. `retained-producers.json` is empty.

`dbMigrationsLoop` has no old competition entities or transition scopes. Manual
`maintenance` installs the permanent native views without synchronizing entities;
scheduled maintenance performs no DDL. Explicit `full` first rejects remaining
retired columns, then synchronizes current entities and maintains native views.
Intentional physical deletion is an operator boundary with encrypted snapshot,
independent restore verification, exact schema/data manifest, old-invocation
drain, short metadata-lock waits and online-only DDL. It never occurs implicitly
through TypeORM. Repeated full maintenance must leave old objects absent.
The [cleanup procedure](competition-storage-cleanup.md) specifies the compatible
service order, recovery evidence and exact four deleted-wave orphan targets.
Native history, receipts, claims and shared archival/user history remain intact.

Default navigation evaluates only published native configuration with deterministic
active/upcoming/completed ordering, inclusive end boundaries and server refresh
times. It never repoints the old public primary mapping. CURATION retains price
ordering/bounds and capability-specific presentation on competition-scoped APIs.
The immutable Phase 0 GET fixtures and route/OpenAPI census remain enforced.
Disposable MySQL acceptance physically removes old tables/wave columns and checks
compatibility projections, native votes/history/activity and repeatable decisions.
Staging and production physical cleanup follow the separate reviewed manifest.
Media/CDN objects are outside this cleanup.

Important API responsibilities:

- Authentication and refresh-token flows. Legacy wallet auth keeps `/auth/nonce`,
  `/auth/login`, and `/auth/redeem-refresh-token`; wallet auth session v2 uses
  separate endpoints such as `/auth/session-nonce`,
  `/auth/session-login`, `/auth/session-refresh`, and `/auth/session-logout`.
  Web session-v2 challenges are canonical ERC-4361 SIWE messages whose scheme,
  domain, and URI are bound to the exact normalized first-party request
  `Origin`. They are carried in short-lived, server-signed object envelopes
  bound to the allowlisted request API host. Native and desktop session-v2
  challenges retain the existing structured-message format and are explicitly
  requested with `client_type=native` or `client_type=desktop`. Both formats
  complete all semantic and wallet-signature checks before a final atomic nonce
  consumption. The full auth contract is documented in
  [Wallet Authentication](auth/wallet-auth.md). Web SIWE logins can also grant
  a browser Ed25519 device key (`device_grants`) that then signs drop creates,
  edits, deletes and reactions; the API verifies and stores those events in
  `device_signed_events` and `drop_author_signatures` and serves them at
  `/drops/{dropId}/signed-events`. The grant owner can acknowledge a
  new-device notice through `POST /device-grants/{grantId}/acknowledge`. The
  acknowledgment is stored on the grant and follows the owner across devices.
  `GET /device-grants` and the `POST` endpoints for `/device-grants/{grantId}/label`,
  `/device-grants/{grantId}/acknowledge`, and `/device-grants/{grantId}/revoke`
  return `notice_acknowledged`. Grant registration (`POST /device-grants`)
  and public signature proofs omit the field. The owner-only
  `GET /device-security-notices` reads active pending signing and Encrypted DM
  authorizations from the primary. A linked authorization is represented by its
  signing grant, while `POST /e2ee/devices/{device_key}/acknowledge` clears a
  standalone Encrypted DM notice. Both acknowledgment paths leave permissions
  intact. The additive schema must be synchronized by `dbMigrationsLoop`
  before deploying `api`. See the device signing grants section of that
  document.
- 6529.io's in-process bots (help6529, subs6529, 6529Deployer) sign their
  drop writes through the same signed path with Ed25519 device keys held in
  AWS KMS in a separate bots AWS account
  (`src/api-serverless/src/device-signing/bot-device-kms-keys.ts`, loaded
  only when configured). When a bot listed in `WAVES_BOT_SIGNER_PROFILE_IDS`
  writes, the Lambda assumes `WAVES_BOT_SIGNER_ROLE_ARN` there (STS,
  15-minute sessions named after the function), reads one public signer
  record per listed bot from SSM Parameter Store under
  `WAVES_BOT_SIGNER_PARAMETER_PATH` (re-read every 10 minutes, so renewed
  grants need no deploy), checks each record's wallet-signed grant and that
  its KMS key (`GetPublicKey`) is the grant's device key, and signs event ids
  with KMS `Sign` (`ED25519_SHA_512`, `RAW`), verifying each signature
  locally. Other profiles never call AWS. A write waits at most 3 s for the
  first read and 3 s for each signing attempt (a write re-signs past a taken
  sequence number, at most 8 attempts), and a failure is remembered for a
  minute; a failed refresh keeps the keys read before, which still sign,
  and any STS, SSM or KMS failure that leaves a write without a usable key
  or signature happens before the write, which then runs unsigned with a
  warning. Without the two settings the legacy
  `WAVES_BOT_DEVICE_KEYS` seeds are used (local development). Operators make
  grants with `6529 run waves:bot-device-grant -- --profile-id <id>
--kms-device-key <key ARN> --wallet <0x bot wallet> --write-parameter
<path ARN>/<id>`: the device's public key comes from KMS, the bot's
  existing wallet signs the grant in its own wallet app, and the record goes
  to SSM in the device key's account.
  Records must hold a bot grant the relays take: v2, scopes `post,react`,
  origin `6529.io`, no encrypted-messages key. Its log tags, and which of them alarm, are in
  [Bot signer log tags](bot-signer-log-tags.md).
- Public read APIs for NFTs, TDH, waves, drops, profiles, community metrics,
  subscriptions, and notifications. `GET /api/tdh/consolidation/{identity}`
  serves TDH details for both standalone wallets and consolidated groups. The
  legacy `GET /api/tdh/wallet/{wallet}` route is retired.
- Wallet distribution allocation reads
  combine Phase 0–2 distribution rows with Public subscription airdrops, while
  returning card-level publication state without exposing the full Public
  subscription list. They intentionally accept any wallet address without
  authentication because distribution plans are public and the home page must
  render before wallet authentication. Responses use a 60-second route cache
  to limit repeated database reads while keeping publication changes timely.
- Paginated group-member inspection uses `GET /community-members/top` for a
  saved group and supports parameterized handle or wallet search. Authenticated
  `POST /groups/preview-members` evaluates an unsaved group description through
  the same membership SQL without creating a group, identity group, or other
  persistent record. Draft identity-address and NFT-token criteria remain bind
  parameters, and results reflect the current indexed metrics and ownership
  state. The [eligibility specification](eligibility-spec.md) pins parity with
  direct evaluation, including explicit Level zero and identity-shaped empty
  member results. This changes no materialization runtime or API contract.
- Wave mention autocomplete under `/v2/waves/{waveId}/mention-search`, which
  derives visibility eligibility from a persisted wave, and the authenticated
  `/v2/waves/mention-search` draft endpoint, which applies the selected
  visibility group before the wave exists. Both perform indexed handle-prefix
  matching and return a minimal profile result ranked by level.
- Global REP category analytics under `/rep/categories/{category}`, backed by current non-zero REP rating rows for category overview, giver-recipient pairings, recipient rankings, and giver rankings.
- Public OG metadata inputs for profile, wave, and drop link previews under `/og-metadata`.
- Public profile-native CMS primary package lookup under
  `/profile-cms/{handle}/primary`, returning the published production-safe CMS
  V1 package envelope used by `/{handle}/index.html`; draft, failed, fixture,
  and missing primary packages return 404.
- Authenticated profile-native CMS publish hardening under `/profile-cms`,
  including EIP-712 publish intent verification, canonical IPFS/Arweave receipt
  checks, rollback/archive endpoints, and package export data for future
  standalone renderers and mirrors.
- Authenticated profile-native CMS wallet gallery snapshots under
  `/profile-cms/wallet-gallery/snapshot`, enabled by default with an explicit
  `FEATURE_PROFILE_CMS_WALLET_GALLERY=false` override, reading indexed NFT ownership
  and normalized media from MySQL for deterministic gallery generation.
- Profile-native CMS BYO-agent affordances under `/profile-cms/agent` and
  `/profile-cms/packages/{id}/agent`, including a public schema bundle,
  read-only source packets that separate facts, author copy, derived metadata,
  and validation diagnostics, and authenticated draft patch validation that
  dry-runs agent proposals without applying changes or bypassing publish
  signing/storage authority.
- Profile sites on the 6529 chain, behind `FEATURE_PROFILE_CMS_CHAIN_POINTER`
  (default off). The person's ProfileDoc keys `cms.primary.publication` and
  `cms.primary.package` name the primary site's signed publication record and
  content core by CID; `PROFILE_REPLACE` moves them. At the end of each
  identity mirror run, `src/profile-cms/chain` follows the finalized Profile
  changes from its own cursor: it reads the documents and files through the
  chain gateway, checks them, and indexes the pointer and its events in the
  profile CMS tables, so a rebuild from the change feed writes the same rows. The
  `profile-cms:export` command builds the import's site keys, archive files
  and package files at the identity freeze. With the flag on, publish stores
  the signed publication in the document store and returns its CID for the
  person's PROFILE_REPLACE, unpublish refuses with 409, rollback answers 409
  only for a version the chain index would accept (422 otherwise), and legacy
  `/cms` writes return 410; before that, during the identity freeze, all of
  them and archive refuse with 423 `IDENTITY_FROZEN`.
- Profile site private state, behind `FEATURE_PROFILE_CMS_PERSONAL_LOG`
  (default off): drafts, the pointer events and publish signatures 6529.io's
  own path writes, and BYO agent grants, proposals and events are appended,
  row by row in the write's transaction, to the interim record log's private
  chain (lane `publish`), so the profile CMS tables can be rebuilt from the
  chain and the record log together. `profile-cms:log-existing-rows` logs the
  rows that exist once the flag is on.
- Public decentralized media resolution under `/media/resolve`, which maps
  native `ipfs://`, `ipns://`, and `ar://` references plus recognized gateway
  URLs to canonical native URIs, resolver URLs on the path gateway selected by
  `MEDIA_RESOLVER_ENDPOINT` (default `media.6529.io`; URLs on
  `media.6529usercontent.com` and its per-CID hosts are accepted as input),
  and explicit external fallback URLs. This v1 API does not proxy media bytes.
- Authenticated direct-message unread summary under `/dm-drops/unread`,
  retaining the lightweight `{ count }` contract for legacy clients, plus the
  authoritative per-conversation state under `/dm-drops/unread/snapshot` for
  clients that synchronize unread state through WebSockets.
- Authenticated social writes: drops, votes, reactions, curations, subscriptions, groups, proxies, profile CMS package drafts/publish actions, minting claims, and push settings.
- `@help6529` trigger detection after drop creation. The API writes a durable `help_bot_interactions` row, reacts with the bot's seen marker, and enqueues the reply worker when the `help6529` profile exists.
- Upload preparation and multipart completion for drop media, wave media, distribution photos, and attachments. All new drop/wave image multipart uploads complete into private ingest storage for mandatory format validation; metadata stripping remains a separately captured upload policy. The start response carries `first_part_upload_url`, part 1's presigned PUT (signed as the part endpoint signs it), so a client can skip one part request. Completion and the status read (`GET /drop-media/uploads/{id}`) hold a completed image up to `MEDIA_READY_WAIT` (3 seconds), reading its status by primary key on the primary every 250 ms, and answer `ready`, or `failed` with `media_error`, when the sanitizer finishes within it; otherwise they answer `media_status=processing` as before and the client asks the status read again. An upload not yet completed is answered at once. The hold only reads: it changes no state, enqueue or budget. The sanitizer publishes a `DROP_UPDATE` websocket event with reason `MEDIA_STATUS` after it marks the media ready or failed. Each such upload sends one sanitizer message: repeated completion calls send none once it was sent (a failed send is retried by the next call). If the upload is still processing five minutes after a claim (the claimant stopped before sending, or the message was lost), a later completion call sends it again, at most once per five minutes. Chat videos complete into private ingest instead when `DROP_MEDIA_SANITIZE_VIDEOS=true`, return `media_status=processing` the same way, and are size-checked (500 MiB) by the sanitizer. Media that multipart completion publishes directly (video, audio, models, distribution photos) is checked with a HEAD of the completed object against the documented 500 MiB transport limit; larger objects are removed (best effort), their upload record fails and the call answers 413 `MEDIA_TOO_LARGE`. Preparing a drop/wave media upload or an attachment counts against a per-profile rolling 24-hour upload budget (`media_upload_budget_entries`, modelled on the E2EE blob quota: one row per prepared upload, reservations serialized by the profile row lock). Preparation answers 429 `MEDIA_UPLOAD_BUDGET_EXCEEDED` (with `retry_after_seconds`) at `MEDIA_UPLOAD_BUDGET_UPLOADS_PER_DAY` uploads (default 500) or when the upload could exceed `MEDIA_UPLOAD_BUDGET_BYTES_PER_DAY` (default 20 GiB); a profile id without a profiles row is refused. Clients do not declare sizes, so an upload counts the largest size allowed for its kind (256 MiB images, 500 MiB other media, 25 MiB PDF and 50 MiB CSV attachments) until its size is known. Multipart completion records the size (an oversized or failed upload is settled, not released); otherwise the entry stays pending with its object key, and a later preparation by the same profile reads a few pending sizes from S3: a size settles the entry, a missing object settles it at 0 only two hours after preparation (when its upload URLs have expired), and an inconclusive read (403, throttling, network) leaves it pending to be read again after ten minutes. A reservation whose preparation fails is released. Distribution photos are not counted. Participatory drops in the configured Main Stage wave accept managed-CDN GLB media and verify each stored S3 object's authoritative size is no more than 250 MB (250,000,000 bytes) before attachment.
- WebSocket connection registration and real-time wave-related messages.
- Operational endpoints such as health, docs, RPC/proxy routes, webhooks, and deploy-related routes.

Wave rows can be top-level waves or subwaves through the nullable `parent_wave_id` column. Top-level wave discovery endpoints exclude subwaves, while `/waves/{id}/subwaves` lists child wave overviews. Subwave read access also requires the parent wave to be visible, and deleting a parent wave cascades through the API service to delete its subwaves.

Wave overview `has_competition` is true for Rank or Approve wave types, or when the wave has any competition record, including drafts and completed competitions. Competition existence is fetched in one batch for the overview page and its visible parent waves.

Ordinary chat drop creates and edits do not initialize obsolete competition
storage. Edits lock existing native entry memberships; imported submissions and
permanent deletion retain the native ownership fence. No migration trigger or
legacy-to-native transfer participates in current writes.

Wave writes enforce that every active Drop, Vote, Chat, and Admin membership is
contained by the Wave View membership. The generated
`POST /wave-group-validation` boundary exposes the same privacy-preserving
preflight result to clients as failing scope names only. Dynamic group
membership is evaluated with one batched anti-join query, group-version swaps
are checked before replacing a Wave-referenced group, and runtime privilege
flags remain intersected with View eligibility if group criteria later drift.

The waves v2 read boundary keeps timeline, reply-thread, and curation feeds as separate contracts. `/v2/waves/{id}/drops` returns the wave timeline feed, `/v2/drops/{id}/replies` returns the reply thread for a root drop after resolving its owning visible wave, and `/v2/waves/{id}/curations/{curation_id}/drops` returns drops for one wave curation.

Quick Vote serves `GET /waves/{id}/undiscovered-drop` for the current candidate.
`GET /waves/{id}/undiscovered-drops` returns up to four ordered previews with
one pair of exact counts. Both use the original legacy competition's
active native entries and an indexed fallback for retained participatory drops
without a projected native status. Votes and skips remain scoped to the acting
profile; zero allocations are unrated, and either sign of nonzero allocation is
rated. A single aggregate computes total unrated and unskipped unrated counts.
Counts and previews are separate replica reads and may reflect concurrent vote
or skip changes. This best-effort ordering applies to both the batch window and
legacy single-drop offsets; neither endpoint promises a cross-request snapshot.
A short unskipped read fills available remaining slots from skipped drops, up to
the requested limit; concurrently exhausted skipped rows can still shorten it.
Preview windows place newest unskipped drops before skipped drops ordered by
oldest skip time, then newest drop time and serial number. These native reads
bypass compatibility SQL rewriting; full drop mapping still uses the ordinary
visibility and voting projections. The frontend keeps its primary request
independent and reuses its footer cache,
then batches the missing lookahead slots with a bounded offset. Ready primary
candidates render before background previews; each cold window needs at most
two count aggregates, or one when the primary is already cached. This adds no
schema or worker;
deploy only `api` before the dependent frontend in each environment.

Current vote-allocation summaries use separate card and detail read paths.
V2 rank-wave leaderboard responses can add an optional
`submission_context.voting.largest_vote` to visible active participatory
submissions. This is one voter's current signed allocation with the greatest
absolute size, not necessarily a positive vote. The mapper batches the
extrema lookup for the page and hydrates the selected voter identities;
unavailable highlights do not prevent reading the leaderboard.

`GET /v2/drops/{id}/vote-summary` returns an optional `vote_distribution` with
complete signed positive and negative totals and at most three individual
allocations per direction. It checks the existing wave-read eligibility and
drop moderation presentation before querying voter state. Missing or
inaccessible drops return 404; unsupported drops, content the viewer cannot
see, and drops without nonzero allocations omit the distribution. Both
summary paths are limited to `PARTICIPATORY` drops in `RANK` waves, excluding
winner snapshots. Ordinary single-drop GETs and voter-list endpoints remain
unchanged. These amounts are current allocations, not vote-edit deltas or
time-weighted scores; vote writes, ranking, and score calculations are
unchanged.

These read-only summaries query `drop_voter_states`; the schema already
defines a `(drop_id, votes, voter_id)` index. They add no tables, jobs, writes,
or backend cache. The detail response is bounded to six voter entries, but
exact totals still aggregate the drop's current nonzero allocations. Query-plan and
production-load performance have not been measured; bounded response size is
not a constant-cost query guarantee.

For the wave configured by `MAIN_STAGE_WAVE_ID`, v2 winning-drop responses can
also expose an optional Meme card ID through their submission context. The
public `/meme-cards/{id}/drop` lookup provides the reverse link. Both directions
are limited to configured Main Stage winner rows; unrelated waves and legacy
drop responses are unchanged.

The waves v2 boundary also exposes `/v2/official-waves`, backed by the `official_waves` selector table. It returns readable `ApiWaveOverview` rows for listed wave ids and skips stale entries whose wave row no longer exists.

Wave creators and wave admins can manage arbitrary wave metadata pairs through `/v2/waves/{id}/metadata`. Read access follows the same wave visibility rules as other wave v2 reads, while writes are restricted to the creator or members of the wave admin group. Metadata is stored in `waves_metadatas`, keyed by wave id and metadata key.

Wave creators and wave admins can attach one inline poll to a chat drop through the drop creation API. Poll definitions, options, and votes are stored in `drop_polls`, `drop_poll_options`, and `drop_poll_votes`; poll reads follow existing drop and wave visibility rules, include the authenticated profile's selected option numbers, and poll votes replace the acting profile's previous answers for that poll. A poll vote also creates the normal notification and Firebase push notification path for the drop author with the voter identity and selected option labels.

Wave poll listing is exposed through `/v2/waves/{id}/polls`, returning paginated `ApiDropV2` data for drops that have inline polls, ordered by drop `created_at` descending by default, with optional `sort=closing_time` and `state=OPEN|CLOSED` filtering.

In a wave that moved to the 6529 chain, a poll is made on the chain (POLL_CREATE) and shown on 6529.io by the waves chain mirror (`src/waves-chain-mirror/waves-chain-mirror.polls.ts`). The chain's poll holds only a commitment (`optionsHash`) to a poll document (class 11) with the question and choices. The website signs POLL_CREATE first, then posts the chat drop with two reserved metadata rows, `chain_poll` (the poll id) and `chain_poll_document` (the document's CID) (`src/drops/chain-poll-pointer.ts`). Drop creation takes them only with `FEATURE_WAVES_CHAIN_POLLS=true` and after the switch-on, and only in lower case. A key that differs only in case is refused, so a mis-cased pointer fails when posted instead of never linking. The API's reads and the mirror compare the keys exactly, so any other spelling, an accented one say, is ordinary metadata. The drop must be a chat drop with no `poll` field, in a wave that moved. An edit can't add them. In a frozen wave an edit of a drop that has them is refused like one with a poll. A delete goes through, since anyone who can post can name a poll; once the poll is linked, its poll row refuses the delete as for any poll. No response shows them. The mirror links a chain poll to the oldest such drop in its wave whose document matches the poll: the commitment, the wave, the choice count and the most-choices rule. The drop's author must be the document's author, by the identity mirror's principal map. A drop whose document isn't read yet doesn't hold up later drops. A drop whose document no store holds 15 minutes after it was posted is refused. Each run reads each document once, and stops reading a poll's messages when its time is up. Poll documents are copied into `chain_docs` only once they pass the check. The question shown is the drop's own text; the mirror doesn't compare it with the document's `question`, which only the drop's author wrote. It writes `drop_polls` (id = the chain poll id) and `drop_poll_options`. It keeps `drop_poll_votes` equal to the chain's ballots. Each TDH cluster's latest ballot counts, under the profile of its transaction's principal. The chain index logs the ballot's `txId`, and the gateway's `GET /v1/tx/{id}` gives the principal from release 0.31.13. When one identity has more than one ballot, its latest stands. Counts for chain polls come from `chain_polls.data.tallies`, not from the vote rows, so a ballot whose identity can't be read yet is missing from who answered, not from the counts. The mirror writes polls only with `WAVES_CHAIN_MIRROR_WRITE=true` and `FEATURE_WAVES_CHAIN_POLLS=true` in the wave decision loop's environment; otherwise it reports what it would write. Turning the flag on follows the list below. Polls open at the freeze in a moved wave stay closed at the freeze (`src/waves-freeze/waves-moved-polls.ts`); a chain poll's drop is posted after the move, so that rule never closes it.

Drops that other apps send through the relays are written by `webSocketDeliveryLoop` (`src/wave-drop-index/relay-drop-applier.ts`), through the same drop creation, so the same rule applies there. While that loop takes no chain polls (the flag off in its environment, or before the switch-on), a relayed drop that names one waits, and is tried again every five minutes, for a day. Then it's refused. The applier checks for the pointer before the grant, the signature and the reservation, so a waiting drop costs one read of its wave a try. If a run is out of time before it has read the principal of every ballot of a poll, the mirror leaves that poll's votes as they were. The next read of that poll goes on from the principals this run read.

The mirror saves its next unlinked poll and pending ballot refreshes in the `polls:` rows of `waves_chain_mirror_state`. Each write run tries up to 100 unlinked polls in order, then resumes with the next page on the following run. A failed or unfinished refresh stays pending even after the poll closes. The mirror looks up only the latest ballot per cluster, including withdrawals. If a transaction or profile is temporarily unavailable, it keeps the previous voter list until it can refresh the whole poll.

Turning chain polls on:

1. Before the deploy, count the drop metadata rows that already use the two reserved keys ([ops/runbooks/chain-polls-reserved-keys.md](../ops/runbooks/chain-polls-reserved-keys.md)). After the deploy no response shows such rows.
2. Deploy the gateway at 0.31.13 or later.
3. Deploy `waveDecisionExecutionLoop`, then `api`, then `webSocketDeliveryLoop`, with the flag off.
4. Check that the loop already runs with `WAVES_CHAIN_MIRROR_WRITE=true`, then set `FEATURE_WAVES_CHAIN_POLLS=true` in the environments of all three. `WAVES_CHAIN_MIRROR_WRITE` turns on every write the mirror makes, so don't turn it on as part of this.

The chain index logs a ballot's `txId` from this release. A POLL_BALLOT event logged before it has none, and nothing fills it in later. The mirror can't read the principal of such a ballot, so that vote is missing from who answered; the poll's counts still include it.

## Database Boundary

There are two DB access modes:

- API mode uses mysql2 read/write pools. Simple SQL classification routes `INSERT`, `UPDATE`, `DELETE`, and `REPLACE` to the write pool; other queries default to the read pool unless forced.
- Loop mode uses TypeORM initialization and the shared `SqlExecutor` abstraction. Schema ownership is entities-first: add or update TypeORM entity classes, export them from `src/entities/entities.ts`, and let `dbMigrationsLoop` run entity synchronization. Do not create SQL migrations for schema changes unless explicitly requested; migrations are reserved for one-off data work or views.

The MySQL query options capture the legacy GET compatibility boolean conversion
mode when each statement is submitted. Compatibility views can expose boolean
columns as BIGINT, so their declared flags need explicit conversion. Field parsing
must not read request context from a reused socket: that socket can have been
opened by another request. Queries outside the compatibility scope retain numeric
BIGINT values, including when they reuse a socket opened inside that scope.

API pools reach MySQL through RDS Proxy. The proxy pins a client session to one
database connection for the session's life after a statement over 16 KB or an
untracked `SET SESSION`, and warm Lambda containers keep pooled sessions open.
The API therefore measures each formatted statement and marks a connection
pinned once a statement exceeds 16,000 bytes. Each Lambda invocation runs in a
pin scope: pinned connections keep returning to the pool, so the rest of the
invocation reuses them, and the scope destroys the idle ones when the
invocation ends; one still borrowed then is re-checked at later invocation
ends. A pinned connection released outside an open scope, such as background
work that outlives its invocation, is destroyed at release. A connection whose
destroy fails is taken out of the pool's idle list and never released again.
Budgeted API transactions, which set session timeouts, destroy their
connection after COMMIT or ROLLBACK instead of restoring the timeouts. Each
disposal emits the `6529/DbProxy` `ProxyPinnedSessionRetired` metric (`When`
is `release` or `request_end`) with a value-free statement fingerprint, and
each invocation that pinned emits `ProxyPinnedSessionsRetiredPerRequest`.
Long inlined `IN` lists that can be split per value use
`querySqlInListChunks`, which keeps each statement's list near 12 KB, or
`dealSqlInListValues`, which keeps the same budget but deals neighbouring
values into different statements (for lists sorted by lookup cost, such as the
member list's last-activity lookup). Loop mode is unchanged; loops disconnect
after each invocation.

The member list's last-activity lookup reads a wallet's latest transfer out and
in as the last entry of `transactions(from_address, transaction_date)` and
`transactions(to_address, transaction_date)`, so its cost does not grow with the
wallet's history. Both indexes are declared on `Transaction` with
`synchronize: false` and installed only through the online index helper in
`dbMigrationsLoop`: its `transactions-address-date-indexes` scope adds them
without general schema synchronization or unrelated maintenance, and a full
manual synchronization ensures them too. The lookup names them in optimizer
hints, which MySQL ignores while an index is missing; it then sorts each
wallet's transfers instead and returns the same answers.

The distribution list's phase filter, `JSON_CONTAINS(phases, JSON_QUOTE(?))`
on `distribution_normalized`, is answered from the multi-valued index
`idx_distribution_normalized_phases` on `CAST(phases AS CHAR(50) ARRAY)` when
the phase matches few rows; without it, a phase filter with no card filter
reads every row of the contract twice (count, then page). TypeORM cannot
declare a functional index, so `DistributionNormalized` declares it by name
with `synchronize: false` and `dbMigrationsLoop` installs it through its
`distribution-normalized-phases-index` scope only. The build needs
`LOCK=SHARED`, so writes to the table wait for it, and the default `full` run
leaves it out.

The core architectural choice is that MySQL is both the system of record and the internal integration layer. This keeps the system understandable, but it makes table contracts, migrations, backfills, indexes, and worker idempotency especially important.

The operational `wallet-transfer-analysis` CLI derives undeclared Memes wallet
relationship candidates from existing `transactions` rows without inference or
external chain requests. It maintains `wallet_transfer_pair_days`,
`wallet_transfer_wallet_days`, and `wallet_transfer_analysis_states`. Daily
directional counts and wallet denominators are partitioned by fixed 1,000-block
source buckets, replaced transactionally, and checkpointed. Bounded updates
reconcile the latest processed bucket and advance through new activity; explicit
bounded rebuilds repair older processed ranges without skipping history.

Reports score repeated reciprocal or concentrated one-way transfers over stored
summaries. They exclude currently declared common-ownership pairs while keeping
their activity in wallet denominators. Outputs include rule version, source and
summary coverage, sample transaction evidence, and candidate preselection limits;
scores are investigative rules rather than ownership probabilities. This first
version has no funding analysis, public API, additional Lambda, or enabled
schedule. The CLI uses `doInDbContext` with schema synchronization and Redis
disabled. Its historical supervisor keeps a single connection pool, binds
CloudWatch monitoring to the verified database identity, pauses on load or
missing metrics, and uses a dedicated advisory-lock connection without a long
transaction. It persists a fixed historical target and pause/stop state.
Deploy `dbMigrationsLoop` with `db_schema_scope=wallet-transfer-analysis` to
create only its three derived tables, without synchronizing unrelated entities
or running unrelated data migrations. Daily moderation-review retention checks
its required schema before running, allowing its separate schema rollout to
remain pending after a scoped deployment. Then install the reviewed CLI on the
operator host. See the [wallet transfer analysis runbook](../ops/docs/operations/wallet-transfer-analysis.md).

Main Stage Meme-card associations are stored separately in
`meme_card_drop_mappings`, with one unique row per Meme card ID and drop ID.
`dbMigrationsLoop` backfills the table only after minting-claim anchors prove a
single sequential winner-to-card offset, and aborts instead of guessing when
the anchors or winner sequence are inconsistent. `claimsBuilder` adds future
mappings in the same transaction as claim creation after confirming that the
drop is a winner in the configured Main Stage wave.

`claimsMediaArweaveUploader` claims a token-fenced upload lease on the MySQL
writer until the invocation's remaining runtime plus a 30-second safety margin.
It checkpoints public signed transactions, source identities and acknowledged
chunk prefixes in `minting_claims.media_upload_state`. Media bytes remain at
their existing source URLs and are hash-checked on resume; metadata bytes are
frozen in the checkpoint. Controlled retries shorten the current SQS message's
visibility and return it in `batchItemFailures`, after pending writes settle and
ownership is released. Failed invocations recover after lease expiry. Upload
failures have a separate durable budget from ordinary continuations. See
[Claims Arweave recovery](claims-arweave-recovery.md).

Deploy the additive schema before the uploader using `dbMigrationsLoop` with
the explicit `db_schema_scope=claims-media-upload` input. The deploy workflow
automatically invokes that scope after verifying the Lambda artifact and
requires its exact acknowledgment. This scope initializes without synchronization,
inspects the live `MintingClaimEntity` schema plan, and executes only the exact
missing nullable lease-column additions. A missing claims table, incompatible
existing lease column, or any other schema change fails before DDL. An already
aligned table is a no-op. Unrelated migrations and maintenance are skipped.
MySQL additions commit independently: an application or post-check failure stops
the deployment but does not undo a completed addition. Diagnose the failure,
then rerun this same guarded scope; it inspects the remaining plan and safely
does nothing when both compatible columns are already present. Do not widen
the scope to work around unrelated schema drift.
Omitting the input retains the existing full-sync behavior. Keep
the nullable columns when rolling back the worker, and avoid overlapping old
workers that do not honor the lease with the new implementation.

Profile-native CMS packages are stored in `profile_cms_packages`. The table
keeps the complete CMS V1 package JSON, indexed profile/package/version/hash
fields, publication state, primary-package flags, validation results, and
storage receipt indexes for IPFS, Arweave, S3, and fixture receipts. The API
publish path validates CMS V1 semantics, enforces the submitted payload and
package hashes, rejects fixture signatures/storage for production publish,
verifies EIP-712 publish intent, requires one canonical IPFS or Arweave receipt,
consumes the verified typed-data hash to prevent publish-intent replay, and
supersedes the previous primary package in one transaction.

Profile CMS pointer history is stored in `profile_cms_pointer_events`. Publish,
set-primary, supersede, rollback, unpublish, and archive events keep package hashes,
previous-primary links, actor profile ids, signature metadata, and canonical
storage receipts. `event_sequence` preserves logical ordering for events written
in the same millisecond so the primary pointer history can be reconstructed and
exported for future mirrors. Consumed publish intent hashes are stored in
`profile_cms_publish_signatures`.

CMS storage upload uses `profile_cms_uploads` for durable receipt reuse, expiring
upload leases, and profile upload quotas. Its nullable `upload_state` checkpoints
the signed public Arweave transaction, original bytes, and chunk progress before
submission, allowing retries to resume the same transaction after a lost provider
or database acknowledgement. A final receipt atomically clears the checkpoint.
The content core is stored separately
from a `6529.cms.publication.v1` signed recovery manifest containing the complete
EIP-712 intent and signature envelope. `profile_cms_packages.recovery_receipt`
locates that manifest. The API fetches and hashes both remote objects before
atomically activating a primary pointer. Unpublish removes only that pointer;
restoring a prior publication checks the caller's expected current state. Schema
rollout is additive: deploy `dbMigrationsLoop`, then `api`; existing published
packages remain readable without retroactive manifest generation.

Connected CMS agents use a separate opaque capability boundary. An owner grants
read and proposal-only access to one immutable saved draft/profile/version/hash;
wallet JWTs and publish rights are not delegated. `profile_cms_agent_grants`
stores only token digests and expiring/revocable scopes and quotas.
`profile_cms_agent_proposals` stores bounded full-package candidates and terminal
owner review states, while `profile_cms_agent_events` records issuance, revocation,
submission and disposition. Writer transactions serialize profile quotas,
revocation, idempotency and proposal audit. The service performs no uploads,
external fetches, model inference, saves or publication. Applied review state
requires an independently saved newer draft with the exact candidate hash.
Owner lists return summaries and individual reads return one candidate. This
adds no Lambda or queue; deploy `dbMigrationsLoop` before `api`. See
[external-agent proposal API](profile-cms-agent-proposals.md).

Profile CMS wallet gallery snapshots are read-only API projections over
`nft_owners`, `ens`, `nfts`, `nfts_meme_lab`, and `nextgen_tokens`. ENS inputs use
bounded onchain forward resolution through an isolated provider for the
configured `ETHEREUM_RPC_URL` and a one-minute cache. Shared provider settings remain
unchanged; indexed reverse displays are not proof of the current ENS address.
Raw addresses retain indexed display labels. Snapshots do not create
schema, run migrations, enqueue indexers, or fetch NFT holdings/metadata live.
Request-side asset/contract exclusions are applied in the API service and
reported in the response for generator auditability.

Profile privacy and notification preferences are stored in
`profile_preferences`, keyed by profile id. Missing rows preserve the legacy
defaults: anyone may start a new direct-message conversation, all notification
categories are enabled, and the notification level is `ALL`. Preference PUTs
update only the supplied columns in one transaction, so concurrent partial
updates do not restore unrelated stale values. New direct-message admission
locks stable recipient profile rows and rechecks every recipient inside the
same transaction that creates the group. Preference updates take the same
profile-row lock before writing, which serializes first-time preference changes
without creating default preference rows as a side effect of another user's DM;
existing exact conversations bypass that admission check. Notification writers
consult the same table before the in-app row is created. When preference
filtering succeeds, suppressed notifications are not inserted and cannot reach
the downstream push pipeline. If preference filtering fails, notification
delivery fails open and the unfiltered notifications are inserted. The
`direct_messages` API field intentionally represents the
combined user-facing “Direct messages and wave activity” category, including
new-wave, all-drops subscription, and priority-alert causes.

Inbound direct-message admission has one decision point:
`DirectMessageAdmissionService`
(`src/api-serverless/src/direct-messages/direct-message-admission.service.ts`,
pure rules in `src/direct-messages/direct-message-admission.ts`). It reads each
recipient's policy, chosen group, follow relationship, and blocks in both
directions in one set-based query, then decides in this order: a sender who
blocked the recipient is told so; a recipient's block refuses with the generic
"doesn't accept new messages" reason and is never disclosed; then `EVERYONE`,
`PEOPLE_I_FOLLOW`, `NOBODY`, or `GROUP_MEMBERS`. `GROUP_MEMBERS` admits members
of `direct_message_group_id`, evaluated with the platform group eligibility
rules when the conversation starts (always fresh inside the creation
transaction; non-transactional checks may reuse a result for 30 seconds per
sender and group), and, while `direct_message_allow_people_i_follow` is on,
people the recipient follows. A missing, hidden, or direct-message group fails
closed to `PEOPLE_I_FOLLOW`, and the preferences API reports
`direct_message_group_unavailable` so settings can warn. Refusals are 403s with
stable `DM_*` codes plus the recipient handle; a group is named only when it is
public. Legacy DM creation calls the service inside the group-creation
transaction. E2EE eligibility, key-package claims and roster additions call the
shared instance in `direct-message-admission.instance.ts` (roster additions
inside the roster transaction with recipient rows locked); a target's block
maps to `POLICY` there and only the caller's own block to `BLOCKED`.

Roll out this table and its dependent workloads in this order:

1. `dbMigrationsLoop` creates `profile_preferences` with legacy-compatible
   defaults (including the nullable `direct_message_group_id` and
   `direct_message_allow_people_i_follow`, default true).
2. Deploy `api` for preference endpoints, direct-message admission, and API
   notification writers.
3. Deploy the `subscriptionsDaily` stack (including
   `subscriptionCoverageReconciliationLoop`) and `pushNotificationsHandler`;
   these may proceed in parallel after the schema and API are live.

Wallet auth session v2 state is stored in `wallet_auth_sessions` and one-time
connection share state is stored in `wallet_connection_shares`. Optional
`encrypted_device_setup` carries AES-GCM ciphertext for fresh receiving-app
signing/MLS keys plus a directly wallet-signed app grant. Its unlock key stays
in the client link fragment and never reaches the API. Only own-account shares
may carry it; redemption returns it once, bound to the one-time code's wallet
and native/desktop target. The receiving client authenticates the grant again
before local import and preserves any already usable local devices. Deploy
`dbMigrationsLoop` before `api` when adding this nullable column. Web sessions
persist the signed domain and normalized client origin so refresh and logout
requests can be bound to the same browser origin that created the session. Web
clients receive a compatibility `6529_session` cookie plus address-scoped
session cookies so multi-account refresh/logout and connection sharing can bind
to the requested active wallet instead of the last wallet that wrote the
compatibility cookie. Native sessions store refresh-token hashes instead of
browser-origin metadata.

## Async Processing

There are three async patterns:

- EventBridge scheduled pollers: periodic ingestion, aggregation, refresh, and operational jobs.
- SQS workers: retryable side effects and heavier processing.
- DB-backed event processing: the `events` table stores processable events, and `rateEventProcessingLoop` locks and dispatches them to listener implementations.

Most long-running scheduled jobs have reserved concurrency set low, usually `1`, which protects shared tables from concurrent writer races. SQS workers use queue visibility timeouts, DLQs, and batch failure reporting where configured.

Production CI notifications also feed the release-note queue; staging notifications never carry release-note fields. The API first posts the normal CI status drop. For a successful production notification with an allowlisted repository prompt path, it accepts either the legacy single release group or a v2 array of PR-scoped groups and enqueues one message per group. The queue defers initial delivery for 15 seconds so GitHub can settle the notifying workflow before validation. Each group contains its merged PR number and complete canonical service set, so one service deployment may update multiple overlapping PR groups. Frontend and Desktop publishes are one-service groups. Each successful backend service deploy records its workflow run under the merged PR number; runs may use different descendant SHAs. Every applicable successful service persists the group-level publish request, so no particular service or completion order owns finalization. The canonical completed-service set gates generation. Redis retains that group coordination and supplies a short-lived publication mutex, while MySQL owns durable run-range publication state.

`releaseNotesGenerationLoop` validates the completed successful GitHub run, then freezes its baseline in `release_note_publications` from the per-workflow cursor in `release_note_stream_states`. A trusted notifying run that GitHub still reports as queued or in progress remains retryable, because the success-notification step can finish just before GitHub settles the enclosing workflow. Immutable run identity, SHA, workflow, branch, and terminal-conclusion mismatches still fail closed. Only an empty stream performs workflow-history bootstrap: it requests newest-first pages of 100 runs without GitHub's broken status, conclusion, or branch filters, validates production status, workflow identity, and branch locally, and fails closed after 1,000 candidates. Completing all parts, or determining that the range contains no PRs, advances the stream cursor in the same transaction that completes the publication. A partial or failed publication leaves the cursor unchanged and blocks later runs in that stream until it resumes. Per-run single-service notifications with a valid run number are first saved with their original envelope in `release_note_recovery_jobs`; PR-scoped backend groups retain the existing group/SQS policy. Pending work hands off a delayed message to the existing SQS queue before acknowledging its current delivery. There is no periodic trigger or idle recovery polling. A failed handoff fails the invocation so SQS retains the current message; transport exhaustion goes to the existing DLQ with the durable request still available for explicit operator recovery. Long retry deadlines are honored across bounded SQS delays without attempting publication early. Successors park behind an earlier saved run and are queued when the predecessor completes. Handoffs carry a ten-hop chain budget, including successor wakeups, without disabling Lambda recursion protection; exhausted chains retain their jobs for explicit operator recovery. Saved earlier jobs block later jobs in the stream even before workflow settlement. Waiting for GitHub settlement or publication order defers work without consuming a processing failure; the ordering transaction returns a normal blocked outcome, avoiding misleading database-failure alerts. Processing failures retain the job with exponential backoff, alert once after five failures, and continue recovery rather than exhausting a finite queue budget. Permanent errors retain a failed request for explicit operator retry; untrusted metadata is rejected without forged alerts. A first-ever deployment with no prior successful baseline is retained explicitly as `NO_BASELINE`, preserving the existing ability for a later deployment to bootstrap; no unfinished publication range is bypassed. Completion still uses the original baseline and deterministic drop receipts. GitHub transient HTTP/network failures receive bounded request retries and endpoint diagnostics. See [release-note recovery](../ops/release-notes/recovery.md) for operator recovery, on-demand recovery and rollback behavior. The worker loads the reviewed prompt from the deployed repository SHA and calls Amazon Bedrock using `RELEASE_NOTES_BEDROCK_MODEL_ID` or the Claude Sonnet 5.5 US geo inference profile (`us.anthropic.claude-sonnet-5-5`, medium effort, no sampling parameters) by default. A Bedrock system instruction treats the tagged release context as untrusted data and rejects instructions embedded in pull requests, commits, or filenames. Frontend PR discovery follows only first-parent mainline commits between production SHAs, while contributor enrichment still loads every commit author and committer from each selected PR. Backend and Frontend notes resolve configured GitHub contributors to 6529 profile mentions and render deterministic repository-specific headings and service links. Backend headings include every distinct grouped workflow run number as a link, ordered by run number. Genuine large releases are published in resumable groups of at most 20 PRs, with a distinct deterministic metadata id for every part. Desktop notes are requested only by the production `Publish` flow after its S3 download pages exist. They retain the Core first-parent change history so imported Frontend history is not summarized twice and resolve the exact Frontend release-note drop from the renderer-source SHA. New release drops carry repository, SHA, run, and deployment metadata; historical Frontend notes are matched only when their content contains the exact full commit URL. Desktop output has a deterministic heading, Frontend release link, and platform download links around compact model-generated user-facing bullets, with no PR or contributor lines.

Deploy `dbMigrationsLoop` first so TypeORM creates the durable release-note tables, including `release_note_recovery_jobs`, then deploy `releaseNotesGenerationLoop`, which depends on those tables. No new IAM policy or EventBridge rule is required; the existing queue policy already permits the worker to send retry messages.

Desktop notes publish to the public Releases wave `CI_RELEASES_WAVE_ID`. Backend and Frontend deploy notes publish to the production deploy feed `CI_PIPELINES_PROD_WAVE_ID` ("Deploys · Production"); receipt lookups also check `CI_RELEASES_WAVE_ID`, where those notes were published before the split, and Desktop notes link the Frontend note from whichever of the two waves holds it. All notes post as the profile configured by `CI_PIPELINES_BOT_PROFILE_ID`. Before each Backend or Frontend part is posted, its summarized pull requests are upserted into `release_digest_entries` for the daily digest; regenerated parts refresh their text but never release an entry a digest already claimed. Each published drop or multi-part batch carries a deterministic release-note metadata id. The worker reconciles those drop receipts with `next_part`, so a crash after drop creation but before the publication progress update still resumes without duplicating the part. Redis is required; PR-scoped group, publish-request, and dedupe state is retained for 7 days. The deterministic metadata on published drops remains the durable PR-scoped publication receipt, while MySQL is the durable publication and stream authority for non-PR releases. The processing lock lasts four minutes, shorter than the five-minute SQS visibility timeout, uses an owner token for release, and lock contention fails the invocation so SQS retains the message. Before starting another part, the worker leaves a 45-second Lambda budget and retries cleanly instead of relying on the three-minute hard timeout. A failed Desktop queue handoff immediately posts a normal production CI failure with the shared 🚨 heading and `@devs6529` mention. Deterministic queued failures post that same class of alert to `CI_PIPELINES_PROD_WAVE_ID`, report to Sentry, and stop retrying once the alert succeeds. For legacy requests outside durable per-run recovery, transient Desktop failures retain three SQS retries and post the terminal alert on attempt four; an alert-delivery failure uses the fifth receive to fail closed into the DLQ. Transient Backend and Frontend failures use four SQS retries, post the terminal production alert on attempt five, and then move to the DLQ. Malformed messages and GitHub run-metadata mismatches that cannot supply trusted run metadata are reported to Sentry and drained without attempting a CI alert.

`releaseDigestLoop` publishes one daily digest to `CI_RELEASES_WAVE_ID` at 23:30 UTC (before the 00:00 UTC Daily Post), as the CI bot profile. A scheduled run uses its EventBridge event time as the cutoff and its UTC date as the digest key, so retries repeat the same digest. In one transaction it creates the `release_digests` row for that key and claims every unclaimed `release_digest_entries` row deployed up to the cutoff (at most 200); an existing row for the key is reused, and no row is created when nothing is waiting. Before claiming, it finishes any earlier digest left `PENDING`. Generation calls Bedrock with `RELEASE_DIGEST_BEDROCK_MODEL_ID` or Claude Sonnet 5.5 by default, using schema-constrained JSON and the plain-language style in `src/release-notes/release-digest.prompt.ts`; code renders the heading, counts, sections, contributor credits and the link to the deploy feed. Model output may only reference supplied entry ids, and any entry the model omits is counted as behind-the-scenes work. After two failed generations it posts a plain one-line-per-change fallback. The drop carries `release_digest_id` metadata as its durable receipt, so a crash between posting and marking the digest published reconciles without a second post. Manual invocations accept `digest_key` (`YYYY-MM-DD` with an optional suffix) and `dry_run: true`, which returns the rendered text without claiming or posting. The function deploys only to production; deploy `dbMigrationsLoop` before `releaseNotesGenerationLoop` and `releaseDigestLoop` so the digest tables exist.

Wave Score refreshes use a hybrid DB-backed/SQS pattern. Request-path mutations write `wave_score_refresh_requests` rows inside the same primary-DB transaction as the drop, rating, or subscription change, then publish a small wakeup message to `wave-score-refresh-dirty.fifo` after commit. `waveScoreRefreshLoop` drains dirty rows from the write pool, recalculates scores, and deletes a row only if its selected `(wave_id, dirty_at)` version still matches, so a wave dirtied again during processing remains queued. A one-minute EventBridge fallback invokes the same dirty drain in case enqueueing fails after the transaction commits.

Scoring aggregates drop counts, latest timestamps, and recent counts by wave and
author before joining current identity levels. The same author totals supply
the concentration penalty, avoiding a second history scan. The covering index
`drops(wave_id, author_id, created_at)` is declared on `DropEntity` and installed
only through the online index helper in `dbMigrationsLoop`. An index optimizer
hint selects this covering history scan when the index exists; MySQL ignores
the hint when it is unavailable. Its explicit
`wave-score-input-index` scope applies this additive index without general schema
synchronization or unrelated maintenance. Score formulas, response fields, and
refresh frequency remain unchanged.

Wave drop metric repairs use the same DB-backed/SQS pattern. Drop deletes apply a bounded in-transaction counter decrement, write `wave_drop_metrics_refresh_requests`, and publish to `wave-drop-metrics-refresh-dirty.fifo` after commit. `waveDropMetricsRefreshLoop` drains from the write pool and runs the full wave/dropper metric reconciliation outside the API path, with an EventBridge fallback for missed wakeups.

Help6529 Credits are removed, and drop creation no longer writes `help_bot_daily_activity_credit_requests` rows or sends wakeups to `help-bot-daily-activity-credits.fifo`. `helpBotDailyActivityCreditLoop` only completes requests left from before, without granting anything. A one-minute EventBridge rule still wakes the queue, the worker still records retries and parks a row it cannot complete as `DEAD` (with its log metric alarm), and completed rows are deleted after 30 days. The queue, its DLQ, the EventBridge rule and the Lambda are to be removed in a later change. The `help_bot_daily_activity_credit_requests` and `help_bot_credit_events` tables stay as history.

Upcoming automatic subscription quantities are synchronized in the same primary
DB transaction as incremental consolidated owner balances. Full resets commit
their balance replacement first, then reconcile subscription rows in pages of
500, each in a separate primary DB transaction with post-commit cache eviction.
This bounds subscription reads and locks without extending the balance-replacement
transaction across the whole subscription population. A failed reconciliation page
rolls back and fails the reset invocation; already committed pages remain valid.
Rerunning the reset safely reconciles the remaining rows. Only subscribed
Meme rows marked `automatic_subscription`, with both Automatic and All eligible
mode enabled, receive the normalized current-season eligibility count. Guarded
updates recheck those flags at write time and preserve subscription-priority
timestamps; manual quantities and finalized allocation tables are untouched.
Mode and edition-preference changes invoke the same sync within their API/top-up
transaction. The owner-balance and top-up writers invalidate upcoming subscription
caches after commit; API settings writes retain their existing cache invalidation.
Balance persistence also evicts eligibility responses for all affected keys,
including manual subscriptions whose saved quantities do not change. Full resets
also capture previously persisted keys before deleting balances, covering keys
absent from both replacement rows and the deletion delta. They evict these
responses after balance commit and before paged reconciliation, so
a failed later quantity page cannot prevent eviction of committed eligibility.
After successful reset reconciliation, the demonstrated-intent coverage refresh
also includes removed keys so their projected eligibility is recomputed.

Subscription cache invalidation records post-commit batches in
`subscription_cache_invalidations` before attempting Redis. Each attempt scans
subscription response keys once, deletes matching keys individually with bounded
concurrency, and owns a separate Redis connection that closes at the 1.5-second
deadline. Fully processed SCAN pages are checkpointed using the exact Redis cursor;
continuations are immediately eligible for the next drain and resume there, while
partially deleted pages are replayed. A healthy
continuation does not increment failure counts or emit an error alert. Failed
batches remain durable and are drained by `ownersBalancesLoop` on every invocation,
including empty balance deltas. Requests with different cursors or retry histories
are processed separately so a repeatedly failing request does not escalate a fresh
one. Malformed requests are parked with a terminal diagnostic for operator repair;
they are excluded from subsequent drains. A failed parking write is reported but
does not block healthy requests. Checkpoint and acknowledgement write failures
emit separate bookkeeping diagnostics, preserve existing retry rows, and do not
increment Redis failure counts.
The first two known timeout/network failures are reported with pending recovery;
unclassified and later failures require investigation while retries continue.
Missing Redis configuration retains work and reports failure; explicit
`FORCE_AVOID_REDIS=true` skips eviction visibly and acknowledges the requests.

`ownersBalancesLoop/serverless.yaml` already enforces reserved concurrency one,
serializing the retry drain. Each writer attempts its newly recorded requests
immediately; their initial retry eligibility is delayed by 60 seconds. The owners
loop opts into transient Redis connection diagnostics at cold-start initialization;
its error listener and counter remain installed on the warm shared client. The
first two known connection errors before readiness are amber, readiness resets the
counter, and unknown or repeated errors remain red. Other services retain their
existing connection-alert behavior. Successful attempts delete only their captured
request IDs, preserving concurrent writes. Bookkeeping failures cannot roll back
committed balances; existing response TTLs remain a fallback, including the small
post-commit gap before recording a request.

The rollout order is mandatory: `dbMigrationsLoop` with full schema sync first,
then `ownersBalancesLoop`, `subscriptionsTopUpLoop`, and `api`. The new entity is
exported in the full TypeORM entity registry; the deploy workflow invokes the
migration Lambda with `schema_scope=full` to create the table and its fields. The
service catalog declares schema sync as an owners-loop dependency. Skipping that
step causes retry reads/writes to fail and emit red bookkeeping diagnostics;
balance processing continues, but durable invalidation recovery is unavailable.

Subscription coverage uses a DB-backed scheduled reconciliation pattern without
a cross-service dirty-event queue. Top-up, redemption, subscription
preference/selection, daily finalization, and consolidated eligibility writes
make a best-effort upsert into `subscription_coverage_refresh_requests`; this
bookkeeping never runs forecasts or creates notifications in those critical
paths. Notification delivery still uses the existing post-commit SQS-backed
push pipeline.
`subscriptionCoverageReconciliationLoop` is a separate Lambda function in the
existing allowlisted `subscriptionsDaily` Serverless stack. Deploying that unit
updates both handlers and verifies both Lambda versions; its service-catalog
dependencies place the stack after schema, API, push, top-up, transaction, and
owner-balance prerequisites. The function drains versioned dirty rows every
minute and performs an hourly bounded full sweep to cover projected calendar
changes, clock boundaries, and missed dirty writes. It reads subscription
balances as decimal strings, derives demonstrated intent only from normalized
balance, mode, top-up, intended-subscription, final-subscription, and redeemed
rows, and uses a coverage-specific eligibility read where zero is meaningful.
The shared schedule provider calculates a bounded future horizon from the bundled,
versioned Memes calendar. Mint dates use Europe/Athens timezone rules including
DST; only strictly future drops enter the forecast. The in-memory cache expires
at the earlier of its TTL or the first projected mint start, so a cached drop
cannot remain upcoming after opening. The horizon remains projected and bounded,
and mint start is never an operational top-up deadline. Calendar HTTP host,
environment, timeout and failure-cache settings are no longer used. The horizon
and successful cache TTL settings remain supported.

Alert transitions are serialized through a row lock in
`subscription_coverage_alert_states`. The current alert state and actorless
identity-notification row are advanced in one transaction, and push IDs are
enqueued only after commit. Missing alert state is baselined without sending by
default; neutral/recovered states clear notification eligibility, and unchanged
material risk state deduplicates retries and skips unnecessary row writes.
Notifications are routed only
when a consolidation key joins to exactly one canonical profile. The
reconciliation Lambda has reserved concurrency one, isolates per-key failures,
and logs aggregate status/notification counts without addresses, consolidation
keys, or balances.

Normal rollout persists alert baselines and enables future transition
notifications and eligible pushes. The no-blast guarantee comes from suppressing
every missing-state first observation; initial critical alerts remain disabled
unless `SUBSCRIPTION_COVERAGE_NOTIFY_INITIAL_CRITICAL=true`.
`FEATURE_SUBSCRIPTION_COVERAGE_NOTIFICATIONS=false` and
`SUBSCRIPTION_COVERAGE_PUSH_ENABLED=false` are independent kill switches.
`SUBSCRIPTION_COVERAGE_DRY_RUN=true` performs aggregate evaluation without
changing alert or dirty state, while
`SUBSCRIPTION_COVERAGE_BASELINE_ONLY=true` persists state but emits nothing.
No request cache is used for the coverage read boundary, so a confirmed top-up
or redemption can be reflected immediately.

TDH persistence in `delegationsLoop` and `tdhLoop` synchronizes profile primary
wallets in the same transaction as identity consolidation and metrics. It first
reads bounded pages of address differences without locking profiles, then updates
changed profiles through point lookups on the stable profile-ID index. This avoids
retaining locks on unchanged profiles
through the metrics recalculation, so ordinary posting can still acquire its
moderation profile lock. Changed profiles remain protected by the consolidation
transaction and roll back with it.
Discovery uses the consolidation transaction's consistent read after its identity
writes are complete. Each point update rechecks current identity/address values.
Other primary-address changes use `IdentitiesDb.updatePrimaryAddress` to update
both identity and profile rows in one transaction; the sync does not chase changes
committed after its read snapshot.

`delegationsLoop` also supports the explicit maintenance payload in staging and production
`{"action":"reconsolidate","wallets":["<Ethereum address>"]}`. It expands
requested seeds through old persisted and current confirmed groups, runs the
same partial reconsolidation pipeline as the identity mirror's re-keying, then
updates affected primary addresses. It runs none of a scheduled run's steps.
Scheduled runs remain unchanged; there is no persistent action flag or new
public API. From identity switch-on the action
is refused, whatever the identity mirror's flag says: it writes nothing and
returns `status=refused` with a `reason`, because primary addresses then come
from the 6529 chain. After switch-on there is no manual way to rebuild a
wallet's consolidated TDH, owners or balances. See
[on-demand reconsolidation](delegations-reconsolidation.md) for validation,
completion semantics and AWS IAM invocation permissions. This action does not
depend on mutable Sentry environment labels, including when AWS reuses a runtime
that has already loaded regional secrets.

An invocation that reconsolidated (by re-keying or by this action), or that
resumed an identities sync (the nightly full walk among them), ends with a full
garbage collection (`heap-release.ts`; `NODE_OPTIONS=--expose-gc` in its
`serverless.yaml`), logged as `[GC AFTER RECONSOLIDATION]` or
`[GC AFTER IDENTITIES SYNC]`; a failure there is only logged. Lambda freezes a
warm sandbox between invocations, so V8 gets no idle time to collect a run's
garbage, and the next run would allocate on top of it: without the collection,
the instance's Max Memory Used creeps up run after run. Other invocations skip
it.

### xTDH retirement

xTDH is retired (December 2026). Nothing recalculates xTDH: the identities
sync no longer queues a recalculation after a partial TDH write. The xTDH
columns, grants and stats stay at the last run, and five read endpoints
(`/xtdh/stats/{identity}`, `/xtdh/grants`, `/xtdh/grants/{id}`,
`/xtdh/collections`, `/xtdh/tokens`) keep serving them. They are what the
web app's xTDH record download, its Collected tab and its group criteria
still read. Every xTDH operation is marked deprecated in the OpenAPI spec.
The four reads the web app no longer calls are retired (December 2026):
`GET /xtdh/stats`, `GET /xtdh/grants/{id}/tokens`,
`GET /xtdh/tokens/{contract}/{token}/contributors` and `GET /xtdh/grantees`
stay mounted and refuse every request with 423 and code `XTDH_DISABLED`,
before authentication, the answer grant writes get. The code behind them is
still in place. Vote credit in `XTDH` and `TDH_PLUS_XTDH`
waves is the voter's TDH alone, the same as a `TDH` wave. That holds in the
API's vote range and budgets, the WebSocket credit-left lookup, competition
credit reconciliation and TDH overvote revocation; votes above it are reduced
the usual way (`CREDIT_OVERSPENT`). Rater credit and levels already used TDH alone
since the identity switch-on. Grants can no longer be created or changed:
`POST /xtdh/grants` and `POST /xtdh/grants/{id}` refuse every request with 423
and code `XTDH_DISABLED`, before authentication, the status identity writes get
now that identities live on the chain. Nothing behind those two routes
remains: the grant create and update code, its request validation and grant
limits are removed (December 2026). Grants still pending stay pending.

The two xTDH Lambdas are removed. `xTdhLoop` recalculated the xTDH universe
and stats from the `xtdh-start.fifo` queue, and `xTdhGrantsReviewerLoop`
reviewed pending grants. Their code and deploy catalog entries are gone. Their
stacks (`xTdhLoop-{env}`, `xTdhGrantsReviewerLoop-{env}`, which also hold
`xtdh-start.fifo` and `xtdh-dead-letter.fifo`) are deleted by hand in each
environment once the removal reaches that environment's branch (December 2026).
The xTDH tables and data remain.

The two external collection indexers are removed as well.
`externalCollectionSnapshottingLoop` snapshotted the ownership of each
collection a grant targets, and `externalCollectionLiveTailingLoop` followed
its transfers every minute. Only grant creation added a collection to index,
and it is refused. Their code and deploy catalog entries are gone, and their
stacks (`externalCollectionSnapshottingLoop-{env}`,
`externalCollectionLiveTailingLoop-{env}`) are deleted by hand in each
environment once the removal reaches that environment's branch (December
2026).

In each environment, the order is:

1. Disable both stacks' EventBridge schedule rules and let any running
   invocation finish (the function timeout is 900 seconds).
2. Empty each stack's Serverless deployment bucket and delete both stacks with
   administrator credentials, not the GitHub deploy role. Check that the
   functions, schedule rules, log groups, alarms and buckets are gone.
3. Only then deploy the operational monitoring templates, which no longer
   watch these Lambdas, and install the trimmed production deploy-role
   policies, which no longer cover their stacks.

The `external_indexed_*` tables keep their data, so external ownership is
frozen at the last indexed state. Group rules that use
`is_beneficiary_of_grant_id` and the xTDH read endpoints still read those
tables, so they count the holders as last indexed; which identity a wallet
belongs to still follows live consolidation. A collection still waiting for
or in the middle of its snapshot keeps that status, and its owner rows may be
incomplete. Group rules count only `GRANTED` grants, and a grant became
`GRANTED` only after its collection's snapshot completed and live tailing
began, so such collections affect no group.

New groups, including inline curation groups, can set TDH thresholds only.
The API rejects xTDH and combined thresholds and grant requirements with 400.
Without thresholds, it stores TDH even if an older client sends `BOTH`.
Existing groups keep their original rules for membership and visibility.
Previews still evaluate those rules so owners can check existing criteria.

## 6529 Help Bot Flow

The V1 6529 Help Bot is intentionally bounded and fast. Drop creation remains the synchronous user write. After a drop is created, the API checks for an explicit `@help6529` mention or a direct reply to a prior bot-authored reply. When matched, it inserts one `help_bot_interactions` row keyed by `trigger_drop_id`, stores `target_drop_id` for the drop that should receive reactions/replies, reacts with the bot's seen marker, and sends `{ interaction_id }` to `help-bot-replies`.

Asking the bot is free. It grants, charges and refunds no credits and gives no REP, and drop creation writes no daily-activity request.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 44, "curve": "basis"}} }%%
flowchart TD
  UserDrop["user creates drop"] --> DropRoute["seizeAPI drop route"]
  DropRoute --> InteractionRow["help_bot_interactions"]
  DropRoute --> SeenReaction["bot reaction: seen"]
  DropRoute --> HelpBotSqs["SQS: help-bot-replies"]
  HelpBotSqs --> HelpBotWorker["helpBotReplyLoop"]
  HelpBotWorker --> FrontendIndex["cached frontend /help-index.json"]
  HelpBotWorker --> StreamReviewIndex["frontend Stream review index"]
  StreamReviewIndex --> StreamKnowledge["validated catalog + selected evidence shards"]
  HelpBotWorker --> SharedCalendar["bundled shared Memes calendar"]
  HelpBotWorker --> PublicData["validated public DB query"]
  HelpBotWorker -. optional .-> Bedrock["Bedrock renderer"]
  HelpBotWorker --> BotReply["bot reply drop"]
  HelpBotWorker --> FinalReaction["bot reaction: success or warning"]
```

Important details:

- The bot handle is hardcoded as `@help6529`; runtime resolves that handle to the current bot profile id before posting replies or reactions.
- Creating the `help6529` profile activates runtime behavior; if that handle cannot be resolved, the bot no-ops.
- The API enqueues reply jobs by the hardcoded SQS queue name `help-bot-replies`; no queue URL environment variable is required.
- The bot skips restricted-visibility waves and direct-message waves before reading parent context, creating an interaction row, queueing work, or calling Bedrock.
- The API suppresses per-user help-bot spam before queueing: after more than 5 triggers in 60 seconds by the same author, it records the interaction as `SPAM_SUPPRESSED`, reacts `⛔️` to the triggering drop, and does not post a reply.
- If a user replies to someone else's question with only `@help6529` in a public wave, the bot fetches the parent drop through the caller's normal visibility checks, uses the parent drop text as the question, and targets the parent drop for reactions and the reply.
- V1 retrieval uses the environment-matching frontend-published `/help-index.json` artifact for product knowledge: staging backend reads `https://staging.6529.io/help-index.json`, and production backend reads `https://6529.io/help-index.json`. The worker retrieves a bounded set of top matches and uses the primary record plus related facts as the answer context.
- Desktop Core support uses the same frontend index before public-data planning: local-node questions use concise `desktop-core` replies and corpus-owned follow-up stages; full procedures require an explicit depth request. Short corpus fallbacks preserve warnings and approved links are appended in a footer. The bot cannot inspect local state or perform repairs; generic website and mobile questions retain normal routing. See `specs/6529-help-bot-runtime.md` for the knowledge and fallback contract.
- Stream questions take a dedicated path before generic FAQ matching. The worker discovers the active corpus from `/review-data/6529-stream/index.json`, validates its version, pinned commit, reference identity, knowledge identity, catalog checksum, and selected shard checksums, then caches by version/checksum for the same bounded refresh interval. A missing, withdrawn, or invalid active corpus clears stale Stream state and falls back to the concise generic Help index record.
- Stream lookup combines exact names, signatures, selectors, topics, definition names, and source paths with weighted lexical retrieval over editorial, technical, readiness, risk, and release metadata. Bedrock receives only 4–10 deduplicated evidence records within an explicit character budget; full catalogs, shards, and raw source files are never prompt context.
- Stream prompts treat structured declaration facts as authoritative, preserve protocol/script/test classifications, keep implementation/proposal/audit/deployment states distinct, and require ambiguity disclosure for unresolved overloads. Direct replies can retain Stream scope when the previous bot answer identifies the Stream review.
- Meme Card drop timing uses the bundled shared Memes calendar for next/current/specific-mint lookups. The same pure queries back the frontend calendar API; no calendar HTTP request is made. Site URLs are used only for answer links. Invalid calendar inputs follow the existing failure path.
- V1 also has a bounded public-data query-intent mode for aggregate backend data questions.
- Bedrock selects a semantic public-data plan from a hardcoded catalog; Bedrock output never contains executable SQL, table names, columns, joins, or expressions.
- The backend public-data compiler validates the selected entity, operation, metric, numeric filters, and limit, then emits parameterized SQL through the shared `SqlExecutor` with the read pool forced, hard row limits, and a MySQL execution-time hint injected by backend code.
- Help index fetches use a short timeout; a cold load failure produces the technical-failure reply instead of a no-reliable-source answer.
- Bedrock rendering uses `HELP_BOT_BEDROCK_TIMEOUT_MS`, defaulting to 10 seconds, and the shared Claude Sonnet 5.5 US geo inference profile default `us.anthropic.claude-sonnet-5-5` at low effort, with per-service env overrides loaded at Lambda startup; if rendering fails or times out, the worker falls back to deterministic wording when a reliable frontend record or public DB row exists.
- If no reliable record exists for an in-scope product question, the worker posts `I don't have enough knowledge to help you here.`, appends the global `@devs6529` mention, and changes the bot reaction to warning. The global audience is resolved from `DEVS_6529_MENTION_PROFILE_IDS` and filtered by Wave visibility.
- Obvious impossible grants, prompt-injection attempts, and private-data pokes return a short bounded no-tech-team reply instead of escalating to the no-reliable-source path.
- If a technical failure prevents answering, the worker posts the technical-failure reply and changes the bot reaction to warning.

## Drops -> Minting Claim Queue Flows

This is the concrete path where a winning drop becomes a minting claim. It is also representative of how this codebase uses SQS: synchronous code commits the durable state change first, then publishes a small message to a purpose-built queue, and the worker re-reads the full entity from MySQL before doing expensive or external work.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 44, "curve": "basis"}} }%%
flowchart TD
  WaveDecision["waveDecisionExecutionLoop"] --> DecisionTx["commit winning drop decision"]
  DecisionTx --> ClaimBuildPublisher["enqueueClaimBuild(drop_id)"]
  ClaimBuildPublisher --> ClaimsBuilderSqs["SQS: claims-builder"]
  ClaimsBuilderSqs --> ClaimsBuilder["claimsBuilder"]
  ClaimsBuilder --> MintingClaimsService["create minting claim if missing"]
  MintingClaimsService --> MintingClaimsTable["minting claim tables"]

  MintingClaimsTable -. "admin media upload path" .-> AdminClient["Distribution admin client"]
  AdminClient --> UploadEndpoint["seizeAPI upload endpoint"]
  UploadEndpoint --> UploadLock["lock claim row"]
  UploadLock --> MediaPublisher["enqueueClaimMediaArweaveUpload"]
  MediaPublisher --> MediaSqs["SQS: claims-media-arweave-upload"]
  MediaSqs --> MediaUploader["claimsMediaArweaveUploader"]
  MediaUploader --> FetchClaim["fetch claim"]
  FetchClaim --> ArweaveUpload["upload to Arweave"]
  ArweaveUpload --> UpdateClaim["store Arweave tx ids"]
  UpdateClaim --> PriorityAlert["priority alert on failure path"]
```

Important details:

- Minting-claim action tracking accepts authenticated `CLAIMS_ADMIN_WALLETS`
  or the mainnet Memes creator's owner/on-chain admins. Each non-configured
  caller is checked with `isAdmin(wallet)` on the fixed Memes creator contract
  using the existing mainnet RPC provider. Approval results are not cached
  across requests. False results return 403; failed, malformed, wrong-network,
  or timed-out reads return 503 without reading or mutating action state.
  Configured claims admins do not depend on RPC availability. Unsupported
  contracts remain rejected; Sepolia action tracking is not added. This changes
  only the `api` authorization boundary, not craft permissions, stored action
  shapes, contract authority, or any queue/worker. Deploy `api` before the
  matching frontend; no other Lambda or migration is needed for this change.
- `claims-builder` messages are produced by `waveDecisionExecutionLoop` after the wave decision has been committed. If enqueueing fails, the decision remains committed and a priority alert is sent.
- `claimsBuilder` consumes `{ drop_id }`, then calls the minting-claim service to create the missing claim from the winning drop.
- `claims-media-arweave-upload` messages are produced by the API only after the claim row is locked with `media_uploading=true`.
- If media upload enqueueing fails, the API tries to roll `media_uploading` back to `false`.
- Media inspection, claim creation, and MEMES publication readiness share media-detail validation: binary media needs positive bytes within the limit and a SHA-256 digest; images/video need positive dimensions, and video also needs positive duration and non-empty codecs. Inspection and publication share the same 250 MB (250,000,000 bytes) ceiling as Main Stage submission attachment.
- `claimsMediaArweaveUploader` consumes `{ contract, claim_id }`, re-fetches the claim and preserves existing external-link and completed-media reuse. Required uploads persist their original signed transaction and acknowledged chunk prefix before advancing. Redeliveries verify source bytes and resume the same transaction. Metadata bytes are frozen until the final receipt and `media_uploading=false` commit atomically. Controlled handoffs keep intent active and shorten message visibility; terminal errors and exhausted durable recovery budgets record failure and clear intent. The worker uses 8192 MB, SQS partial batch failures, and a 200-receive transport backstop independent of its ten-failure application budget.
- Claim building completes image and animation inspection and validates the computed results before inserting the claim row. Invalid results fail creation even if the inspector returned successfully. Inspection failures are alerted by `claimsBuilder` and retried by SQS; they do not create a row containing placeholder details. This is a media-only gate, not final publication readiness: editable draft fields can remain incomplete, and HTML retains its format-only details.
- GLB inspection validates the actual binary container (magic, version, declared length, aligned/bounded chunks, JSON asset version, and embedded BIN length/padding), rather than trusting the filename or MIME type. Publication repeats this check on fetched GLB bytes before animation upload or checkpoint reuse, including for older claims. This does not validate scene semantics or fetch/validate external dependencies. Spec-permitted unknown chunks and external references remain supported.
- Roll out this media contract downstream-first: `claimsMediaArweaveUploader`, then `claimsBuilder`, then `api`, then the matching frontend. This updates the consumers' ceiling and validation before producers admit larger media. There is no schema migration or automatic repair of old invalid claims.

## Deployment Model

Repository package execution has a single command boundary. Developers,
agents, CI, release preflight, and generated deployment workflows invoke the
repo-local `6529` wrapper instead of npm, npx, or Corepack directly. The
wrapper resolves the npm version pinned by the current package through
Corepack, marks authorized child processes, and keeps root, API, and
independently packaged Lambda installs on their own committed lockfiles. PATH
shims reject direct package-manager commands, while a lifecycle guard in every
package manifest also rejects installs and package scripts that bypass those
shims. Bootstrap or `direnv` exposes the command only inside this repository
tree; it does not alter the machine-wide npm installation. See
[`docs/package-commands.md`](package-commands.md) for the command contract.

Staging and production use ordinary Git merges and GitHub Actions. Backend
staging merges to `1a-staging`, followed by a `Deploy a service` dispatch for
each required service with `environment=staging`. Production merges to `main`
and uses the same workflow with `environment=prod`. Services deploy
sequentially in dependency order, with each run observed to completion before
the next dispatch. The service catalog records allowed environments and
default dependencies. The workflow's environment concurrency avoids overlapping
backend deployment runs; it does not create a cross-repository scheduler.

Drop Forge handler deployments select a dedicated deploy role through each
GitHub environment's `AWS_DROP_FORGE_DEPLOY_ROLE_ARN`. The role must be distinct
from the shared deploy role and belong to the same AWS account. The execution
roles are selected through versioned `serverless-config/{staging,prod}/drop-forge.js`.
Only the launch role can sign with the operational KMS key.
The separate Scheduler delivery role can publish only to the work queues/DLQs.
Role provisioning, scoped `iam:PassRole` and rollout are covered by the
maintained [setup guide](drop-forge-auto-launch-setup.md).

Backend deployment uses separate IAM roles through GitHub OIDC in the
`staging` and `production` GitHub environments, restricted to `1a-staging` and
`main` respectively. Each environment's `AWS_DEPLOY_ROLE_ARN` selects its role;
missing configuration stops the run. Both environments use temporary role
credentials without a static-key fallback. The scoped deployment policies and
infrastructure boundaries are documented in
[`ops/iam/backend-staging`](../ops/iam/backend-staging/README.md) and
[`ops/iam/backend-production`](../ops/iam/backend-production/README.md).

Frontend staging continues to deploy automatically on application/workflow
pushes to `1a-staging`; frontend production is dispatched through
`Web Deploy - PROD` on `main`. Both frontend deployment workflows include
automatic E2E validation. For coupled releases, complete backend dependencies
before merging and deploying dependent frontend changes. Workflows resolve the
source commit and verify artifact and runtime versions automatically.

For backend production, each service notification carries the merged PR and
canonical service group. Earlier services hold publication; the final
successful service supplies the publication signal. Internal operations may
explicitly opt out. The independent `releaseNotesGenerationLoop` remains
downstream of those notifications and writes/publishes the autonomous release
note. CI wave E2E replies correlate to the successful frontend deployment by
GitHub run ID.

See [Deployment](deployment.md) for the direct workflow process and
[CI Pipeline Alerts](ci-pipeline-alerts.md) for notification contracts.

Deployment is service-by-service through the generated GitHub Actions workflow. The workflow exposes `api` and each Lambda service as a deploy choice.

Most Lambdas deploy through each service's `serverless.yaml`. The API is packaged from `src/api-serverless` and deployed by direct AWS Lambda update commands as `seizeAPI`. `mediaResizerLoop` also has a direct Lambda update path. `nextgenMediaProxyInterceptor` deploys as a Lambda@Edge version and updates CloudFront associations through its shell script. `dropMediaIngestStorage` is a resources-only Serverless service that owns the shared private ingest bucket from the staging-region stack; it does not attach to the public media bucket or CloudFront.

Typical deployment order when schema or generated API contracts change:

1. `dbMigrationsLoop` if TypeORM entities changed, or if an explicit data/view migration was requested.
2. Producer Lambdas that start writing new fields or queue payloads.
3. Consumer Lambdas that read those new fields or consume those payloads.
4. `api` when routes, OpenAPI models, auth behavior, upload behavior, or user-facing responses changed.

For a documentation-only change, no Lambda redeploy is required.

## Drop Forge Automated Launch

This section describes the internal EMMA and launch execution architecture. Use
the maintained [setup guide](drop-forge-auto-launch-setup.md) for environment values,
IAM/KMS provisioning, deployment order and rollout, and the
[operations guide](drop-forge-auto-launch.md) for manual evidence and recovery.

| Component | Responsibility |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `api` | Authorize operator requests, persist revisioned jobs/launches and publish targeted SQS messages under the SQL lock |
| `memesDistributionHandler` | Consume `memes-distribution`; snapshot the clicking operator's EMMA inputs, process checkpoints and finalize persisted download lists |
| `dropForgeLaunchHandler` | Consume `drop-forge-launch`; reconcile manual/automatic work, execute due actions, track signed transactions and recover exceptional failures |
| EventBridge Scheduler | Deliver one-time phase, Research, verification and crash-watchdog messages to SQS |
| MySQL | Authoritative job checkpoints, exact allocation evidence, signed-intent/nonce reservations and reporting acknowledgements |
| Existing `transactionsLoop` | Complete creator transaction discovery, then record bounded finalized scan coverage, including empty blocks, for post-mint accounting |
| AWS KMS | Hold the operational private key and sign digests only for the dedicated launch role |

Four readiness schedules feed the Launch queue at 17:20, 18:28, 18:58 and
19:22 Athens time, independently of any launch plan. The consumer resolves the
claim through the shared mint calendar, reads Ethereum and completion evidence,
and records the checkpoint together with its signed Mint Watch post in the Ops
wave. The delivery ledger deduplicates queue retries.

`dropForgeLaunchHandler` and `memesDistributionHandler` consume dedicated SQS
queues and have default-disabled execution flags. API mutations
publish under their SQL lock before committing a dispatch revision; consumers retry
if the revision is not yet committed. This closes the commit-before-publish crash
gap. Launch installs independent, per-drop one-time Scheduler events for future
phase/Research groups before opening work. Each active invocation establishes a
two-minute one-time watchdog before processing and removes it on normal exit;
hard crashes leave it intact. Outstanding checkpoints/receipts/report backlogs queue
continuations before acknowledgement. The readiness schedules handle calendar
checks while execution is idle. One-time Scheduler events delete themselves after delivery;
stale deliveries check current pause/cancel/action state before any write. Queue
redelivery uses the existing SQL and signer locks. Each queue has a DLQ and alarm;
no uncertain nonce or mint allocation is reset during redrive. The API returns a
single PROCESS_ALL job for EMMA, immediately wakes preparation, and exposes
read-only completed list pages. The operator's Authorization header is encrypted
for its specific preparation job using a key derived from the existing JWT secret,
then cleared when upstream inputs commit or the job fails. Expired or denied
EMMA access pauses for authenticated resumption of the same job and checkpoints;
no preconfigured EMMA token is required. Preparation snapshots upstream phase inputs,
commits ordered phase checkpoints and finalizes. Craft Launch derives the fixed
mint calendar and arms execution immediately; Craft Update Claim queues a
metadata-only action without reopening completed allocations.
The launch stays active through Research, eligible one hour after the
final mint close (18:00 Europe/Athens the following day). Version 4 plans derive
the top-up from fresh on-chain total toward `min(310, frozen Craft edition)`,
verify the on-chain maximum, and reconcile manual Research evidence separately.
Research shares the launch handler, signer ledger, wave reports and completion
flags, with its own one-time scheduled wake. Optional artist payment shares its 18:00 eligibility group and the same transaction/recovery ledger.

The comparison uses a covered finalized block no more than five minutes behind
the finalized tip, so normal indexer cadence does not chase a moving block. Missing,
older or pre-close coverage defers execution. Recovery winners use the same
post-mint settlement gate before releasing their reservation.

A separate one-time **17:15 Europe/Athens** wake records a readonly preview once.
It reports expected Research quantity and optional artist payment without signing;
normal previews are untagged, while discrepancies alert once without recalculation.
All new reports use `DROP_FORGE_OPERATIONS_WAVE_ID`; the preexisting
`DEPLOYER_ANNOUNCEMENTS_WAVE_IDS` destinations are never used by this feature.

Research/payment share `drop-forge.supply.ts`: the configured RPC reads a finalized
post-close claim at an explicit canonical block hash; DB cumulative mints through
that block must agree and have completed scan coverage. The new
`transaction_scan_checkpoints` entity advances monotonically only after an explicit
bounded scan succeeds. Normal discovery and past data remain in place; explicit
backfills do not publish that coverage. The existing discovery service remains
mainnet-only and cannot publish coverage under a test-chain ID. Sepolia post-mint
exercises need isolated matching transaction data and coverage. The checkpoint assumes existing history
is complete rather than certifying or rewriting historical data. Subscription
redemptions are additionally scoped to indexed transactions at the payment cutoff.
Unsigned discrepancies retry after 1/5/15 minutes within the action window.
Pre-sign and pre-broadcast checks retain the quantity and exact signed intent.
Confirmed Research checks mint logs and resulting supply; payment checks its actual
recipient/value. A lagging DB retains the reservation until finalized settlement;
unexpected evidence blocks for recovery. Completion, reservation release and the
operations outbox remain atomic. The API returns optional evidence and retry times
for the Launch UI. No new Lambda or RPC provider is introduced for these checks.

```mermaid
flowchart LR
  EMMA[EMMA Process and Finalize] --> API[Operation APIs]
  Craft[Craft Launch / Update Claim] --> API
  Manual[Manual Launch wallet controls] --> API
  API --> DB[Launch, signer, evidence, preparation and job tables]
  API --> PrepQueue[Distribution SQS]
  API --> LaunchQueue[Launch SQS]
  PrepQueue --> Prep[memesDistributionHandler]
  LaunchQueue --> Worker[dropForgeLaunchHandler]
  Worker --> Scheduler[One-time phase / Research / recheck / watchdog schedules]
  Prep --> Scheduler
  Scheduler --> PrepQueue
  Scheduler --> LaunchQueue
  Prep --> DB
  Worker --> DB
  Worker --> KMS[AWS KMS secp256k1]
  Worker --> ReportKMS[AWS KMS Ed25519 report key]
  Prep --> ReportKMS
  Worker --> Chain[Creator and lazy claim contracts]
  Prep --> Wave[Author-signed reports in the operations wave]
  Worker --> Wave
  Wave -->|Failures only| Alerts[Configured Drop Forge alert profiles]
```

### Drop Forge scheduled groups

Craft Launch derives the standard plan from the configured Memes calendar.
The times below use `Europe/Athens`, including daylight saving time. Phase 1
and Phase 2 become eligible one minute after the preceding phase closes.
Public becomes eligible one second after Phase 2 closes. See `buildPhaseActions` in
[`drop-forge.plan.ts`](../src/drop-forge/drop-forge.plan.ts).

| Group                            | Eligible time                                                    | Actions                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Opening                          | Immediately after accepted Launch, before Phase 0 opens at 17:40 | Initialize, then general/artist/team and Phase 0 subscriber batches                                                                      |
| Phase 1                          | 18:21; Phase 1 opens at 18:30                                    | Update claim, then Phase 1 subscriber batches                                                                                            |
| Phase 2                          | 18:51; Phase 2 opens at 19:00                                    | Update claim, then Phase 2 and Public subscriber batches                                                                                 |
| Public                           | 19:20:01; public is scheduled from 19:20                         | Update claim after Phase 2 closes; actual public availability follows transaction inclusion                                              |
| Research and optional Pay Artist | 18:00 the next day, after public closes at 17:00                 | Research tops up toward `min(310, frozen Craft edition)`; artist payment independently sends the final 50% share to the designated payee |
| Metadata                         | Immediately after an accepted Craft Update Claim request         | Synchronize republished metadata while preserving active phase configuration and completed allocations                                   |

Eligibility does not guarantee block inclusion or finality. Admission budgets serial
transactions and confirmations. New submissions stop two minutes before the action's
deadline. Independent schedules keep later groups available after a readiness
failure. A signed or uncertain transaction holds the signer lock until reconciled.
Every action checks confirmed completion before sending work.

Launch messages carry an optional `queueHops` count of consecutive
worker-to-SQS deliveries. New requests and independent Scheduler events start at
zero. After eight direct rechecks the worker schedules the next check through
EventBridge, including for manual receipts and wallet funding. Fast receipt
polls (15 seconds or less) and phases due within a minute can use up to twelve
direct hops to preserve their cadence. Both paths stay below
[Lambda's recursive invocation threshold](https://docs.aws.amazon.com/lambda/latest/dg/invocation-recursion.html).
A verification handoff keeps the requested delay or allows 65 seconds for
scheduling, whichever is longer. Its schedule name uses the source SQS message
ID so redelivery can reuse a pending schedule even after a ledger update.
Phase and preview schedules retain their original group name and due time.
The worker awaits the handoff before acknowledging the current delivery.

Manual controls acquire a durable lease before prompting the wallet. Confirmed
transaction evidence carries the action category and credits exact remaining
allocations. Compatible initialize/update configuration is observed on chain;
ambiguous state blocks. Completion is mirrored into existing manual action flags.
Metadata updates retain current mint configuration and cannot replay airdrops.

The worker reserves an unsigned intent under a signer row lock, persists its
signed bytes and hash in another commit, and only then broadcasts. Pending
reports are rechecked at the final signature commit. Candidate selection filters
by the next unfinished action's due time and report acknowledgement before its
20-row limit, preventing future launches from starving due work. Fully missed launches stay available for manual reconciliation without occupying scheduled candidate slots. Pending
receipts reconcile across pause/cancel, with configurable confirmations. Exceptional administrator recovery tracks
same-nonce replacements and waits for finalized winning evidence; normal scheduling
does not replace transactions automatically. Each subsequent action checks the latest
confirmed canonical receipt, frozen source hash, claim configuration, creator-admin
permission, nonce availability, and gas budgets. Confirmation is distinct from a
scheduled mint window becoming active. Already-signed transactions cannot be
revoked or guaranteed to mine before a deadline.

Phase-scoped plans initialize and execute only Phase 0 allocations before its
window, then update and airdrop each later phase inside its own closed transition
gap. Gapless public subscriptions share the preceding Phase 2 transition, matching
the existing launch UI; the public update waits until Phase 2 closes. Updates
persist a minted-supply checkpoint so legitimate prior-phase mints do not block
later airdrops. Legacy flattened plans fail closed while outstanding receipts
remain reconcilable. Late confirmations credit completed work without reopening expired submission windows or stopping later groups.

EMMA phase results, subscription assignments, distribution rows and Merkle
proofs commit with replayable checkpoints under the preparation lock. The
PROCESS_ALL job snapshots upstream inputs once and processes each stage in a
separate invocation. Pending jobs block conflicting preparation/reset operations.
Finalization shares that lock and chunks normalized-row inserts. A savepoint
rolls back a failed stage before persisting the failure; invocation loss rolls
back the stage for SQS redelivery or its one-time watchdog. Legacy synchronous
endpoints retain their response shapes. Completed downloads are paginated reads
of persisted results.

Reporting drops and outbox acknowledgements share a DB transaction. Push
transport runs after commit. `@dropforgeops` resolves configured profile IDs
through existing visibility and notification rules. Both handlers create their own
reports in `DROP_FORGE_OPERATIONS_WAVE_ID`; failures tag the group, while successes
and detected-complete skips do not. Existing subscription alerts retain `@devs6529`
and their existing wave; those reporting consumers need no redeploy for these
automation alerts. Initial wave reporting is required before new launch signing;
receipt reconciliation continues separately.
See [configuration and recovery](drop-forge-auto-launch.md). The creator owner
still grants/revokes on-chain admins, and artist payments require the separate opt-in setting and configured payout cap.

Drop Forge launch scheduling groups actions by phase, with independent completed-state and readiness checks. Unsigned action failures and missed windows remain visible without blocking later groups; a persisted signed nonce remains reserved until reconciled. The Launch API exposes groups, attempt errors and observed skips, and each outcome is committed to the operations-wave outbox.

Environment boundaries are regional: staging uses `eu-west-1`, production uses
`us-east-1`, and each reads its own regional `prod/lambdas` runtime secret. Chain
selection is explicit and does not follow the deployment environment automatically.
The two Lambda execution roles and Scheduler delivery role are referenced in
`serverless-config/{staging,prod}/drop-forge.js`; handler stacks inject the Scheduler
settings, without feature-specific GitHub role variables. Only the launch role has
KMS signing authority; the distribution handler uses the clicking operator's
encrypted EMMA authorization, and the wave posting profile is configured separately
from the on-chain wallet. All execution flags default to disabled.

### Manual airdrop protection

Claim lists and details derive the airdrop policy from the mint schedule.
Starting with Meme 595, EMMA resolves `thememes.networkmuseum.6529.eth` on
Ethereum mainnet before the first background or manual preparation write and
records a one-copy allocation. An ENS failure rolls back that step and leaves
the claim available for retry. Phase processing and Launch use the saved
wallet. Reset Subscriptions removes the Museum allocation before launch so
another preparation can resolve the current wallet. The Launch API checks
operator access and reads the saved allocation for that card.

The manual endpoint reserves each batch in `drop_forge_airdrops` before the
wallet opens. Reservations belong to a chain, creator, claim and operator.
Conflicts compare recipients within the same category, so a Museum wallet can
also receive its subscription. The launch worker and API serialize decisions
under the same signer lock. Manual-only claims need no Launch plan or KMS key.
Status checks read a snapshot first. They take the lock and read again when
a submitted transaction needs verification or Launch is missing its proof.

The API commits a submitted hash before trying to update Launch. A reload or
the launch worker can recover that evidence. Receipt checks include the
sending wallet, proxy, claim, exact recipients and quantities, canonical block,
confirmation depth and mint events. Verified deliveries remain protected.
The submitting operator can recover a missing hash. A pasted hash must match
the reservation before the API records it. For replacements, the API compares
the wallet, chain and nonce with the original submission. A speed-up must
also match the original destination, value and calldata. The original stays
reserved until a transaction wins and reaches the confirmation threshold.

A rejected wallet request with unchanged nonce, a verified cancellation or
a verified revert frees the batch. If a wallet prompt was closed without a
submission, the owner can explicitly release the reservation after the API
checks wallet activity and pending Launch transactions. Unknown outcomes
stay reserved. There is no automatic timeout.

### Drop Forge exceptional transaction recovery

The existing Launch API queues revision-checked administrator recovery requests.
`dropForgeLaunchHandler` tracks same-nonce original, speed-up and cancellation attempts,
signs with AWS KMS and waits for canonical finalized evidence. Winning ERC-1155
mint events reconcile exact recipient allocations; receipt-block supply, action
outcome, completion flags, signer reservation release and wave outbox commit
atomically. A recovery-only flag permits this path while normal scheduling remains
disabled. Signed bytes stay server-side. Reviewed fresh-nonce delivery requires
proven prior nonce settlement; unknown evidence blocks further wallet use.

### Launch settings and funding boundary

The `drop_forge_settings` row is scoped by chain and creator. Automatic launch
and automatic artist payment default Off. The per-payout cap is nullable and
stored in wei. API changes use an optimistic revision and row lock. The creator
owner and configured claims admins can edit these settings. The launch worker
checks the same row while reserving, committing a signature and submitting the
transaction. Turning Automatic launch Off retains scheduled skip reporting and
signed-receipt tracking. Re-enabling wakes eligible active claims.

Distribution administrators choose manual or background preparation in EMMA.
The claim preparation lock records the first successful manual phase write or
finalization, or saves background mode with job creation. The distribution
handler runs queued checkpoints from the durable job. Reset Subscriptions clears
subscriber results and retires previous jobs under the same preparation lock.
A reset encountering an active worker step can be retried once that step exits.

EMMA saves a GitHub publication receipt per contract and card when GitHub
accepts the branch update. The receipt hashes the ordered photo URLs used for
the published PDF. The distribution overview compares those URLs with the
current photo list so operators can see when to republish manually. The API
reserves a publication revision after reading the GitHub parent ref, then saves
the receipt only after the fast-forward update succeeds. The revision prevents
a delayed write from replacing a newer receipt. If saving fails after GitHub has
accepted the update, the operator can retry the publish. Publishing and replacing
photos invalidate the cached overview. Existing publications receive a receipt
on their next successful manual publish.

The `PAY_ARTIST` action stores the exact wei amount and designated payee in the
existing launch ledger. Fresh paid-mint/subscription accounting must match confirmed
indexed supply before reservation, and the positive payout cap is independent of
gas caps. Manual payment hashes are claim-bound evidence; a completion checkbox
alone blocks automatic payment. Same-nonce speed-up retains recipient/value;
cancellation uses zero value. Successful canonical settlement mirrors `PAY_ARTIST`.

All authorized Drop Forge users can view the configured wallet and fund it. Top Up
ETH is signed by their connected wallet, not KMS. The API verifies sender, network,
destination and value, then persists a `drop_forge_funding` intent keyed by sending
wallet/nonce and queues it to the existing launch handler. Replacement hashes remain
on that intent; canonical receipt evidence chooses the winner. Its wave report and
acknowledgement commit atomically. ENS is optional display data, forward-checked
against the pinned address. Funding never grants settings or on-chain admin rights.

## Architecture Notes

### End-to-end encrypted messaging (D109)

The API serves 43 generated `x-6529-router` routes under `/e2ee/...`
(handlers in `src/api-serverless/src/e2ee/`, database and pure helpers in
`src/e2ee/`). They are on only when `E2EE_DMS_ENABLED` is `true`, or when it is
unset and `NODE_ENV` is `local` or `development`; otherwise they return 404
`E2EE_DISABLED`. Clients run MLS; the backend verifies wallet-signed device
grants (EIP-712, EIP-1271 on mainnet), stores wrapped ciphertext, and orders
key changes: per-group transactions lock the `e2ee_groups` row first, entries
must be signed by the stored epoch commit key, the first commit per epoch
wins (unique `e2ee_log (group_handle, commit_epoch)` and the
`e2ee_group_epochs` primary key back this up), and messages are accepted only
for the current epoch. Delivery rosters (`e2ee_group_roster`) bound what each
device can read by epoch window.

New tables, created by `dbMigrationsLoop` entity sync: `e2ee_devices`,
`e2ee_key_packages`, `e2ee_groups`, `e2ee_group_epochs`, `e2ee_group_roster`,
`e2ee_log`, `e2ee_welcomes`, `e2ee_welcome_deliveries`, `e2ee_blobs`,
`e2ee_blob_chunks`, `e2ee_reports`, `e2ee_report_access_log`,
`e2ee_push_throttle`, `e2ee_rate_counters`, `e2ee_pq_enrolments`,
`e2ee_pq_grants`, and for encrypted message-history
backups `e2ee_backups`, `e2ee_backup_chunks` and `e2ee_ciphertext_objects`
(the MySQL implementation of the `E2eeCiphertextStore` object-store interface,
which an S3 store can replace). Their SQL is a private query
family: statements and bound values never reach logs. Encrypted attachment
chunk bytes sit behind `E2eeBlobStore`: MySQL (`e2ee_blob_chunks.data`, the
default) or private S3 objects at `<E2EE_BLOB_S3_PREFIX>/<blob_id>/<index>`
(`E2EE_BLOB_STORE=s3`; SSE-S3, no ACL, no CDN, streamed through the API after
its membership checks). Each blob records its `storage` and exact S3
location and is only read or deleted there; sizes stay in MySQL for the
per-profile quotas (200 MiB per rolling 24 h, 1 GiB live), and pruning on
every upload deletes S3 objects before rows. Misconfigured storage
fails closed with 503 `E2EE_STORAGE_UNAVAILABLE`. The operator-only
`dbMigrationsLoop` scope `e2ee-blobs-to-s3` copies MySQL blobs to S3 with
read-back hash checks (dry run by default).
`E2EE_ATTACHMENTS_ENABLED=false` (on by default) is a kill switch that makes
the blob routes refuse before any database access. History backups
(`/e2ee/backup`, `/e2ee/backups/...`) store only client ciphertext per profile
(256 MiB quota) and have their own kill switch, `E2EE_BACKUPS_ENABLED=false`. Reports (severe-harm categories only) are read
only by content moderators (the content-moderation queue's check) and the
optional `E2EE_TRUST_AND_SAFETY_GROUP_ID` group through
`/e2ee/trust-and-safety/...`, with every read written to
`e2ee_report_access_log`, and are deleted after 180 days unless on hold. Rate limits are
DB-backed fixed windows, and retention runs opportunistically in the API
(no new Lambda). E2EE reads use the primary pool.

Post-quantum device approval (D258(b)) adds four routes
(`POST /e2ee/devices/{device_key}/pq-key`, `POST /e2ee/pq/enrolments`,
`POST /e2ee/pq/grants`, `GET /e2ee/profiles/{profile_id}/pq`) and the tables
`e2ee_pq_enrolments` and `e2ee_pq_grants`, plus three nullable approval-key
columns and a nullable effective revocation time on `e2ee_devices`.
The rebuild check retains all three tables as EXEMPT. The API requires
an active encrypted backup for new enrolments and verifies wallet signatures
(EIP-712, EIP-1271 on mainnet) and SLH-DSA-SHAKE-128s key grants with
`@noble/post-quantum` (pinned 0.7.1, ESM-only: bundled to CommonJS by
esbuild, and rewritten for Jest by `scripts/jest-esm-to-cjs.cjs`), stores only
grants valid under the chain, and reads the server verdict (`pq` on every
device record) without verifying signatures; revocations take the profile
lock first and land after the profile's latest grant, so stored grants stay
valid. Enrolment immediately requires approval for claims, roster additions
and repairs. Claims and roster writes lock target profiles and recheck
expiry before commit. The cutoff extends the requirement to unenrolled
profiles, except for their own roster repairs. The `/e2ee/me` and profile
proof reads each use a consistent snapshot. A first enrolment stays private
until an independent prior device or wallet signs its notice receipt, waits
48 hours, and signs a separate confirmation. The server checks the exact
proposal, primary, wallet membership history, backup generation and active
devices under the profile lock. Wallet-only reset is disabled. A daily
EMF census (`6529/E2EE` `PqEnrolledShare`) is claimed through
`e2ee_rate_counters` on the write path. See
[e2ee-messaging.md](./e2ee-messaging.md).

After commit, the API sends best-effort WebSocket hints to primary
connections (`E2EE_GROUP_EVENT`, `E2EE_WELCOME`, `E2EE_DEVICE_ADDED`,
`E2EE_DEVICE_REVOKED`, `E2EE_ROSTER_CHANGED`, `E2EE_PQ_CHANGED`; items inline
only up to 16 KiB)
and, throttled to one per (profile, group) per 60 s through
`e2ee_push_throttle`, enqueues `{ "type": "e2ee_wake", "profile_ids", "reason" }`
on the existing `firebase-push-notifications` queue. Separately, the API
writes an in-app `E2EE_MESSAGE` notification for eligible message recipients,
subject to their Direct messages notification preference. The row stores the
sender in `additional_identity_id` and the opaque chat handle and message
sequence in `additional_data`. It carries no message plaintext. Batch
insertion avoids creating a second push outbox event. The API sends
recipient-scoped invalidations, including to devices without local MLS keys.
Devices with the keys can render a local preview of the referenced message.
The push cooldown and delivery settings do not suppress inbox writes.
`pushNotificationsHandler` sends content-free FCM notifications
(`redirect: "e2ee"`, no sender, group or text) to registered devices whose
profiles have Direct messages notifications enabled. No AI or moderation
pipeline reads E2EE data. Deployment order:
`dbMigrationsLoop`, then `pushNotificationsHandler`, then `api`.

### Unencrypted DM retention (D146)

Unencrypted ("legacy") DMs are waves with `is_direct_message` whose chat
group is a DM group. From `LEGACY_DM_DELETION_CUTOFF` (default
2026-12-01T00:00Z, `src/legacy-dm/legacy-dm-retention.ts`) the API refuses
new drops in them and new DMs with `403 LEGACY_DM_CLOSED`. Their content is
then deleted, except conversations under a legal hold (the CLI's `execute`
requires `LEGACY_DM_HELD_WAVES` and never selects a held wave), by an
explicit operator CLI, not a Lambda:
`ops/scripts/legacy-dm-purge/cli.ts` (`plan` dry run, `execute`,
`media-plan`, `media-execute`) over the table inventory in
`src/legacy-dm/legacy-dm-purge.inventory.ts`, whose test fails when a new
table references drops or waves without being listed. Media bytes in the
images, ingest and attachments buckets are deleted from a write-ahead
manifest. Backups and the rest of the procedure:
[legacy-dm-deletion-runbook.md](./legacy-dm-deletion-runbook.md).
`dbDumpsDaily` dumps a reviewed allowlist of public chain tables
(`src/dbDumpsDaily/db-dumps-daily-tables.ts`).

From 11 December 2026 up to 14 December, the day xTDH ends, the daily dump
also writes every xTDH grant to
`db-dumps/<NODE_ENV>/xtdh-grants-<YYYY-MM-DD>.csv`
(`src/dbDumpsDaily/xtdh-grants-file.ts`), after the table dumps. The grant
columns are read live. The xTDH columns come from the xTDH stats in force,
normally the nightly run's, and `xtdh_stats_activated_at` says when those
stats were activated. When they weren't activated on the current UTC day,
the run throws and writes no file. A stats rebuild that starts before
midnight and is activated after it passes that check with the earlier
day's xTDH; that window is accepted for these four days. Nothing checks
that the stats are in force by 01:00 UTC. Each file's
`xtdh_stats_activated_at` column shows when they were activated, so that's
where to read it. Times are ISO UTC, apart from a time beyond Date's range,
which is written as its raw milliseconds, and an activation time that can't
be read, which is written as it is. When a grantor's profile is gone, the
file leaves `grantor_handle` and `grantor_primary_wallet` empty, where the
API shows the archived profile's last handle and wallet.

The schedule invokes the Lambda asynchronously, so a throw gets two more
tries a few minutes apart, and each try reruns the table dumps.

The 01:00 UTC daily dump remains scheduled. The separate grant retry
schedule has been retired. An explicit `{"job": "xtdhGrantsFile"}` event
still calls `retryXTdhGrantsFile` without running a table dump. Outside
11 to 14 December 2026 it logs a skip without calling the database or S3.
During that window it retries a missing grant file. It
sends a HEAD for the file's key first, and stops when the file is out. A
404 or a 403 both count as missing, since S3 answers 403 for a missing key
when the role can't list the bucket. The write is then conditional
(`If-None-Match: *`), so a file that's out is never replaced: S3 refuses
it with 412, and the retry stops. A 409, another write of the key under
way, throws, since that write can still fail, so the Lambda tries again a
few minutes later. When the stats in force still aren't today's, the
retry logs that it skipped and doesn't throw, so the Lambda doesn't try it
again. Any other failure throws. A day whose file neither the daily run
nor the last retry wrote has no file.

### Private artwork documentation archive

The dedicated processor also exposes closed IAM-only invocation actions for release
operators inside the VPC: the code-pinned Keys and Gates roster dry-run/import,
and an idempotent empty nonprogram smoke context for the existing `punk6529bot`
identity. Additional dry-run-first actions update only the five read permissions
of one existing program coordinator grant and upgrade only empty Keys contexts
to publication-only profile version 2. They use fixed program scope and audited
correlation replay protection, without creating grants or changing artist authority.
These actions use an isolated service feature policy, accept no arbitrary
SQL, roster or grants, and leave public API feature flags unchanged. Scheduled
events continue through the archival tick. See the closed event schemas in
[`artwork-documentation.md`](artwork-documentation.md#operator-access-inside-the-vpc).

Artwork documentation uses a dedicated authenticated API boundary under
`/artwork-documentation`, with private MySQL drafts and immutable confirmed
records. `artwork_documentation_works` keeps stable work identity, while separate
contexts pin profiles, artist-record revisions, module answers and disclosure
choices. Context row locks guard all content versions, and immutable revisions
retain confirmation receipts and independent reviewer decisions. Explicit
context/program grants are separate from Wave roles and proxy authentication.
The additive `artwork_documentation_program_viewers` table holds profile or
existing-group subjects for read-only program access. Access resolution uses
the current site group eligibility evaluator scoped to granted IDs, with no
copied member roster. Queue, draft, history, file and discussion reads share
the existing authorization boundary. Every mutation uses the original artist
and collaborator grants, so additional viewer reads cannot widen field, asset,
discussion, assignment or review authority. Context responses expose original
`mutation_capabilities` and visible `mutation_restricted_paths` for accurate
editing controls. Upload-session reads retain viewer access and report
`can_mutate` using original grants and the stored upload ownership, reference
and lifecycle state. The IAM-only
`set_program_viewers_v1` action inventories original grants and managed viewers,
requires the reviewed inventory hash before replacing viewer configuration,
and records a permanent replay fence. It preserves artist/context grants and
coordinator authority. Deploy and invoke `dbMigrationsLoop` for the additive
table, then the processor and API; no new storage infrastructure or HTTP
operator endpoint is introduced.

Context summaries include the authorized owner profile and visible artist
identity answers. A single page-level query adds the earliest linked source
receipt's identifiers and original title for readers with source-receipt access.
The original title stays separate from the documented title; excerpted or
malformed receipts expose no title. Summary enrichment does not query live Drop
content, issue media URLs or change the database schema.

Version 2 profiles collect only artwork answers and selected materials intended
for eventual public publication; legacy private intake remains protected. Team
questions use existing context discussion threads and are excluded from every
artwork confirmation snapshot and public preview. Profile-aware server validation
covers edits, identity pins, source imports, upgrades and confirmation. Asset
reservation locks the context before its quota so it cannot race a publication
profile upgrade using stale private-intake permissions. Publication-only intake
uses the existing storage boundary; the viewer table above is a separate
additive schema change.
The public-record preview removes restricted answers on the server; creating
another context for a work requires an explicit artist choice and starts empty.
See [the application contract and pilot runbook](artwork-documentation.md).
Its file path is separate from public drop uploads and their sanitizer.
`artworkDocumentationStorage` provisions a private regional versioned S3 bucket
and GuardDuty Malware Protection plan for `originals/`; it has no CloudFront
origin. The same stack enrolls only this archive in a daily AWS Backup plan with
a 35-day recovery window and provisions an isolated private restore destination;
backup/restore roles have bucket-specific byte access. Multipart part URLs bind byte lengths and SHA-256 checksums. Context quota
mutex rows serialize reservations in `artwork_documentation_asset_quotas`, while
`artwork_documentation_assets` stores upload state, immutable object version,
fixity, access class and a durable processing lease.

`artworkDocumentationProcessor` runs every minute with reserved concurrency one.
Its C2PA reader uses upstream SDK 0.9.5 with a locally maintained installer patch.
The patch replaces the ZIP extractor and pins native release hashes; SDK reader
bytes remain unchanged. Both root and worker lockfiles expose its dependencies.
See [C2PA package reproduction](../vendor/c2pa-node/README.md) for source integrity,
supported platforms and upgrade checks.
It requires a successful real GuardDuty scan before streaming byte-size/SHA-256
verification and bounded format inspection. Small supported images can produce
stripped private previews; large/vendor originals remain intact with honest
inspection support status. The worker never publishes to the social CDN,
IPFS/Arweave or Stream. Cleanup commits an expired-state lease under the same
row lock used by reference/confirmation transactions, then deletes from S3
outside the transaction. Retained originals cannot be claimed, expired claims
cannot gain references, and quota is released only after successful deletion;
failed deletion and interrupted leases retry durably. Original downloads require
archival access, and rights instruments require their separate evidence capability.

Deploy storage and schema before processor/API, then dependent frontend.
Feature flags are off by default and can be enabled through environment-specific
repository variables in the existing deployment pipeline. See
[archive operations](artwork-documentation-assets-operations.md) for exact units,
limits, access, recovery, backup/restore and cleanup procedures.

The generic version 3 artwork profile adds composable media descriptions, typed
museum entities and an independently attributed institutional journal. Its
asynchronous dossier exporter shares the single artwork worker: one long asset
or export job is claimed per invocation. Dossiers contain original files,
confirmation/review history and validated standards projections in BagIt/OCFL.
Detailed technical reports and artist-record comparisons load separately from
bounded context lists. See [reusable museum records](artwork-museum-record.md)
for the model, permissions, standards and deployment dependencies.

The strongest part of the architecture is its operational decomposition. Expensive, slow, and retryable work is mostly outside the request path, and the loop structure makes individual jobs independently deployable.

Operational error delivery is a separate account-owned runtime under
`ops/monitoring`, with its own dependency graph and OIDC deployment. Backend
allowlisted diagnostic stdout, a source-account CloudWatch Logs relay, source CloudWatch
alarm forwarding and signed Sentry ingress feed separate normal/critical queues.
The optional application diagnostic carries a fixed failure category, operation,
safe resource and provider/status fields, and retry state only when the retry
owner explicitly supplies it. The monitoring parser revalidates those fields;
legacy events stay red with unknown recovery. Five-minute grouping separates
different validated causes and retry states even when producers share a generic
fingerprint. NFT required-page 404 backoff records future eligibility but has no
guaranteed scheduler, so it remains red without a pending-retry claim.
Monitoring-owned dispatchers confirm webhook delivery, deduplicate with DynamoDB
receipts and archive exhausted/permanent failures in S3. Grouped errors retain
five-minute fingerprint windows, and critical/recovery events bypass grouping.
Source alarms cover sustained 30-minute age and visible dead letters on the push
queue independently of Lambda invocation errors. Queue canaries, endpoint
probes and SNS fallback do not use application MySQL, Redis or its VPC. An
outside-AWS uptime/dead-man provider remains a deployment requirement for
AWS-wide failures. Moderation evidence is excluded from this operational contract.
Source log subscription filters retain their permission dependency and form one
chain in ordinal logical-ID order. CloudFormation therefore updates them serially,
avoiding a parallel burst against CloudWatch Logs subscription API limits while
preserving filter identities and destinations; optional quoted terms accept both
error and loop-health envelopes. This increases source
stack update time; it does not rate-limit unrelated callers in the account/region.
Selected serialized-worker throttle alarms, including release-note generation,
require three breaching minutes out of five while invocation errors and OOM
alarms remain immediate. Release-note generation retains its single reserved
execution, batch-one SQS mapping and existing queue/publication contracts; the
alarm qualification is not proof of successful note delivery. Wave score
refresh keeps one reserved execution; independent source-account SQS alarms
detect sustained 30-minute backlog in either refresh queue and any visible
dirty-refresh dead letter. Queue age is a transport guard, not proof of business
completion. Protected alarm notifications include bounded infrastructure labels
and numeric thresholds without forwarding free-form CloudWatch reasons.
Background-worker throttle transitions now feed a shared impact evaluator instead
of directly notifying through SNS. Its inventory is generated from existing
schedules/SQS mappings; rate intervals at most five minutes with one reserved
execution are marked as expected-overlap context. The existing source LogRelay
also reconstructs finite `6529.ops.loop-health.v1` business observations. The
normal collector binds service identity and applies a separate health admission
budget. It stores monotonic observations in the existing receipt table. The
existing one-minute Probe independently evaluates backlog, committed progress,
telemetry freshness, recovery availability and decision deadline margins. It
persists notification intent before enqueue and sends incident changes through
the protected lane.
Routine verified overlap has no incident or recovery. Missing business evidence
produces explicit unconfirmed contention; invocation success is never a business
recovery signal. Initial adapters cover delegation checkpoint/stage observations,
native decision/outbox surveys, and independent dirty/full Wave Score refreshes.
Score refresh health reads persisted dirty request versions on the writer before
and after work, including handled failures; attempted-wave counts do not prove
progress. Dirty age follows the original request creation and persisted score
calculation timestamps; new writes and failed-attempt updates cannot manufacture
refresh progress. Full scans report committed work and confirmed continuation handoffs,
carrying their original request time in a message attribute that preserves FIFO
body deduplication. Dirty catch-up cannot clear a pending full scan. Waiting full
messages retain their independent SQS age guard, and diagnostic failures leave
health unconfirmed. NFT processing health additionally separates discovery,
refresh, audit and durable media publication. NextGen block checkpoint progress
is published only after transaction commit and cannot clear independent handled
reconciliation failures. Preview processing surveys persisted active backlog and
saved READY results; terminal asset errors retain their independent application
alerts. Event-driven idle surveys do not expire into noise, while new contention
requires fresh evidence. Superseded preview completion failures stay in source
logs without reporting a failure owned by another worker. These adapters reuse
the existing relay, receipt table and Probe; no schema or trigger changes are
needed. Other scheduled/queued workers retain their
independent error and queue protections while awaiting business adapters. No
application schedules, timeouts, concurrency, memory or public API contracts
change. See [processing-health policies and rollout](../ops/monitoring/README.md#background-processing-health).
Three exact audited low-CPU scale-in controls instead produce sanitized,
deterministically keyed S3 audit objects when trusted source identity, metric
configuration, observed low-direction reason grammar and numeric evidence match.
Recovery requires a proven previous matching low ALARM. Unknown or changed
transition semantics keep the notification path. Audit success increments a
bounded counter without fallback email; archive failure retains collector retry
and failure-alarm behavior. This does not change native scaling actions or
verify action settings or action success absent from the CloudWatch event.
Unknown or explicitly failed metadata remains on the existing alert path.
Separate monitoring-account CloudWatch dashboards combine bounded synthetic
probe measurements and pipeline freshness with verified source-account REST API
and production website ALB request metrics across regions. Dashboard access is
separate from runtime permissions; queue canaries do not imply business-job
completion. See the [health dashboard runbook](../ops/docs/operations/monitoring-health-dashboard.md).
See [the package contract](../ops/monitoring/README.md) and
[rollout/recovery runbook](../ops/docs/operations/isolated-operational-monitoring.md).

The biggest tradeoff is the DB-centered coupling. Many services share tables directly, so changes need to be treated as cross-service contracts even when they look local. The safest pattern is additive schema changes first, backward-compatible writers/readers second, and cleanup only after all dependent Lambdas are deployed.

The API Lambda has a broad blast radius. It is pragmatic and easy to route through one entrypoint, but it owns many unrelated concerns: public REST, auth, WebSocket handling, webhooks, upload preparation, docs, health, and proxy endpoints. Continued growth may eventually justify splitting high-risk or high-traffic boundaries.

Redis should remain treated as an optimization and coordination layer, not a source of truth. The current design mostly follows that rule.

Media and edge processing are the most heterogeneous deployment area. S3, CloudFront, MediaConvert, Lambda@Edge, native modules, and specialized build packaging all meet there, so changes in this area need more deployment and runtime verification than ordinary DB/API changes.

### Mobile installation logout

The native frontend persists an installation-authenticated logout outbox before
clearing local credentials. The API revokes one profile/device or every profile
on an installation, including rows absent from the client account list, while
preserving other devices. `push_notification_device_installations` retains a hashed installation
credential, monotonic revision and latest delivery target after registration
removal. Database row locking rejects stale registration requests and makes
revocation retries idempotent. An `installation_badge_refresh` SQS event lets the
existing push worker send the remaining iOS count, including zero. See
[Mobile badge synchronization](./mobile-badge-sync.md) for legacy ownership,
offline recovery, security boundaries and schema-first deployment order.

Before first registration, `push_notification_device_logout_fences` stores logout
revisions by device ID and secret hash without claiming installation ownership.
Registration atomically adopts only its own secret's fence and removes that row.

### Push installation recovery

Native push UUIDs are bound by the frontend to the native device identifier so restored backups use a separate installation. Old logout jobs retain their credentials/revisions but cannot block the new namespace. The existing revoke endpoint supports independently fenced token-scoped cleanup, removing only exact old-device/token targets without claiming or advancing that installation. It retires a matching retained token when no matching registrations remain. Registration can copy the authenticated profile's previous device preferences without overwriting destination settings and queues a replacement-device badge refresh. Credentialed token rotation updates all profiles on that installation. No extra queue, table, migration or service is introduced.

### Foreground iOS badge refresh

`POST /push-notifications/installations/badge-refresh` verifies an established
installation credential and revision using the primary database, then enqueues
the existing `installation_badge_refresh` message. The native frontend requests
this on launch/resume after registration succeeds. Only the worker computes the
aggregate; the endpoint does not mutate unread state, registrations or schema.
Queue acknowledgement is separate from APNs delivery. See
[Mobile badge synchronization](./mobile-badge-sync.md#app-launch-and-resume-refresh).

### Push delivery retry state

The existing device Redis mutex coordinates ordinary sends and badge refreshes.
Bounded jitter absorbs short contention before returning a partial SQS failure.
Redis also retains provider-accepted ordinary device/notification receipts for
eight days and exact device/token/project sender-mismatch quarantines for 24 hours.
Neither is authoritative notification-feed data. Receipt loss or an ambiguous
provider acceptance can still duplicate delivery. Quarantined targets are skipped
without deleting registrations; rotation bypasses the old quarantine. Failed
work near the queue retry limit remains explicitly alertable. See
[the delivery contract](mobile-badge-sync.md#delivery-retries-and-incompatible-targets)
and [recovery runbook](../ops/docs/operations/push-delivery-recovery.md).

### Queued push cancellation after deletion

Drop deletion, chat-history purge and wave deletion record the affected notification
IDs in `push_notification_cancellations` in the same SQL transaction that deletes
the notification rows. The push worker checks missing IDs against the writer:
confirmed cancellations are informational skips, unexplained missing IDs retain
operational errors, and lookup failures retry the affected queue records.
`dbMigrationsLoop` creates the entity through normal schema sync and removes
cancellation records older than 30 days in bounded scheduled batches. See
[Push cancellation](./push-notification-cancellation.md) for rollout and limits.

### Committed single-notification push publication

Single notifications created through `IdentityNotificationsDb.insertNotification`
write a `push_notification_outbox_entries` entry in the notification's own transaction
when push delivery is enabled. A caller without a transaction receives an owned
transaction covering both writes. Rollbacks therefore cannot publish push work.
Existing explicit batch producers and badge refresh paths are unchanged.

`pushNotificationsHandler` also runs every minute to publish committed outbox
rows in locked batches of ten (`READ COMMITTED`, `FOR UPDATE SKIP LOCKED`). It
removes rows only after SQS accepts the batch. Failure retains work for the next
run; committed entries older than five minutes emit an operational backlog error
without stopping publication. Ambiguous sends/commits can replay messages through existing device receipts.
The publisher stops starting new batches after its 40-second work window. The
one-minute schedule normally adds up to one minute of polling delay before
publication, not a hard delivery deadline. Under backlog, remaining rows wait for
later scheduled runs; failures and queue processing can extend delivery further.
It uses the existing worker's reserved concurrency headroom above the SQS event
source cap.

Unexplained missing notification rows now return failed SQS items, allowing later
commits to become visible. Confirmed cancellation markers still acknowledge work.
The existing ten-receive redrive limit bounds retries; exhausted messages reach the
existing DLQ and alarms. The five-minute outbox value is a backlog-age threshold: once
exceeded, each one-minute publisher run can log the backlog error. Discord delivery
is handled separately by the existing monitoring pipeline and its unchanged
five-minute grouping windows. Deploy schema sync (`dbMigrationsLoop`) before the worker and producers.

The notification and push activation flags intentionally remain separate: disabling
push delivery still permits in-app notifications and does not accumulate a future
push backlog. This preserves the previous sender's early-return behavior. The
existing push Lambda Errors/Throttles alarms cover both its scheduled and SQS
invocations; the SQS cap of 18 leaves two of 20 reserved slots outside SQS.
Schema sync is a required rollout step, not an automatic action of a single-service
deployment. Do not activate the publisher or producers before schema sync succeeds.

Push delivery and badge refreshes wait up to five seconds for a busy device lock,
using capped randomized backoff. All lock acquisitions in an SQS invocation share
an absolute deadline that stops lock acquisition ten seconds before the Lambda
deadline, preserving time for in-flight work and the partial-batch response.
This deliberately defers later devices once that deadline is reached, even if
their locks might be free: starting another send could consume the response
reserve. For a fresh 60-second invocation the cutoff is after 50 seconds of
work, not after five seconds shared across the batch. Deferred records are
returned as partial-batch failures so SQS retains them for retry.
Persistent contention remains retryable through the unchanged 300-second SQS
visibility timeout. Device lock ownership, expiry and successful-delivery receipts
remain unchanged.

### xTDH grant bounds

An all-tokens grant pays each owned token id `rate / divisor` per day. The
divisor is the larger of the contract's recorded `total_supply` and the number
of distinct token ids with ownership history before the cutoff, so a grant's
tokens never receive more than its rate per day in total, including when more
ids are owned than the supply recorded at snapshot time. With no more observed
ids than the recorded supply, results are unchanged; a grant without a recorded
supply still pays nothing. This applies to identity xTDH, rates and the grant
and token stats alike; `xTdhLoop` computed it until xTDH was retired.

Until xTDH was retired ([xTDH retirement](#xtdh-retirement)), grant creation
(`POST /xtdh/grants`) checked the token list as strings before any range was
expanded: at most `XTDH_GRANT_MAX_TOKENS` tokens (default 10,000,
the web token picker's own limit) and `XTDH_GRANT_MAX_RANGE_WIDTH` per range
(default 10,000), with range ends no larger than the largest safe integer;
larger requests got 400. An identity could have at most `XTDH_MAX_PENDING_GRANTS`
grants waiting for review (default 50); the next one got 409
`PENDING_GRANT_LIMIT`. That code and its three settings are removed.

### Transfer reconciliation after late indexing

Independent contract indexers atomically queue per-wallet `owners` and `activity`
refreshes alongside transfer upserts in `transfer_reconciliations`. Ownership and
activity consumers combine those durable requests with normal block selection,
rebuild from primary transfer history, and acknowledge only the consumed revision
after raw and consolidated publication. Ownership then queues `balances` refreshes
for `ownersBalancesLoop`. An IAM-only `repair-wallets` action on `nftOwnersLoop`
queues bounded repair of previously missed transfers without running calculations.
Schema sync precedes consumers, which precede transaction producers. See
[late-indexed transfer reconciliation](transfer-reconciliation.md) for deployment
order, retry/concurrency guarantees, repair and limits.

## Consolidation activation policy

Delegation-driven partial TDH refreshes rank the complete current wallet/group
universe so changed members also update unaffected owners' rank positions.
Partial raw, consolidated, historic and per-NFT persistence uses sequential
TypeORM upserts of at most 500 rows through the existing transaction managers.
MySQL matches composite primary keys directly, avoiding ORM bigint string/number
mismatches and loaded-entity scans. The insert query builders disable entity
hydration, so returned default values cannot reassign input keys before those
rows are reused for historical persistence.
Batch failures propagate to those managers and roll back the scoped deletes and
earlier writes; batching adds no transaction or publication boundary. Full TDH
and historical replay retain their bulk-insert persistence paths. Verify partial
refresh runtime separately from the full calculation; see [TDH ranking
parity](./tdh-ranking.md).

When consolidation links simultaneously split and merge old groups, profile
retention is resolved for all resulting identities before merging profile data.
A profile retained by another resulting identity is excluded from merge sources;
its profile row and related data stay with that identity. Every resulting
registered identity refreshes metadata from its own surviving profile, including
when all potential merge sources were excluded. Pure merges and the existing
mature-primary/highest-TDH split retention rules remain unchanged.

`CONSOLIDATION_FOUR_WALLET_ACTIVATION_AT` is required by settings and consolidation grouping after environment preparation. It is a valid ISO UTC datetime at whole-second precision. The regional `prod/lambdas` configuration is distinct in staging (`eu-west-1`) and production (`us-east-1`); do not select it from `NODE_ENV`, which is production in both. Local runs supply the same key in their normal environment file.

The grouping resolver and `GET /api/settings` use the same value. Settings expose `consolidation.max_wallets` (4) and `ungated_max_wallets` (3), sourced from the existing backend constants, plus `four_wallet_activation_at` and `four_wallet_signing_opens_at` (derived ten minutes later). The limits are fixed backend policy, not new secret/configuration knobs; FE and native Core consume them instead of maintaining duplicate constants. No deployment-date fallback is supplied. Missing or malformed configuration fails the settings/grouping operation before writing a grouping result. Warm processes retain loaded regional configuration; restart affected services after changing it, verify `/api/settings`, and refresh existing browser sessions. A policy change requires full reconsolidation/TDH recalculation so persisted results match the new cutoff.

The runtime grouping callers are `api` (`db-api.fetchConsolidationsForWallet`), `tdhLoop` (`tdh.ts` and `tdh_consolidation.ts`) and `delegationsLoop` (affected-wallet grouping and the TDH functions it invokes). The two loop handlers enter `doInDbContext`, which awaits `prepEnvironment` before work; the API initializes local configuration and its optional regional secret before wiring/serving routes. The singleton constructor captures a resolver without reading configuration at import time. Other imports such as `tdhHistoryLoop` only build deterministic consolidation keys and do not resolve policy.

The required key must be present and valid for all three runtimes in both regions before rollout. In particular, an unconfigured API fails the whole `/api/settings` response, not just consolidation setup. This is the agreed fail-closed policy, not a nullable-settings fallback. Configuration presence has to be verified as a deployment prerequisite; source inspection is not proof that a live secret contains the value.

Configure production as `2026-10-15T00:00:00Z` and staging with its intended earlier cutoff before deployment. Schema sync still precedes the delegation indexer, TDH loop and API. Both environments index the same mainnet contract: staging registrations are real registrations, and pre-production-cutoff links require renewed consent after the production cutoff.

Initial collaboration Artist credits use `&` for exactly two credited artists and `, ` for larger rosters; SEIZE Artist Profile always uses comma-separated handles. Confirmed invitee credit names are used in live metadata and the frozen mint-selection credit. Existing frozen claims and admin Craft edits are not rewritten.

Collaboration retries retain each cancelled invitation under a distinct ID. The drop/profile index is non-unique; entity synchronization must remove the former unique index before API reinvites are enabled. Author and recipient state exposes the latest attempt only; historical invitation IDs cannot authorize a new attempt. Declined invitations cannot be resent. The five-collaborator cap counts pending and accepted attempts under the collaboration lock, preserving existing accepted rosters. API mutations send existing profile-scoped notification invalidations after commit, independently of push preferences. Acceptance also broadcasts accepted public attribution even when no notification row is created. No private invitation roster is added to public websocket payloads.

WatchTower manual-review attention is derived from a subject-based union of
open reports and pending moderation checks. The API groups this union before
pagination and shares the case definition across queue and count surfaces; it
adds no persisted case table, queue, service or background reconciliation.

## Subscription key width guard

Subscription tables key rows by the consolidation key, the identity's wallets
joined by `-`. Before the key-width migration every key column holds 200
characters; after it, `subscriptions_nfts` and `subscriptions_nfts_final` hold
666 and `subscriptions_redeemed` 567, so identities of 14 to 16 wallets still
do not fit. A subscription write is never truncated, never fails its batch and
never half made.

**One rule for every writer.** A key is written only when every subscription
table that stores it (balances, mode, nfts, nfts_final, logs, redeemed) can
hold it, and only when the key has no earlier write still queued. Otherwise
the whole write waits in `subscription_deferred_writes`, written in the
writer's own transaction and logged with `SUBSCRIPTION_KEY_DEFERRED`. An
identity is therefore either fully on the legacy tables or fully waiting: it
is never on a final list without a balance to charge. Widths come from
`information_schema`, cached for five minutes; a failed read keeps the last
widths read. A process that has never read them treats every column as 200
characters wide, and a write with a longer key fails (and is retried) rather
than wait. Until dbMigrationsLoop has created the queue table, the "earlier
write waiting" check reads as none, so keys that fit are written as before.

- Daily build: a waiting key's final row, automatic row and every log line
  wait together, and the published list is built after that split, so the
  file and the table hold the same subscribers.
- API: subscribe, count, mode and edition changes for a waiting key answer
  400 with when changes resume ("Subscriptions for identities with more than
  13 wallets resume on ..."), read from `SUBSCRIPTIONS_WIDE_IDENTITY_RESUME_ON`.
  Nothing is queued for them.
- Top-ups: the balance and the top-up row wait together.
- Redemptions: one entry per token; balance, redeemed row and redeemed count
  move together.
- Consolidation: a re-key to a waiting key waits; the old keys keep their rows.
- Coverage markers for keys that do not fit, or that a process can't judge
  yet because it has never read the widths, are skipped; coverage is
  recomputed.

**Queue.** `sequence` orders the entries; `dedupe_key` keeps one entry per
write, so a re-run of the daily build or a retried batch replaces its entry
instead of adding one. `key_hash` finds a key's waiting entries.

**Replay.** With `FEATURE_SUBSCRIPTION_DEFERRED_REPLAY=true` (off by default),
the `subscriptionsTopUpLoop` replays waiting writes whose key now fits (the
length filter is in the query), in queue order, paging through the whole
queue; redemptions are replayed by the transactions loop inside its own
redemption transaction, and their wave notices and coverage markers go out
only after it commits. Each replay claims its entry (row lock, then mark) in
the transaction that makes the write, so a write is made once and a failed
write leaves its entry waiting. A replayed write that has to wait again (its
key changed, or must still wait) is counted as re-queued. Once one of a key's
entries cannot be replayed, the key's later entries wait too. A final-list
row is never inserted as it stood at the build: it is marked skipped and the
next daily build decides. Queued log lines all come from the daily build and
are skipped the same way, so an automatic row replayed this way has no log
line. Other writes that no longer apply (a card already dropped, a row
already there) are marked skipped too. Replay is off by default. Rollback:
unset the flag; the queue keeps every write.

**Re-key fallback.** The legacy subscription tables follow consolidation
keys because the delegations loop re-keys them (`consolidateSubscriptions`)
when it changes a grouping. Once the identity mirror writes
`address_consolidation_keys`, a grouping can change with no delegation
event. With `FEATURE_SUBSCRIPTIONS_REKEY_ON_MIRROR=true` (off by default),
the `subscriptionsTopUpLoop`, before its top-up scan, finds each balance key
with a wallet the table now keys otherwise and calls
`consolidateSubscriptions` for those wallets, as the delegations loop would.
It runs when 4.5 minutes have passed since its last run and no run holds
the lease (15 minutes, the loop's timeout), both kept in
`subscription_rekey_fallback_state` (one row, ephemeral). So a late run is
made up on the next minute, and a slow run never overlaps the next. A
partial mirror table must not split balances, so:

- a wallet with no row in `address_consolidation_keys` is skipped, not
  taken as its own key;
- above 50 stale keys, or above 5% of the keys, the run logs them, alerts
  (`SUBSCRIPTIONS_REKEY_HALTED`) and changes nothing;
- a key is re-keyed only when it was stale on the run before too, so each
  is logged a run before anything changes it;
- just before the call, a key waits while it, or a key sharing one of its
  wallets, has a wallet with no row, since `consolidateSubscriptions`
  re-keys every key sharing a wallet and takes a wallet with no row as its
  own key.

`SUBSCRIPTIONS_REKEY_MAX_STALE` (a count) and
`SUBSCRIPTIONS_REKEY_MAX_STALE_PCT` (a percentage of the keys) replace the
two limits; each run's log line shows the limits in force. Raise them for
a planned regrouping: when a run halts after the mirror first fills the
table at the identity switch-on, set them above the stale count its alert
line gives. Unset them once a run logs `"stale":0`. The two-run rule and
the alerts hold at any limits.

A key whose re-key the key-width guard already holds back is left to the
guard's replay. A key still stale after three runs that were due to
re-key it alerts (`SUBSCRIPTIONS_REKEY_STUCK`), and again about hourly. A failure is logged
and never stops the scan. Rollback: unset the flag.

**Rebuild.** Every entry can be derived again from its source:

- top-ups from Ethereum, once the top-up loop's cursor
  (`subscriptions_top_up_latest_block`) is set back before the lost top-up's
  block; hashes already credited are skipped, so nothing is credited twice;
- redemptions from the airdrop in the `transactions` table: the redemption
  loop charges it again when its cursor is set back before the airdrop's
  block, but it re-charges every later airdrop too, so this is safe only
  when the lost airdrop is the last one;
- final and automatic rows and logs by the next daily build;
- consolidations only at that identity's next membership change.

A key with a final row fits every table, so a redemption waits only if the
key columns are narrowed again, or behind an earlier write of the same key.

## Subscriptions by identity: tables and opening file

`src/subscriptions-identity` holds the identity-keyed subscription path. The
`subscriptions_id_*` tables repeat the legacy `subscriptions_*` tables column
for column, keyed by `identity_key`: a 6529 chain principal id for a bound
wallet, else the wallet. History rows (final lists, redemptions, logs) also
keep the consolidation key they were written under. `IdentityDirectory`
resolves wallets to identities from the identity mirror's tables
(`address_consolidation_keys`, `identities`, `identity_chain_principals`).

**Opening file.** `./bin/6529 run subscriptions:opening -- cut` reads every
legacy table and the wallets' identities in one REPEATABLE READ transaction
and writes two canonical JSON files named by their sha256: the opening file
(balances, modes, open choices, top-ups, final lists, uploads, redemptions,
the key map, totals) and the history file (log lines, choices for dropped
cards) it names by hash. Current state goes to the identity a key's wallets
belong to. Keys of one identity (a re-key the key-width guard held back) are
merged by the legacy merge rules, and top-ups still waiting in the guard's
queue are credited to the sender's identity with the legacy top-up
arithmetic; both are listed in the file. A key whose wallets belong to
several identities (a split, which only the legacy re-key can make) or a
waiting redemption blocks the cut: the load refuses the file. History rows go
to the sender (top-ups), the airdrop address's identity (final rows and
redemptions of a split key) or every spanned identity (logs); each rule-based
choice is listed in the file. Final rows keep their legacy ids in
`subscriptions_id_nfts_final`, because the mint log records phase changes by
final row id.

- `verify` checks the files with no database: canonical form, the history
  link, totals, one row per identity, and, with fixtures, every top-up and
  redemption against Ethereum. Balances that top-ups and redemptions don't
  explain beyond five-decimal rounding are listed as adjustments.
- `load` empties the identity tables and loads the files in one transaction.
- `compare` is the opening comparison: the identity tables must hold exactly the files, and the
  legacy tables, cut again, must give the same files. Only then is the
  opening state marked verified.

**Writers.** While the identity tables are kept up to date (after the
switch, or before it with `FEATURE_SUBSCRIPTIONS_SHADOW=true` and an opening
loaded), each legacy loop also writes them:

- the top-up loop folds wallets that bound to an identity after the opening
  into it, then credits new top-ups, including those the key-width guard
  holds back, to the sender's identity. A first top-up that covers a card
  turns automatic mode on as the legacy mode change does (the mode line,
  upcoming cards subscribed again, all-editions counts set to the
  eligibility), at the top-up's transaction time;
- the daily loop builds the card's list from the identity tables with the
  legacy rules (the engine's `buildFinalList`), reading modes, choices and
  balances from one snapshot;
- the transactions loop matches airdrop mints against the identity final
  rows from its own cursor: in shadow up to the block the legacy loop has
  processed, so both sides match the same airdrops; after the switch up to
  the highest memes block in the transactions table, read once at the start
  of the run, with the airdrops above the legacy loop's block named in the
  comparison as not compared;
- a phase pull splits the identity rows.

After the switch the identity list is the one published (with an identity
column), and each final row has one id in both tables: the identity table
allocates it and the legacy dual write copies it, so the mint log keys phase
rows by the same id before and after. Two legacy keys of one identity (a
re-key the key-width guard held back) can't share an id: the first takes it
and the other is not written, and the list report names it. A phase pull writes the same phase to
both tables by id. In shadow the legacy side publishes and allocates, and the
identity side is built beside it with the same ids and compared. Every
comparison (a card's list; a card's phase; each card's redemptions, with the
touched identities' balances) is kept in `subscriptions_id_reports` with a
MATCH or DIFF verdict. In shadow, a row only the identity side has takes an
id from 1,000,000,000 up, which the legacy table never reaches. In shadow the
identity side runs after the legacy side's own work and notices, a failure is
logged, and a loop's identity writer that can't read the switch state skips
the run and catches up on the next. The daily build, phase pulls and the
read routes fail instead of guessing, and the write routes read the state
row uncached at every write. After the switch an identity writer's failure
fails the run, a failed legacy dual write is logged, and redemption warnings
are posted from the identity side; the legacy loop only logs its own. A
failed legacy step (the redemption run, or the top-up discovery and legacy
credit) alerts (`SUBSCRIPTIONS_LEGACY_DUAL_WRITE_FAILED`) and the identity
writer still runs. A fold whose wallet brings no mode leaves the identity's
mode row as it was.
Person-made changes (subscribe, count, mode, editions) reach the identity
tables only as signed records (below); an unsigned change in shadow reaches
the legacy tables alone, so a shadow list differs for anyone who made one
since the opening, and go-live cuts again. A shadow build or phase split
that fails saves a FAILED report, which the go-live gate counts as a
difference.

**Signed changes.** The four write routes keep their own checks (the key's
wallet, the body, a released card; a principal id the wallet's legacy key
doesn't name goes on, and is taken only after the switch, from a wallet the
identity mirror has in that identity) and then hand the change to
`SubscriptionChangeWriter` (`records/subscription-writes.ts`), which reads
the path uncached at every write (`subscriptionWritePathNow`): PAUSED (503)
while go-live runs, IDENTITY after the switch, SHADOW before it with
`FEATURE_SUBSCRIPTIONS_SHADOW=true` and an opening loaded, else LEGACY
(today's write; the header is ignored). A change is a kind 9 RECORD in the
owner's `ps` stream (`ps/<principal>`, or `ps/<wallet>` while the wallet
is bound to none) of type `subs.mode`, `subs.all-editions`, `subs.card` or
`subs.count`, sent in the `x-6529-signed-records` header, one record per
request. It is verified (device grant with the `post` scope, signature,
anchor within 120 heights of the finalized head, claimed time within 10
minutes, author bound to the owner at the anchor) and must state the
request's change, be signed for the signed-in wallet and name the identity
of the route's key; otherwise 400 `INVALID_SIGNED_RECORD` with the reason.
If the anchor or the author's binding can't be read from the chain gateway,
the answer is 503 `ANCHOR_UNAVAILABLE` or `BINDING_UNAVAILABLE`.
A record in a bare wallet's stream whose wallet has bound to a principal
since its anchor still counts: it writes the rows that hold the wallet's
state at write time, the wallet's own until the top-up loop's fold moves
them, then the identity's, and the journal entry names that key
(`inputs.identity_key`). When it goes to the identity, an empty fold of
the wallet into the identity is journaled first, in the same transaction,
unless the opening's key map has the wallet in that identity: a wallet with
no rows of its own is never folded, so otherwise nothing would tie it to
the rows. Any history the wallet has (log lines, top-ups, final and redeemed
rows) moves to the identity then, as in any fold, and the fold's rekey moves
it the same way in a rebuild. Where the fold writer already folded the
wallet, this repeats the link, a no-op for the rebuild.
In one transaction the event goes to the record log (lane `subs`, with
its grant proof), the record index applies it if it is newer than the
stored head for its choice (else 409), `makeChoice` works it out with the
legacy route's checks and words (400 with code BALANCE, CLOSED,
NOT_SUBSCRIBED or OVER_ELIGIBILITY) from the identity's rows read FOR
UPDATE, writes it, checks the cutoff again, and its journal entry
(kind `choice`: the record's event id, owner, type, key, anchor and claimed
time, and the mode, choice and log rows it changed, each before and after)
follows the event. The event always goes to lane `subs`; the journal entry
goes to `subs` or `subs-shadow` like any other write. After
the switch an unsigned change gets 409 `SIGNED_RECORD_REQUIRED`; an applied
one is then written to the legacy tables under the identity's consolidation
key (a failure alarms, `SUBSCRIPTIONS_LEGACY_DUAL_WRITE_FAILED`, and coverage
is marked). In shadow today's write goes
first with its own refusals; a record that came with it is applied to the
identity tables, and the rows the change is about and the log lines each
side added are compared. Every signed change in shadow leaves a `RECORD`
report naming rows and fields but no values: MATCH; DIFF when the rows
differ or the identity side's rules refused what today's write took;
FAILED on an error; REFUSED when the record itself was not taken (it did
not verify or state the request, was stale, or the anchor or the author's
binding was unavailable).
Nothing on the identity side fails the request. The go-live gate counts
every DIFF and FAILED, and skips REFUSED within a share of all the signed
records compared (see Switch), so one person's bad header can't hold the
switch back. A route key whose wallets span identities for now (mid
re-key) is REFUSED too. A
rebuild writes a choice back from its journal entry like any other write;
the event before it can be verified against the grant proof it carries.

**One merge rule.** Subscription states that come to belong to one identity
are merged by one function, `identity-merge.ts` (owner question O2): the cut
uses it for keys of one identity whose re-key was held back, and the top-up
loop for a wallet that binds later. Balances are summed; a fresh mode row is
written at the merge time, automatic and all editions kept if any part had
them; choices for one card are combined as `mergeUpcomingSubscriptions`
does. A wallet that leaves an identity takes nothing. Eligibility and the
airdrop rule read by the identity's consolidation key, whichever key a route
was given.

**Journal and rebuild.** Every write to the identity tables after a load
(a top-up, a fold, a daily build, a phase pull or reset, a redemption run, a
person's signed choice, a list upload) appends its changed rows to the
shared record log, public chain, in the same transaction as the write (`timeline/journal.ts`): lane
`subs` once the tables are the truth, `subs-shadow` before. So the log holds
every change in commit order, and an entry exists exactly when its write
does.

- **What an entry holds.** The facts the write acted on (a top-up's hash,
  block, wallet and the identity it was credited to; a redemption's charges)
  and the rows the write changed, each as `before` and `after`. Writers read
  `before` FOR UPDATE ahead of the write and `after` in their own
  transaction, so no entry carries a snapshot's stale row. Unchanged rows
  are not journaled, so entries stay small however long a history grows; a
  write's changes are split into parts of at most 1 MB, all appended in its
  transaction. A redemption run charges at most 200 airdrops (whole blocks)
  and the next run goes on.
- **Order.** Each write takes the next `n` from a counter row as its last
  step, so `n` follows commit order.
- **Checkpoint.** After the daily build, the counter is locked for a moment
  while a second connection opens a consistent snapshot; the snapshot is
  hashed with no locks and the hash is appended for that `n`, under the
  opening the snapshot holds (if the opening changed meanwhile, no
  checkpoint is written).
- **Behind the posted journal.** The daily check of the posted journal
  first compares live's counter with the posted journal's highest `n` for
  the loaded opening. Behind it, as after a restore from an older backup,
  live would reuse posted numbers: it sets a marker row, alerts
  (`SUBSCRIPTIONS_JOURNAL_BEHIND`), and every journaled write refuses until
  a new opening's load deletes the marker. The check needs a bound records
  wave reader, so until then the guard is the runbook: after a restore,
  `suspend`, then `go-live`, before the writers run.
- **Posting.** Entries reach the records wave when the record log's closer
  seals a segment (every 5 minutes, with `FEATURE_SIGNED_RECORD_LOG=true`).
  Until then they are only in MySQL. go-live refuses unless the closer is on
  and no journal entry has waited unposted more than 10 minutes, and the
  top-up loop alerts (`SUBSCRIPTIONS_JOURNAL_STALE`) when one has. An entry
  counts as unposted until its segment's head is posted, sealed into a
  segment or not. A failed append fails its write and alerts
  (`SUBSCRIPTIONS_JOURNAL_APPEND_FAILED`).
- **Suspend.** `subscriptions:opening -- suspend` journals a `suspend`
  entry in the transaction that sets it; if the entry can't be written the
  tables are suspended anyway, and it alerts.
- **Opening.** `go-live` uploads the opening and history files (Arweave,
  tagged with the app name, kind and sha256) and writes the journal's
  `opening` entry, naming both by URI and sha256, in the switch's
  transaction. The load gives every row a fixed id: final rows and the first
  copy of a log line keep their legacy ids, other copies and queued lines
  take ids above them in file order.

`subscriptions:opening -- rebuild` rebuilds the identity tables from the
opening and the journal alone, read through a bound record log source (the
records wave reader). It pauses the write routes (the marker renewed every
minute while it reads, verifies and writes back), takes
the last `opening` entry, fetches and checks both files, verifies that
opening's journal (below), loads the files
suspended (no writer writes meanwhile), and writes back every write of that
opening in `n` order, each with all its parts. Every `n` from the
opening's first write to its last must be in the log, as its own entry or
another opening's it skips: an `n` with no entry is a write never posted,
so the rebuild stops before loading anything, and `verify-journal` fails
on it. A part posted twice with the same contents (entries unposted at a
restore point are posted again) is read once; posted again with other
contents, it stops the rebuild. A change's captured `before`
must equal the rebuilt row, and each checkpoint must match once the writes
up to its `n` are in, so a write that was never journaled stops the rebuild
at the first row or checkpoint it shows in. Nothing is read from MySQL
sources or the identity mirror: a top-up stays with the identity it was
credited to. Each choice entry's signed record order key goes back into
`signed_record_heads`, so a lost heads table never lets an older record be
replayed. When the live database is there, the journal's last `n` is
compared with live's counter; a missing tail (entries not yet posted) is
reported and alerted (`SUBSCRIPTIONS_JOURNAL_TAIL_MISSING`), and the tables
stay suspended; a last write posted only in part while the live database is
there is reported with a warning, since the closer posts the rest. Over
tables that are loaded and not suspended the rebuild suspends them first
and waits out the writers' 60 s state cache; over tables that are the
truth it refuses. A rebuild of an opening the journal shows suspended
leaves the tables suspended. Otherwise they end verified and in shadow, not the truth;
with `--go-live` they become the truth through go-live's own switch, in the
same pause, and only if at least one checkpoint matched. `--go-live` is for
a lost database: it refuses while the state row or any identity row is
there, while the legacy subscription tables hold rows unless
`--lost-database` is given, and for an opening the journal shows suspended.
While the identity tables are suspended, writes land only in the
legacy tables, with no journal, so after a suspend only `go-live`, which
cuts from the legacy tables, switches again. `--opening --history`
rehearses from local files. People's own changes come as signed records,
journaled the same way (Signed changes, above). After the
switch a comparison with the legacy dual write that isn't a MATCH alerts
(`SUBSCRIPTIONS_TRUTH_COMPARISON_DIFF`).

**Journal verifier.** A rebuild proves it repeats what live wrote, not that
live wrote the right money. `timeline/journal-verify.ts` checks that, and
`subscriptions:opening -- verify-journal` runs it on its own (exit 2 on a
failure). For one opening:

- each entry, from its own rows: a change's `before` and `after` are the
  row its key names (`applyJournalBody` refuses any other); a top-up of a
  positive amount moves the balance by it, rounded to five decimals, or
  opens it at the amount; a redemption moves it by the mint price per
  charge, and the redeemed counts by the charges; a fold sums the two
  balances and moves only the wallet's history; no other kind changes a
  balance, and no kind changes a table it may not;
- across the journal: each balance's `before` is what the opening file or
  the previous entry left; a choice changes only rows of its owner, of
  any identity the opening file lists for the owner's key, or of one a
  later fold moved it to; each top-up hash is credited once, and not
  again after the opening file; no mint is charged more tokens than it
  delivered, counting the opening's charges of that mint; a signed event
  makes one choice; `n` increases in log order and every write has all its
  parts, which repeat the same inputs except a redemption's charges: those
  are spread across the parts, and the verifier takes their union in part
  order;
- each top-up against its transfer (sender, recipient, block, value) and
  each mint against its receipt, through the backend's Ethereum client and
  config, reading each block's top-ups and each receipt once;
- when the record log source verifies signed records (`replayRecordLog`,
  `replayedJournalSource`), each choice against its record in lane `subs`:
  type, key and owner, and a body.

`--no-ethereum` leaves Ethereum out, for rehearsals, and the output says
what was not checked. A rebuild with `--go-live` refuses it. Without
`--opening --history`, `verify-journal` fetches the opening file the
journal names, as a rebuild does. In a rebuild, a failure, or a provider
error that leaves the journal unchecked, alerts
(`SUBSCRIPTIONS_JOURNAL_VERIFY_FAILED`) and stops it before it loads
anything. `verify-journal` alerts on a failure and exits 2; a provider
error ends it with exit 1. `verifyEntryMoney` is the per-entry part alone,
and pure.

**Switch.** The switch is one row, `subscriptions_id_state`, so one write
moves every service. `subscriptions:opening -- go-live --signed-writes-live`
does it in one step (`go-live.ts`). It refuses unless, for the last minted
card, the last list comparison matched and at least one phase and one
redemption comparison exist, with no shadow comparison of any kind
differing since that card's first list. In the same window at least
`SUBSCRIPTIONS_GO_LIVE_MIN_SIGNED_MATCHES` signed records (default 3) must
have matched, and refused ones must stay under
`SUBSCRIPTIONS_GO_LIVE_MAX_REFUSED_PERCENT` of the signed records compared
(default 20): one bad header doesn't block the switch, but a signer failing
for a group of people does. go-live prints the counts and the refusals by
reason, and `--accept-report-diffs` overrides these as it does the other
comparisons. go-live, a rebuild and the CLI's `load` each take the pause
marker atomically and refuse while another run holds one younger than the
switch window; each lifts only its own, so a run that outlived the window
can't lift the pause of the run that took over. go-live then pauses the write routes (503), waits 10 s so a
write that read its path just before the pause commits, cuts, verifies, loads, compares, publishes the files,
sets the switch time with the journal's opening entry and reopens the
routes, which then answer 409 to unsigned writes. The load keeps the pause
marker; a marker older than the switch window (a go-live that died) is
ignored, and `open-writes` deletes it. Each step checks that the cut is still inside the switch
window, so a slow day stops early; on any failure the routes reopen and the
legacy tables stay the truth. go-live refuses `--identities`: the truth is
keyed by the identity mirror, as the writers are. The identity tables are
the truth from the switch time while the load is verified and not
suspended, and only for a cut taken at most 15 minutes before it. A missing
state table or column (code deployed before the schema sync) reads as
nothing loaded. `load` refuses to replace
tables that are, or are set to become, the truth, and a cut whose redemption
loop never ran. Readers re-read the row at least every 60 seconds, so
`suspend` rolls every lambda back to the legacy tables within 60 seconds,
about 2 minutes counting the API cache. Going forward again takes a new
go-live. After the switch an unsigned change gets a 409, so go-live asks
for `--signed-writes-live`: the site must sign the four changes by then.

## Cross-wave message search

`GET /v2/drops/search` reuses wave search text matching and accepts text, an
author ID, or both. Live wave and parent-wave read eligibility is applied in
SQL before cursor pagination over `(created_at, id)`. Queries have a 3-second
SQL execution budget and at most 100 pages. DMs require a non-null eligible
visibility group; malformed public DMs and unsupported deeper nesting fail closed.
Physically deleted drops are absent from the base drops table. Each result carries an eligible wave
overview for navigation. Deploy the additive `api` endpoint before the frontend
uses it; no schema changes or additional services are required. Existing scoped
search remains compatible.

Clients follow the opaque response cursor while `next` is true, including when
a concurrent visibility change removes every result on a page. The cursor is
derived from the last scanned row so this safely advances through that case.

## Voting credit return notifications

When an ACTIVE native competition entry wins or is permanently deleted by its
submitter, WAVE-scoped active allocations are released by the existing spending
formula. The transition transaction records one `voting_credit_releases` header
and copies nonzero current votes into `voting_credit_release_recipients` with a
set-based INSERT SELECT. Amounts are absolute allocations, never weighted scores.
The entry/competition lock serializes capture against voting and decision work.
Titles, credit type, event identity and release time survive later hard deletion.

An artist's edit in the entry's first 15 minutes also releases credit, because
the edit resets the entry's votes. The edit keeps the entry, so each edit is its
own release with reason `AUTHOR_EDITED`, beside the entry's single win-or-deletion
release. Its key is `sha256(JSON.stringify(signature.message))` in lowercase hex:
the UTF-8 bytes of the JSON string (quotes included) of the checked, canonical
`6529-competition-v1` message, stored as `signature_message` in the edit's row of
`competition_entry_content_versions` (version = the event's `content_revision`);
its nonce is single-use. The release id is
`uuidv5("credit-release:<entry_id>:edit:<key>", namespace = competition_id)`, so
any node holding the revision recomputes it. Reference vector (pinned by
`voting-credit-release-key.test.ts`): the message
`{"action":"ENTRY_CREATE","actor_profile_id":"55555555-5555-4555-8555-555555555555","actor_wallet":"0xabababababababababababababababababababab","audience":"api.6529.io","chain_id":1,"competition_entry_id":"33333333-3333-4333-8333-333333333333","competition_id":"22222222-2222-4222-8222-222222222222","config_version":1,"domain":"6529-competition-v1","drop_id":"44444444-4444-4444-8444-444444444444","expires_at":1764633900000,"issued_at":1764633600000,"nonce":"66666666-6666-4666-8666-666666666666","payload_hash":"0000000000000000000000000000000000000000000000000000000000000000","wave_id":"11111111-1111-4111-8111-111111111111"}`
gives key `c322bd0123cc8ae5ba4f5ec1f7dd3ebc6d82b974b7252390b71390c78af7d6b0` and
release id `47bd1745-65e2-5936-8505-228a472fb480`. The capture runs in the edit
transaction before the reset, uses the edit's one timestamp (also the
`COMPETITION_ENTRY_UPDATED` event's `occurred_at`), and leaves out the artist's
own vote; an entry whose only vote is the artist's gets no release. Like wins
and deletions, it applies only to WAVE-scoped credit. `submission_title` is the
edited title.

`votingCreditReturnNotificationsLoop` is a separate 1-minute worker with reserved
concurrency 1. Each invocation processes at most 20 pages of 100 recipients within
40 seconds. A page locks its release header with SKIP LOCKED; notification rows,
push-outbox rows, recipient cleanup and progress commit atomically. Failure rolls
back the page and defers that release by a minute; after ten failed attempts it
is parked for operator recovery without discarding recipients. Other releases remain eligible.
Completed headers retain the release identity; processed recipient snapshots are
removed. Five-minute backlog warnings, EMF pending/dead-letter counts and Lambda errors
expose delayed delivery.
No network publish or per-voter application loop runs in the transition path.

The profile consolidation paths in `tdhLoop` and `delegationsLoop` transfer
pending allocations to the retained profile before migrating existing notices.
They lock only affected release headers; already delivered recipient rows stay
deleted when the pending cursor restarts. Both current primary reads and the
consolidation transaction's own writes are included in candidate discovery.

`VOTING_CREDITS_RETURNED` uses snapshot context, nullable actor/drop references,
existing vote preferences and live wave visibility. This deliberately survives
ordinary drop notification cancellation. Native-competition-capable push devices
receive links to the entry after a win or an edit, or to its competition after a
deletion or for a reason the build doesn't know. API V1/V2 map the additive cause
without hydrating deleted drops, and leave out a returned-credit notice whose
reason the running build doesn't know instead of failing the page. The EventBridge schedule
is disabled on deployment and activated only after the dependent frontend is
ready. See `ops/runbooks/voting-credit-returns.md` for activation and rollback.

## Local Memes calendar

Craft, subscription coverage and Help Bot calendar answers use the bundled, versioned Memes calendar instead of frontend HTTP calls. See [shared calendar maintenance](shared-memes-calendar.md) for canonical-source synchronization, rollout services and Athens/DST policy. Shared next/current/status queries also back the existing frontend API, preserving its routes and response shapes.

### Drop Forge calendar and environment policy

Launch planning imports the bundled [shared calendar](shared-memes-calendar.md), never
a frontend endpoint. Accepted managed ledgers store the calendar version, timezone
and UTC windows. Later code versions and Craft metadata updates preserve those windows.
The manual Launch UI reads saved phase times for an accepted launch.

`drop-forge.policy.ts` pins stage-specific network and contract bindings, receiver,
confirmations and gas ceilings. Deployment supplies the stage to API/handlers/indexer;
wallet/reporting identities remain in regional secrets. Launch and preparation keep
independent environment switches and default-Off UI controls. Signed-intent recovery
continues with launch execution Off. A receiver mismatch still blocks execution.

### NFT metadata history

`nftHistoryLoop` discovers history by creator contract and verified extension events, independently of transaction sender. Claim initialization, zero-address ERC1155 mint logs (including public paid mints), URI logs, and claim updates share one ordered decoder/planner. Direct zero-value calls to the creator contracts cover eventless top-level `setTokenURI` writes. Creator-scoped claim mappings come from verified initialization receipts and historical claim state, never from an assumption that claim ID equals token ID. Scheduled ingestion starts at the verified metadata initialization. Existing baselines are preserved until a reviewed repair. Finalized blocks are processed in up to five 200-block windows per invocation, with discovery split into 20-block chunks. The checkpoint advances only after every source transaction in a block commits; retries begin at the next block and repeat all transactions of an interrupted block idempotently. Completed block prefixes survive time-budget exhaustion or later failures. A failed decode, missing earlier baseline, or metadata fetch prevents advancement past its block. Unlisted claim logs incidentally present in a mint receipt are ignored; audit-explicit unlisted logs remain failures for review. Mapping and history writes for one scheduled source transaction are atomic and insert-only for baselines.

Claim updates use additive `nfts_history_events` storage keyed by Ethereum transaction/log identity. The legacy URI-keyed `nfts_history` table and its primary key are preserved. Settings-only updates retain an audit row with no Timeline description. The API combines both tables and suppresses a legacy row only when its transaction is represented by an event for that NFT. A return to an earlier URI remains a separate edit. Historical insertion reconciles the immediate successor diff with an optimistic snapshot check and transaction-scoped row locks.

Metadata downloads use the shared decentralized gateway catalog, validate every redirect, and enforce a streamed byte limit and one deadline across fallback attempts. Unsupported HTTPS origins fail the window for explicit policy review.

The explicit `dbMigrationsLoop` scope `nft-history-events` synchronizes only the new event entity. Required service order is schema creation, `api`, then `nftHistoryLoop`; no frontend contract regeneration is required because the history response shape is unchanged.

Manual `nft-history-replay` invocations reuse the event decoder and history processor with an isolated additive `nfts_history_replay_jobs` receipt/cursor table. Dry-run is read-only; apply is disabled by default and binds a UUID job to a reviewed manifest digest. Event writes and replay cursor advancement share a transaction, and bounded resume never advances the scheduled ingestion checkpoint. The explicit `nft-history-replay` schema scope creates only the job entity. No new scheduled service, queue, or public API is introduced. The additional manual mode `nft-history-source-replay` uses the same sender-independent source planner to recover missing claim mappings and Mint baselines, as well as edits. Its version-2 manifest and mode-qualified request prevent reuse of an old update-only job ID; existing version-1 jobs remain compatible. Dry-run uses an in-memory chronological overlay and writes nothing. Each approved source transaction commits its mapping/history changes and cursor together. The existing apply flag, finalized anchors, bounds, UUID identity and fresh-digest checks remain mandatory; source replay never registers the scheduled checkpoint entity. No additional schema synchronization or public API deployment is required once the original history event/job tables exist.

### NFT history corrections

Scheduled history starts with an Initialized record when the original metadata
URI is set. Claim initialization, direct creation and burn-and-redeem setup
provide that origin. Later issuance does not add a metadata Timeline entry.
The two historical V3 claims use their setup as origin and the later assignment
receipt to prove the token mapping. Claim URI updates can precede issuance.
A same-URI settings update stays in the internal ledger.

The manual `nft-history-repair` invocation reconciles one NFT from explicit
finalized source transactions. It replaces an audited Mint baseline with its
initialization transaction, preserving the original URI, and reconciles the
selected Edit sources. The reviewed digest, history fingerprint, apply gate
and job cursor protect the repair. The baseline change, event ledger writes
and job completion share one transaction. See the [backfill runbook](nft-history-repair.md).

### Private drop bookmarks

The API owns private bookmark writes, the paginated `/drops-bookmarked/` list,
and `/drops-bookmarked/status` count and optional per-drop state. These resolve
the authenticated owner independently of an active proxy, apply the owner's wave
read eligibility, and reuse the existing drop bookmark table. Private state is
not delegated or emitted as public activity. `ApiWaveMin.is_direct_message`
allows saved-message links to select the correct conversation shell. This runs
in `api`; no additional worker or schema deployment is required.

The authenticated `GET /v2/waves/{waveId}/all-mention-count` API previews the current
`@all` audience for creators and admins, reusing follower, visibility and notification
write filters without inserting notifications. The frontend confirms before posting.

## Competition lifecycle audit storage

`competition_lifecycle_events` records competition lifecycle, previous lifecycle,
actor and timestamp. Archive actions do not require or store a reason. Pause
reasons remain separately in `competition_pauses` and public pause history.
The explicit `dbMigrationsLoop` scope `competition-lifecycle-events` synchronizes
only the lifecycle event entity. Before removing its obsolete reason column,
deploy `waveDecisionExecutionLoop` and `api` so every writer omits the column;
drain old invocations for 900 seconds after the worker update and 30 seconds after
the API update, then synchronize that scope and deploy the frontend. The column's
stored values are intentionally discarded; rolling back older writers requires
recreating the nullable column first.

### All wave browsing

`GET /v2/waves/all` captures accessible non-DM root wave IDs in a shared Redis
snapshot, scoped to the read-context profile or guest, for 15 minutes. It includes
pinned waves and roots without metrics. Continuation reads preserve that ID order
and recheck visibility; activity cannot move IDs between pages. Subwaves remain
accessible through their parents. The API returns 410 for expired snapshots and
503 when shared storage is unavailable rather than silently truncating the list.
Deploy the `api` service before the frontend that consumes this additive endpoint.

Pinned wave order lives in `pinned_waves.position` per profile. The dedicated
`/v2/waves/pinned` endpoint returns readable root pins in saved order. Pin,
unpin, reorder and backfill serialize on the profile row. Reorder compares the
submitted prior list with the current readable list and reuses its positions,
so an inaccessible wave keeps its position. The All and Joined feeds retain
their own activity order.

## IPFS infrastructure management

IPFS has one production environment. `ops/ipfs/cloudformation/` contains plain
CloudFormation YAML, submitted directly to AWS; Python does not generate the
infrastructure descriptors. `production.py` orchestrates native change sets,
versioned artifacts, SSM, recovery, traffic changes and verification through the
explicit-dispatch `ipfs-manage.yml` workflow. Source/account guards and the checked-in
runtime switch precede AWS authentication; dispatch is restricted to reviewed
`main` commits and the protected `ipfs-prod` GitHub environment. There is no staging
IPFS deployment. Native CI fixtures create no AWS resources.

Stage 1 completed on November 11, 2026. `seize-ipfs-prod-adopted` owns the original
`6529ipfs` bucket, EC2 instance, exclusively used security group and entire shared
CloudFront distribution. The resources were verified `IN_SYNC`, retained and
protected with termination protection and a deny-all update policy. The separate
import authority has no runtime, content-write or DNS permissions. CloudFormation
post-import tagging required a deadline-bound provider update permission for the
shared CDN; that window is closed. The one-time import switch remains disabled.
The [adoption record](../ops/ipfs/adoption-record.json) preserves the exact source,
change set, identifiers and successful verification runs.

Stage 2 adds native production templates for private versioned recovery/artifact/
log buckets, dedicated OIDC/CloudFormation authority, a stable HTTPS ALB and immutable
replacement servers. The ALB references the existing wildcard certificate and
has separate writer/gateway target groups for two reusable slots. Only the inactive
slot may be registered; promotion changes listener weights and the active-writer
health alarm. The two canonical API/origin DNS A records move to guarded ALB
aliases without deletion. Record-set import is unsupported by the Stage 1 path,
so the controller manages those exact two UPSERTs with IAM name/type/action
restrictions. Shared CloudFront configuration and media/Arweave/S3 behaviors stay
at the adopted baseline.

Runtime candidates use encrypted retained disks, independent peer identities,
private loopback Kubo API/gateway endpoints, and HTTPS ingress restricted to the
ALB and previous writer. Managed writers also share a private HTTPS security group
that allows mutual handover and rollback on later replacements. Both private TLS
paths are checked before DNS or traffic changes; the original security group
remains frozen. Bootstrap installs current OS security updates; public TCP port
4001 stays closed until reboot validation, then preserves the original IPFS peer
service; raw RPC/gateway, SSH and UDP swarm ports remain closed. Their roles initially read existing S3 blocks without
write/delete access. Full recursive/direct pin restoration and immutable MFS reads
must pass before a role-only update permits Put. A reviewed patch to the pinned
S3 plugin validates repeated initialization writes by comparing existing bytes;
in read-only mode it sends no S3 Put/Delete. New writes, HTTPS/ranges/restricted
RPC and reboot persistence are then verified before the serving host changes.

The upload router uses a root-only Unix control socket and persistent epochs.
It tracks accepted source uploads to completion and forwards later uploads
synchronously to the verified replacement. Ordinary immutable uploads continue;
mutable `to-files` uploads wait until the final MFS directory is transferred.
Logical transfer unions pins so new uploads on either host survive promotion and
rollback. Private archives preserve recovery identities/configuration separately
from public-CID transfer objects; an open LevelDB is never copied. The original
nginx bridge supports cached-DNS clients and distinguishes the original ALB socket
peer from the restored client address, preventing loops and duplicate rate limiting.
Pre-reload nginx workers must drain before the final writer snapshot.

The production operation performs a real reverse handover and final promotion,
checks uploads through all IPFS/CDN aliases, preserves the CDN fingerprint and
requires healthy ALB/EC2 alarms. ALB/S3 access logs are private; alarms do not add an
SNS/email destination. The previous host, daemon and private recovery archive stay
available for rollback and cached-DNS traffic. No content deletion, garbage
collection, old-host termination, backend Lambda or frontend deployment is part
of this operation. Merging alone performs no deployment. The first migration must
complete and its evidence be recorded before runtime ownership is considered active.

Versioned deployment journals record change-set ARNs and SSM command IDs before
waiting. Interrupted runs reconcile those exact operations and persisted router/
MFS journals. Repeated rollback to an already active writer verifies it without
copying stale state. The earlier isolated candidate tooling remains for offline
contracts and cannot target the live resources; it is not the production workflow.
See the [IPFS runbook](../ops/ipfs/README.md) for operation order, authority,
ownership boundaries and recovery procedures.

### Shared Arweave recovery

Backend Arweave reads, SDK network queries and uploads share the endpoint registry
and recovery boundary in `src/arweave/`. Covered metadata, CSV/hash and media
consumers complete their content checks inside fallback attempts; generic byte
fetchers retain existing downstream format handling. The reusable upload engine preserves
TDH's transaction/chunk coordination and supports existing durable upload
checkpoints; retries never sign replacement transactions. NFT previews retain
bounded public-network fetching and add gateway failover and body-idle detection.
Expected size-policy rejection remains persisted without an individual operational
error. Exhausted genuine failures remain observable. No API/DB/queue contract
changes are introduced. See [Arweave recovery](arweave-recovery.md) for endpoint
ownership, per-operation budgets, deployment inventory and verification.

The shared backend Arweave transport does not change the separate CloudFront
`/arweave/*` origin. The checked-in CDN adoption template keeps a single
`arweave.net` origin and no origin failover group; runtime CDN behavior must be
verified separately before changing that infrastructure.

Unposted one-chunk file uploads, including saved resumes, retain inline signed data submission; an ambiguous
header acknowledgement requires chunk confirmation. Durable checkpoint waits
share the upload deadline, and CMS's existing row-lock/token fence protects
replacement attempts from late persistence. Raw gateway recovery preserves raw
bytes instead of resolving manifest indexes.

Subscription opening/history reads validate the journal's expected file hash
inside each gateway attempt. The subscription parity CLI uses the same gateway
registry and recovery engine while retaining serial request pacing and host
restrictions, including redirect checks. These readers introduce no new service
or schema; the daily journal verification hook remains part of
`subscriptionsDaily` and runs only once a journal source is bound.

NextGen metadata supplied by collection base URIs uses shared Arweave recovery
from both `nextgenContractLoop` and `nextgenMetadataLoop`; ordinary metadata
origins retain their existing same-URL retry policy. Distribution-photo reads in
API's GitHub publication flow use the same recovery boundary and validate complete
PNG/JPEG bodies before accepting a gateway. PDF embedding uses the image bytes
rather than a URL extension. Both paths remain bounded and retain final failures.

## Validator roster

Identities with an account on the 6529 Network's validator roster get a
validator badge: the API's `validator_since` on `ApiProfileMin`, `ApiIdentity`
and `ApiIdentityOverviewBadges`, present only while the identity is a
validator. An account is a wallet's own (an address account) or the
identity's own account, whose account word is its principal id. The roster
list has no public route, so the backend reproduces it from the chain's
state through the chain gateway (`chainGatewayClient.getState`):
`RosterScan` (0x0C16), each `CandidateAt[i]` (0x0C15) and `Roster[D]` (0x0C17),
and for each admitted account its `ValidatorAuth` (0x0C12), `KeyAuthAt`
(0x0C14) and `KeyAuth` (0x0C13) records. No validator or gateway change is
involved. The list stays reproduced until the gateway serves a day's own
list; the job will then read that list and drop its port of the rule.

`validatorRosterLoop` (hourly, reserved concurrency 1, named schedule
`validatorRosterLoop-<stage>-hourly`) pins one finalized height for all its
reads and stops while a weight scan runs. It takes the newest fixed roster
day: the chain fixes day D at 22:00 UTC on day D − 1 with the weights of the
scan before it, so a run soon after the fix reads the candidates the fix read.
A day already recorded (or older) ends the run after two or three reads. It
then reads every candidate, about 8 at a time (a list over 10,000 is refused
as a bad answer), leaves out those authorized after the fix's lease time,
which the fix never saw, except a renewal: one whose account is on the
recorded day just before (with that day not recorded, none is kept). An
account whose lease ran out just before the fix and that renewed after it
looks the same, so it keeps one extra day. Then it applies the validator's
`admits_at` (`src/validators/validator-roster.rule.ts`): keys and weight above
zero, the 7-day lease running at the fix's lease time (the slot before the
fix), and no exclusion through day D. The seat cap, one seat per
consolidation cluster and the slices are not reproduced, so each run logs its
count beside `Roster[D].accounts` and reports a difference to Sentry as a
warning when its count is below the chain's or more than 5 above it
(`MAX_REPORTED_COUNT_EXCESS`); the day is recorded anyway. For each admitted
account it then reads, at the same height and 8 accounts at a time, its
`ValidatorAuth.listed`, each `KeyAuthAt[(account, i)]` below it and that
key's `KeyAuth`: about four reads an account. A height the gateway drops
mid-run is pinned again and the run starts over. Missed days are not
backfilled: the chain keeps no past candidate state. The job reads
`CHAIN_GATEWAY_URL` like the other gateway users; its own setting,
`https://gateway.6529.io`, applies only where the shared secret names no
gateway. Public state reads need no key.

One transaction per day writes `validator_roster_days` (the day with its
counts, written even when the roster has no accounts),
`validator_account_days` (day, account; never updated or deleted) and
`validator_accounts` (account, `wallet`, `first_day`, `last_day`). The
roster day's `wallets` column holds the number of accounts recorded.
`wallet` is an address account's wallet, and null for an identity's own
account. `first_day` is the day the
account's keys were named: the smallest `KeyAuth.changedDay` among its keys
with status NAMED. A renewal that names the same key keeps that day, and so
does a key's move from a wallet to its identity. The job reads `KeyAuth`
through the gateway's state read (`/v1/state/<key>`), which every node
release since 0.31.1 serves with these fields. The gateway's validators
read gives the same date as a key's `namedDay` once a release carries it.
It is not the first
roster day, which comes a day or two later and which the chain keeps for
only about a week. A validator that replaced all its keys before the job
first recorded it is dated by the replacement. `first_day` only ever moves
earlier (`least` on each write), so a pause keeps the date. An admitted
account that holds no NAMED key fails the run: nothing is recorded for the
day, and no date is made up. So does a record the gateway doesn't give
(absent, or of a family its release can't decode): nothing is written, so
no stored date is blanked or moved later. `last_day` is the newest roster day the
account was on (`greatest` on each write). The tables are created by the
`validator-accounts` schema scope of `dbMigrationsLoop`; the rebuild check
keeps them (EXEMPT), as no source holds past rosters. A day recorded
wrongly is corrected by hand: delete its rows from `validator_roster_days`
and `validator_account_days`, then set each account's `last_day` to its
newest remaining day, deleting an account with none. A wrong `first_day`
never heals by itself, as `least` never moves it later: it is set by hand
to the chain's `KeyAuth` date. An account copied from `validator_wallets`
(see below) keeps that table's days: a hand fix keeps its row, its
`first_day` and its old `last_day`, even where its keys are newer.

Before the account tables the job recorded wallets only, in
`validator_wallets` and `validator_wallet_days` (the `validator-wallets`
schema scope), and left identities' own accounts out. Those tables stay in
place, no longer written, until they are dropped. A day recorded
then has no account rows, so it doesn't count as recorded; a day recorded
with no accounts at all does. The first run after the switch records the
newest roster day again, into the account tables, and the day keeps the
counts it was first recorded with. For its renewals that run reads the day
before from `validator_wallet_days`, each wallet as its address account, so
a late renewal of an address account is kept. The wallet tables never held
an identity's own account, so a late renewal of one is left off that day;
such an identity had no badge before the switch either. No identity's date
moves later at the switch. Each recording, while `validator_wallets`
exists, first copies every row of it whose address account has no
`validator_accounts` row yet, with its own `first_day` and `last_day`. A
wallet that left the roster before the switch keeps its date in its
identity's earliest day, and as it keeps its `last_day`, it shows no
validator the wallet tables didn't already show. A validator that replaced all its keys since the wallet tables
first recorded it keeps its old day: its new named day only moves the
copied `first_day` earlier. An account already recorded is never changed by
the copy. After the switch run the job needs neither wallet table: it reads
`validator_wallet_days` only for a day the old job recorded and the account
tables lack, and the copy finds every wallet already copied. So the wallet
tables can be dropped any time after the switch run; dropping them rules
out going back to the old job.

The API derives identities at read time through the chain's bindings, as the
identity chain mirror keeps them. An address account's wallet has an
`identity_chain_wallets` row (from AddressBinding) naming its principal; an
identity's own account is its principal id. `identity_chain_principals`
gives the principal's profile id. A wallet the chain binds to no identity
gives no badge, whatever 6529.io's consolidations say. So the badge depends
on the identity chain mirror keeping those two tables: in an environment
where the mirror has never run, no identity gets a badge. The delegations
loop runs the mirror from switch-on with `FEATURE_IDENTITY_CHAIN_MIRROR` on;
both come from the environment's secret, not the deploy config. The API reads the
mirror's current rows, not the bindings at the roster's height. While the
mirror is behind, a wallet bound since its cursor gets no badge yet, and a
wallet unbound or moved since then still shows under its former identity
until the mirror catches up. A mirror that stopped leaves its last rows,
and the badges follow them. When the bindings start again from the
import's start (on a relaunch of the chain), the mirror clears
`identity_chain_wallets` and reads them again, and badges drop until it
has caught up. It is one query, cached in
memory for 60 seconds (`src/validators/validator-badges.ts`): an identity is
a validator when one of its accounts' `last_day` is the newest recorded
roster day, and its `validator_since` is 00:00 UTC of the earliest
`first_day` among its accounts. A newest roster day more than one day
behind today counts as no roster, so badges go when the job stops
recording. A failed read answers "no validators" for 60 seconds and is
reported, except a missing table, which is only logged, so the badge never
breaks the profiles it rides on. Anonymous and placeholder authors carry no
badge.

Deploy order in each environment: `dbMigrationsLoop` with
`db_schema_scope=validator-accounts`, then `validatorRosterLoop` (in
production only after an administrator attaches
`ValidatorRosterProductionDeployment`), then `api` once the job has logged
`[RECORDED DAY`, before the next fix at 22:00 UTC. Until then the
API in place reads the wallet tables, and their newest day is still the
newest recorded. An API on the account tables before they hold that day
shows no badges, and so does an API on the wallet tables once the next day
is recorded. Roll the job and the API back together, never one alone. With
only the job back, the new API finds no account on the old job's next day.
With only the API back, the old API finds no wallet on the new job's next
day. Either way there are no badges from that day until both match. Once
the new job has recorded a day the wallet tables lack, a rollback of both
shows no badges until the old job records the next roster day, after the
next fix. The old job counts the days the new one recorded, and the old API
finds no wallet on them. A rollback on the switch day itself, before the
next fix, keeps the badges, as the wallet tables still hold that day. The
old job's first day after a rollback keeps no late renewals, as the day
before has no wallet rows, and identities that validate from their own
account lose the badge. Going forward again works like the switch: the old
job's days have no account rows, so the newest is recorded again, with
renewals from `validator_wallet_days`, and the wallets the old job added
are copied. The identity chain mirror must already run there
(`FEATURE_IDENTITY_CHAIN_MIRROR` on), or the API finds no validating
identity. Before deploying, a person checks in that
environment's database that the mirror is current. Its
`identity_chain_mirror_state` row `identity` has `bindings_next_height` set,
close to the gateway's finalized height (`/v1/status`), and an `updated_at`
(ms) from the last few minutes. `identity_chain_wallets` and
`identity_chain_principals` have rows.

### Completed 6529 Network profile reads

For identities on the 6529 Network, public identity detail responses copy
REP, NIC and level from the mapped principal's uncached head read. The shared
identity fetcher retains its authoritative semantics. Profile ratings start
at the ratings mirror cursor and history starts at the independent event
ledger cursor. The API reads the gateway feed with the mirror network id
and validates the finalized boundary, every subsequent parent link and the
head marker. It replaces each changed rating key before sorting and paging.
A zero removes the rating. Missing pages, changed cursors and unavailable
gateway reads leave the finalized view intact. A fresh request reconstructs
the branch, including after a same-height replacement. No provisional row
is written to the database or published as a notification.

Rating detail reads can project up to 10,000 feed records. Only a change
for the requested profile, direction and matter requires reading the base
positions. Outgoing REP supports up to 25,000 nonzero positions across
all categories. Other directions and matters support up to 10,000.
One extra row triggers the same finalized fallback as an incomplete
branch. No partial list contributes to scores or badges. These limits
do not cap the durable event history.

Profile logs preserve visibility filters and pagination across the finalized
event ledger and the request-local suffix. Ratings and identity details expose
`X-6529-Display: completed` when the canonical read succeeds, or
`X-6529-Display: finalized` when serving the existing fallback. The header
describes the displayed scores or events only. Available credit and permissions
remain authoritative on both paths.

Before a native identity has a site mapping, `GET /identities/{identity_key}/completed`
accepts its principal, handle or bound wallet. The response contains public
scores, a history principal and a canonical read stamp only. Clients must
discard it on failure, replacement or site resolution. Imported identities,
held or merged principals and existing site bindings are excluded. This
uncached lookup never grants access, resolves a session or writes a profile.

Waves uses its own switch and expected network. After the existing site
visibility checks, Wave REP, poll and competition responses can read
completed totals at one root per projection. Inconsistent reads, oversized
lists or timeouts preserve the existing response. A mixed feed shares a
16-page gateway limit across bulk and individual lookups. Exhausting it
discards the entire projection. Display routes send private, no-store
responses so a replacement at the same height takes effect on refresh.
Wave responses mark displayed totals with `X-6529-Display`. The value is
`completed` after a successful projection or `finalized` when the site response
is used. A response with separate projections from both sources uses `mixed`.
Competition leaderboards return `X-6529-Leaderboard-Order: finalized`.
The site still sets rank, row order and pagination, even when a completed
score crosses another score. A linked entry can leave the displayed page
before finality only when the same Decision at that root confirms its
withdrawal. Its card leaves with it. A masked row and its matching card stay
as the site returned them, without a network lookup. The remaining entries keep their ranks
and the cursor advances by the original page size. If withdrawals empty a
page, the API can follow up to two more authorized pages with the same
filters. A gap, conflicting read or exhausted continuation budget restores
the original site page. A refresh after rollback can show the entry again.
Winners, voter identities and settlement remain unchanged.

The Wave pending entries endpoint can return `rating` and
`real_time_rating` together for a visible submission in an unrestricted
public ranking. The API checks the entry, Wave and published Decision at
the same completed block and matches the site's configuration version.
It omits both values if it cannot verify that view. The optional checks
cover up to three Decisions per request and have a 500 ms budget.
Previews have no rank and do not enter the leaderboard's page count.

## Public peer Wave

The Wave peer API is disabled until an operator assigns one existing public,
unrestricted CHAT Wave in the deployment's database. The staging issuer
accepts exactly the two assigned QA accounts. Production uses its own signing
key, audience and epoch. Up to 128 devices can join that Wave. Device consent
never applies to another Wave.

Join links a post-only device grant to a direct account. Leave records a
withdrawal even when the publishing service is unavailable. A withdrawn grant
cannot rejoin. A fresh Join requires a fresh grant. Link and lookup return only
the device owner's consent information.

The API serializes each membership change and ticket redemption on the primary
database. Authenticated readers and publishers obtain short-lived, single-use
tickets through the checkpoint endpoint. The designated service redeems each
ticket using a signed request and returns a signed site observation. A generation
check can only invalidate an observation. It cannot authorize delivery. This
path uses the site's own Wave, session, profile and device records.
