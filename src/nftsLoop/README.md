# nftsLoop

This loop keeps NFT rows current and drives S3 media processing.

## Entry points

- Lambda handler: `src/nftsLoop/index.ts`
- Core logic: `src/nftsLoop/nfts.ts`
- Audit precheck: `src/nftsLoop/s3-uploader-audit.ts`
- Outbox publisher: `src/nftsLoop/s3-uploader-outbox.publisher.ts`

## Gradient renderer

The Gradient collection can opt into its [Ethereum reader](https://github.com/6529-Collections/6529-gradient/tree/f8eab0d684674a8867c9174cc6eb216e13b0e337/renderer).
This code does not change the collection's base URI. Only its original contract,
IDs 0â€“100 and the exact `web3://<reader>/tokenJSON/<id>` path select the reader.
The decimal ID must match the token being refreshed.

The loop reads the display document with `tokenJSON`. It keeps the top-level
`metadata_contract` and `onchain:` image reference in the stored JSON.
The image worker calls `metadata(id, "image")` on the fixed reader and checks
the bytes before saving the original or resizing it. The audit and the worker
use the same SHA-256 as the media tag. The [hash list](../media/gradient-image-sha256.json)
follows token order and comes from the [art inventory](https://github.com/6529-Collections/6529-gradient/blob/f8eab0d684674a8867c9174cc6eb216e13b0e337/deployments/art.json).
Use `gradient-svg/NNN.svg` for stills and `gradient-gif/050.gif` for the animation.

The worker needs Ethereum mainnet RPC access. The full GIF call needs a gas
limit of 16,777,216 and a response limit above 5.5 MB. A provider error or
hash mismatch fails the job. Monitor the uploader queue before treating a
successful metadata refresh as evidence that the images are available.
Stills use SVG originals and WebP previews. All four sizes of #50 use GIF.
If the URI ever returns to the historical gateway, keep both workers on this
version until refresh and audit finish. The gateway originals use lowercase
`.png` and `.gif`. Scaled keys use uppercase `.WEBP` and `.GIF` on both paths.

## Modes

`nftsLoop` runs in three modes. The mode is passed in the Lambda event as `mode`.

### `discover` (on-chain)

1. Calls `tokenURI/uri` on-chain for next token ids per configured contract.
2. Fetches metadata for discovered NFTs.
3. Marks discovered rows as changed + mediaChanged.
4. Saves changed NFTs.
5. Builds S3 jobs only for newly discovered NFTs.
6. Saves S3 jobs into outbox rows in the same DB transaction.
7. Publishes pending outbox rows to SQS.

### `refresh` (on-chain)

1. Iterates existing NFTs from DB.
2. Calls `tokenURI/uri` on-chain.
3. Refetches metadata when URI changed or metadata missing.
4. Sets `mediaChanged=true` only when media fields were rehydrated.
5. Saves changed NFTs.
6. Builds S3 jobs only for NFTs with `mediaChanged=true`.
7. Saves jobs to outbox in the same DB transaction.
8. Publishes pending outbox rows to SQS.

### `audit` (DB + S3, no on-chain)

1. Loads current NFT rows from DB.
2. Builds possible S3 jobs per NFT.
3. Pre-checks S3 keys (existence + tx-id match).
4. Enqueues only missing/stale jobs directly to SQS.
5. Exits early (no discover/refresh path).

Notes:
- `audit` does not call on-chain `tokenURI/uri`.
- `audit` does not use outbox.
- Audit precheck concurrency is `S3_AUDIT_CHECK_CONCURRENCY` (default `25`, bounded `1..50`).

## S3 uploader pipeline

1. `nftsLoop` decides what jobs should exist.
2. Jobs go to SQS:
   - `discover/refresh`: via DB outbox + publisher
   - `audit`: directly after precheck
3. `s3Uploader` worker consumes one job.
4. Worker loads NFT by `(contract, tokenId)`.
5. Worker processes only requested variants.
6. Worker re-checks S3 and skips valid existing objects.

## Outbox (discover/refresh only)

Outbox prevents losing work when DB writes succeed but queue publish fails.

- Entity: `src/entities/IS3UploaderOutbox.ts`
- Table: `s3_uploader_outbox`
- Status flow: `pending -> published`
- Failed publish increments `attempts`, stores `last_error`, retried on next run.

## Scheduling

Current schedules in `src/nftsLoop/serverless.yaml`:

- `discover`: every 1 minute
- `refresh`: every 10 minutes
- `audit`: every 1 hour

## Logging

Log lines include mode in prefix, for example `[AUDIT]`.

In `audit` mode:
- One line per NFT: scanned/enqueued/no action jobs.
- One summary line per collection.
- One final overall summary line.

## Source note

This README summarizes `docs/s3-uploader-rework.txt` and current implementation in this folder.
