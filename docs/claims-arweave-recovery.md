# Claims Arweave upload recovery

The claims worker uses the shared uploader introduced by PR #2587. This change preserves the existing decisions to reuse external Arweave/IPFS links and completed media. Only media which the existing workflow uploads enters recovery. No S3 objects or replacement source copies are created.

## Durable state

The nullable JSON column `minting_claims.media_upload_state` holds the claim input fingerprint, per-artifact source URL/content type/length/SHA-256, public signed transaction and acknowledged contiguous chunk prefix, and recovery counters. The worker stores neither wallet keys nor artwork bytes. Small metadata bytes are frozen separately so retries across issuance-month boundaries publish the exact original document. Metadata checkpoints support up to 750,000 decoded bytes.

Before posting a transaction, its checkpoint must commit. Each acknowledged chunk must commit before the next begins. A lost acknowledgement replays the same signed header or chunk. It never signs a replacement. Resume re-downloads the existing source and verifies its hash, byte count, signed data root, transaction signature, transaction ID, signer, content type and chunk bounds. Metadata source identity also pins the resolved meme/season values and completed media locations. Corrupt state or changed bytes fail closed. Input changes require a new explicit publication request.

Checkpoint and final-receipt writes require the current unexpired owner token on the writer. The worker awaits pending checkpoint writes before releasing ownership, including writes whose caller was cancelled. Completion atomically stores the final media and metadata locations and a verified metadata receipt. It clears publishing intent and releases the lease. If that commit's acknowledgement is lost, a duplicate either sees inactive intent or resumes the already-completed transaction. No new metadata transaction is needed.

## Publication and discovery

The claims worker posts a signed header and sends every chunk separately, even for a small JSON document. A successful header response or a confirmed block alone cannot establish availability. The worker downloads each uploaded file from a public gateway and compares every byte with its source. For reused Arweave images and animations it compares the transaction bytes with the fetched source. Retries skip this second download only when the transaction ID and source digest still match. Other external links and HTML remain references.

If all gateways fail the comparison, the worker sends a priority alert on the first failed check for each file. It keeps the claim in progress within the overall attempt and age limits. Read misses wait 10 seconds initially and up to five minutes on later attempts. They do not count toward the ten upload errors. The worker checks its remaining time before each download. For a file with a signed checkpoint, the next attempt replays the chunks once under the original transaction ID. Further attempts check availability without repeating a completed repair. A legacy file without a signed checkpoint can only be checked. For a persistent failure, check the alert's claim and transaction IDs, compare the gateway bytes and inspect the queue before retrying. Never discard an active checkpoint to force another upload.

The worker saves the verified metadata bytes, hash, signed header and card identity in the existing JSON column. It drops the media checkpoints on success. During discovery, `nftsLoop` first reads the collection URI on Ethereum. For The Memes it can use this receipt only when the contract, card and exact Arweave transaction ID agree. It checks the byte length, SHA-256, signed data root and signature. Older cards and missing or invalid receipts use the normal gateway path. Refresh still follows the current URI. The receipt does not establish permanent availability or replace an artwork archive.

## Timing and failure handling

- The worker has 8192 MB of memory, a 900-second timeout and two reserved concurrent executions.
- Each lease lasts the invocation's remaining runtime plus 30 seconds, up to 930 seconds. A hard kill cannot release it. A contender waits for its database-clock expiry instead of restarting an upload while the previous owner can still run.
- The worker stops upload work with 60 seconds reserved for cleanup. A new source fetch requires another 120 seconds for the existing fetch bound. Shared uploader session deadlines and parent cancellation preserve the last durable prefix.
- A progress-making deadline handoff requests redelivery after two seconds. Other recoverable failures use bounded exponential backoff with jitter, approximately 10–123 seconds. The SQS poller can add delay. These are eligibility times.
- The existing queue visibility stays 930 seconds for unhandled crashes. Controlled retries use `ChangeMessageVisibility` on the current receipt and return that message in `batchItemFailures`. They must never acknowledge unfinished work.
- Ten recorded upload failures, 128 owned attempts, or 24 hours exhaust automatic recovery. Progress-making deadline handoffs do not increment failures. Killed attempts without durable progress count as failures on the next acquisition.
- The queue's 200-receive DLQ backstop protects against transport/initialization failures independently of application counters. DLQ delivery remains an operator recovery case when the database or worker cannot run at all. The 200-receive bound fits within the queue retention period even for full-duration failures. A Lambda Errors alarm reports initialization failures, crashes and hard timeouts through the existing workload alarm topic.
- Terminal validation/protocol/checkpoint errors and exhausted budgets persist a failed state, clear publishing intent and issue a priority alert. Redelivery then performs no upload. Alert delivery remains best effort after the failure commit.
- An explicit admin retry resets recovery budgets while retaining signed transactions for unchanged inputs. With no checkpoint, NULL intentionally remains NULL and the worker initializes a complete fresh envelope. Automatic redeliveries cannot reset these budgets.

## Rollout and rollback

For installations with the recovery column and queue already in place, deploy the receipt reader in `nftsLoop` first and the worker in `claimsMediaArweaveUploader` second. Check a published card in Craft Claims. Confirm that the Arweave block, download and content checks all succeed. If a download fails, check another gateway and the priority alert before proceeding. A later outage can affect a previously verified file.

For a new installation, deploy `dbMigrationsLoop` first for the additive JSON column (the bounded `claims-media-upload` schema scope supports it), then `claimsMediaArweaveUploader`, then `api` for explicit retry-budget reset behavior. There are no OpenAPI, event payload or new environment-variable changes. Other shared-uploader consumers keep their existing embedded-source checkpoint behavior and session limits.

For a rollback, keep completed receipts in place with publishing disabled on those rows. The previous worker accepts only uploading and failed checkpoints. Before allowing a new request on that worker, verify that the API sets `status` to `uploading` and `newRequest` to true in the same update that starts publication. The existing API already does this. Never requeue a completed receipt directly. If the API predates this reset, keep the current worker in place until the API supports it.

Older claims workers cannot read compact checkpoints and can sign duplicate uploads during rollback. Complete active jobs with the recovery-aware worker, or disable consumption and preserve their checkpoints before rolling back. Do not clear checkpoints or redrive a DLQ into an older worker blindly. Leave the nullable column in place.

## Verification

`./bin/6529 exec jest --config scripts/claims-upload-jest.config.cjs` exercises compact checkpoint size with a 226 MB source, real local signing and transaction verification with mocked gateways. It also covers lost chunk acknowledgements, changed sources, metadata recovery, pending writes, retry limits, queue visibility, ownership loss, schema checks and link reuse. It submits no live Arweave transactions and uses no production data writes.
