# Backend Arweave recovery

The audited backend Arweave network operations in the caller inventory below use
the shared subsystem in `src/arweave/`.
Canonical transaction identity and historical input URLs remain distinct from the
active gateway endpoints used to retrieve or submit that transaction.

## Scope of the shared transport

The inventory covers backend-initiated content reads, native SDK queries and
uploads for recognized Arweave references. Returning or storing an Arweave URL
is not an outbound request. Rebuild readers of the local files source also do
not contact public Arweave gateways.

The shared CDN is a separate request path. Its checked-in adoption template
(`ops/ipfs/cloudformation/adoption.yaml`) retains an `arweave.net` origin for
`/arweave/*`, without an origin failover group. This TypeScript helper does not
change that CloudFront behavior, and the template alone does not establish the
currently deployed CDN configuration. CDN origin failover requires separate
infrastructure work.

Generic byte fetchers rotate gateways for failed transport, HTTP status or body
reads. Downstream media-format checks only trigger another gateway when they
run inside the recovery callback; this change does not move every existing
format check. Claim media inspection and the S3 original-video mirror retain
their existing post-download handling. Metadata, TDH CSV, rememe media, CMS
publication and distribution-photo validation have their documented checks
inside their attempts.

## Ownership and active gateways

`gateways.ts` is the only active endpoint registry. Reads prefer ArDrive and
`gateway.ar.io` before the Arweave endpoints when recovering a failed input URL.
Native wallet, price, transaction and chunk operations use ArDrive and
`arweave.net`. The old `ar-io.net` and `turbo-gateway.com` addresses remain
recognized inputs but are not offered as active fallback candidates. They failed
DNS and TLS hostname validation, respectively, during the incident audit.
Do not disable TLS validation to make a candidate appear healthy.

`withArweaveFallback` is the compatibility entry point for content reads. A
callback must use its supplied abort signal and consume and validate the full
response before returning. HTTP error checks outside the callback do not trigger
failover. Unknown HTTP origins retain their existing fetch policy; IPFS handling
is unchanged. Every alternate content request still passes through the caller's
public-network/redirect validation, byte caps and content validation.
`createArweaveClient` provides SDK network reads through the same registry and
bounded recovery policy. Local signing and conversion do not contact gateways. SDK responses must be
buffered; `webstream` is rejected before making a request.
Status queries accept pending HTTP 202 or a validated HTTP 200 confirmation;
text mode validates parsed JSON while preserving the original response text.
Raw URL inputs retain `/raw/<id>` on each path-style alternate, bypassing
manifest index resolution as specified by the [gateway raw-data contract](https://docs.ar.io/build/access/fetch-data/).
Raw-mode recovery does not invent a transaction-subdomain endpoint; manifest
paths on ordinary transaction-subdomain inputs retain their existing meaning.
An explicit path-style raw input always derives `/raw/<id>` alternates, even
when the input includes a path suffix. That suffix is not treated as a manifest
path and is not appended to the raw endpoint. The original input is tried first.

## Upload identity and recovery

Caller-supplied tags are applied before signing, including subscription opening/history discovery tags. Gateway retries and saved resumes retain the original signed tags.

`ArweaveUploadSession` is the shared uploader, extracted from the existing TDH
engine. It signs once, submits the same public transaction header to each
required gateway, and retries identical chunk proofs and bytes. Each gateway's
header registration is coordinated before concurrent chunks. Explicit protocol
validation errors are terminal; transient failures rotate gateways and may get a
second round after a propagation delay. A `data_root_not_found` chunk response
invalidates that gateway's observed header registration so the signed header can
be submitted again. Late responses from older workers cannot invalidate a newer
registration. Only HTTP 200 acknowledges a chunk; other successful HTTP statuses
retry the identical bytes without advancing persisted progress. Header submission
still accepts HTTP 208, and resumed status probes accept HTTP 202 or an HTTP 200
confirmation with the expected shape.

The file-uploader facade preserves the SDK's inline-data path for an unposted
one-chunk transaction, including a restored checkpoint: `POST /tx` includes the
original signed transaction and data, and
HTTP 200 records complete progress. An ambiguous successful status, including
duplicate-header HTTP 208, requires separate chunk acknowledgement if alternate
inline submissions cannot establish acceptance. Saved checkpoints retain their
existing format. Known posted transactions resume through the header/chunk path
unless their data progress was already durably acknowledged. A known transaction status alone
never completes a saved chunk. TDH retains its existing header/chunk path.

Durable consumers checkpoint the signed transaction and original bytes before
submission and after each acknowledged step. They upload sequentially so the
persisted chunk index is a monotonic contiguous prefix. A resumed upload rebuilds
and verifies the signed data root; regenerated caller bytes never replace the
saved bytes. Each resumed gateway registers the original signed header before
receiving chunks; a prior acknowledgement does not establish gateway-local state. Re-registering the identical signed header at another gateway does
not create or sign a replacement transaction. A failed checkpoint stops work.
Checkpoint waits share the session deadline and receive its abort signal. A
cancelled wait cannot undo a database write already in flight: CMS retains that
lease while the write is pending and fences persistence under its existing
row-lock/token ownership check. A stale attempt cannot overwrite a replacement
owner's checkpoint. Successful checkpoints still finish before the next chunk.
The SDK's potentially hour-long internal upload retry loop is not used.

TDH records its signed transaction ID through an awaited callback before any
header or chunk submission. A failed or stalled marker write stops publication;
the callback is bounded by the same upload deadline. Daily exports and the
manual historic consolidated backfill retain their claim/marker guard while
using the shared upload engine.

TDH retains eight concurrent chunk workers and its 120-second total budget. The
shared file-uploader facade uses a bounded ten-minute budget for larger media;
this is separate from NFT preview timing. Network requests have a ten-second
attempt bound and a 64 KiB response cap, including resumed status probes and
gateway error bodies. Parent upload cancellation stops in-flight network requests and
backoff. No private signing keys are included in checkpoints or diagnostics. Provider
response diagnostics use only recognized codes or generated numeric peer summaries.

## NFT preview behavior

The existing size limits are preserved and still read from runtime configuration.
This change does not assume a production size override or increase a size cap.
The preview worker retains its 15-second per-hop response-header timeout,
90-second maximum overall download, and 120-second Lambda timeout. An Arweave
gateway gets at most 30 seconds within that download budget, leaving room for
alternatives. Body inactivity aborts an attempt after ten seconds by default.
`NFT_LINK_MEDIA_PREVIEW_BODY_IDLE_TIMEOUT_MS` is an optional positive integer
runtime setting, owned by `nftLinkMediaPreviewLoop`; unset means `10000`.
Existing download/header settings continue to apply.

A size rejection is a typed, persisted policy outcome and does not emit an
operational error alert. Existing source-and-size-policy cooldown checks prevent
immediate requeueing. Cached preview URLs are preserved by fenced failure writes.
Animation-to-image fallback remains available for its existing supported cases.
A gateway timeout or HTTP failure recovered elsewhere is not a terminal failure.
If recovery fails, the preview worker still persists and reports the final error;
failed persistence still rejects the invocation. Gateway attempts and recoveries
record only host, attempt, duration and fixed categories. Stalled-body diagnostics
also record received bytes; they do not publish arbitrary URLs, payloads or keys.

## Caller and deployment inventory

| Deploy unit                  | Arweave work                                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `nftLinkRefresherLoop`       | NFT metadata reads through the shared resolver HTTP helper                                                           |
| `nftLinkMediaPreviewLoop`    | Media downloads, idle detection, policy rejection handling                                                           |
| `api` (`seizeAPI`)           | CMS verification/upload, claim-media inspection, distribution-photo reads, health balance/price queries; API policies unchanged |
| `claimsBuilder`              | Claim-media inspection through safe fetch                                                                            |
| `claimsMediaArweaveUploader` | Source-media reads and shared uploads                                                                                |
| `nftsLoop`                   | Metadata reads and validation inside gateway attempts                                                                |
| `nftHistoryLoop`             | Metadata reads, including approved sandbox redirects                                                                 |
| `nextgenContractLoop`        | Collection-base-URI metadata reads for new and pending tokens, including Arweave URLs                                  |
| `nextgenMetadataLoop`        | Refreshes the same NextGen metadata through shared Arweave recovery                                                    |
| `s3Uploader`                 | Shared image/media retrieval                                                                                         |
| `tdhHistoryLoop`             | CSV retrieval, HTTP/body/CSV validation inside fallback                                                              |
| `rememesLoop`                | Source-media reads/probes and CSV uploads; includes `rememesS3Loop`, `rememesRefreshMetadataLoop`, `rememesFileLoop` |
| `subscriptionsDaily`         | Shared snapshot uploader; bundle also contains `subscriptionCoverageReconciliationLoop`                              |
| `overRatesRevocationLoop`    | Optional ratings-snapshot upload                                                                                     |
| `signedRecordLogLoop`        | Shared archival upload; bundle contains `signedRecordLogCloser` and `signedRecordLogArchiver`                        |
| `royaltiesLoop`              | Shared CSV uploader                                                                                                  |
| `teamLoop`                   | Shared CSV uploader                                                                                                  |
| `tdhLoop`                    | Shared upload engine with existing TDH budget/concurrency and pre-publication signed-ID marker                       |
| `populateHistoricConsolidatedTdh` | Manual historic consolidated backfill through the same guarded TDH upload path                                      |

No API schema, database schema, queue or event-payload change is required. These
units can roll out independently because no cross-service wire contract changes.
Recommended verification order is NFT refresher and preview, other read consumers,
upload consumers, then API. No schema deployment is required for this change.

Subscription opening/history reads also use shared recovery. Each gateway's
complete body must match the journal's expected SHA-256 before the attempt
succeeds; injected fetchers are still checked before parsing/loading. This is
used by the opening/rebuild CLI and the daily journal verifier once a journal
source is bound. Subscription parity's CLI uses the shared candidate registry
and recovery engine, retaining serial request spacing and validation of every
redirect. Its default file-host policy permits the central gateway registry and
recognized sandbox redirects; an explicit host allow-list still restricts the
candidates. Published-list CSV validation occurs inside the gateway attempt.
API/non-Arweave reads keep their existing same-URL retry behavior. The parity
CLI adds no Lambda deployment; the daily journal reader belongs to the existing
`subscriptionsDaily` deploy unit.

NextGen metadata uses the shared gateway policy for recognized Arweave URLs,
including native URIs. Each attempt consumes and normalizes the JSON and checks
the required name before accepting a gateway. Its Arweave download budget is
30 seconds overall and ten seconds per attempt. Non-Arweave metadata keeps its
existing three-attempt retry classification; its timeout includes reading the body.

Distribution-photo publishing uses shared recovery before building its GitHub
PDF. HTTP status, complete body reading and PNG/JPEG embedding validation happen
inside each attempt, with a 15-second overall budget and five seconds per Arweave
attempt. PDF images are identified by their bytes, so extensionless Arweave PNG
URLs work. Non-Arweave photos retain a single fetch and the 15-second bound.
Exhausted photo recovery stops before publishing files or saving a receipt.

## Verification and boundaries

Run `./bin/6529 exec jest --config scripts/arweave-jest.config.cjs` for the
DB-independent recovery, native upload integrity, caller and loopback transport
checks. The boundary test checks selected SDK creation/upload method names and
recognized SDK receivers calling `api.post` on `tx` or `chunk` outside the shared
subsystem. It is an AST guard, not an exhaustive detector of arbitrary direct
HTTP reads or submissions. The focused suite also includes the NextGen reader,
distribution-photo downloader and GitHub publication regressions; configurable
URL consumers still require caller tracing during audits. Caller tests cover JSON validation, policy failures,
content hashes, redirects, body-idle recovery, partial progress, lost responses,
terminal errors and bounded cancellation. These tests never submit live uploads.

After an independently authorized rollout, verify the previously failing NFT
metadata and media, including a real `READY` preview or accurate policy outcome.
Compare a full day of processing successes and final failures, accounting for
traffic, before evaluating Discord volume. Size-limit increases and broader
persisted backoff for ordinary failures remain separate follow-ups.

Malformed HTTP-200 responses are gateway failures: TDH history validates a
nonempty snapshot, required fields, block/date and JSON arrays before accepting
a response. Optional historical TDH columns retain their defaults. Rememe media
validates raster format and decodes the first frame, or checks a supported video
container, inside each gateway attempt. Later animation-frame failures retain
the existing derivative retry path. These changes preserve media byte limits
and terminal-failure reporting.
