# Verify Ethereum media reads for The Memes

The existing NFT indexer and S3 uploader recognize the reader in [memes-renderer.ts](../../src/media/memes-renderer.ts). A release alone leaves every URI unchanged. This check uses read-only calls. A collection owner decides separately whether to change a URI.

## Before a URI change

1. Compare the deployed reader address and runtime with the reviewed renderer build. Run the [mainnet reconstruction](https://github.com/6529-Collections/6529-thememes/tree/54c87a66addfc9d72b15ecd61cb1c998646b8cca/renderer) against the intended RPC service. Check each source document and JPEG hash. Simulating the runtime with a state override tests the data before deployment. Repeat without overrides to verify a deployment.
2. Test a full range with `chunks(3,"image",0,16)` at 3,000,000 gas. Expect 393,200 bytes before ABI encoding and about 787 kB of hex in the RPC response. Verify the last range too. A provider that truncates either response cannot serve this read.
3. Check the queue, dead-letter queue, provider throttling and duration before and after each group. Start with one card. Inspect the indexed document, original, scaled images and invalidations before expanding the group. Stop on repeated errors, growing backlog or mismatched hashes.

## Expected work

An old Arweave object tag differs from the SHA-256 tag. Expect the first refresh of cards 1 through 4 to replace up to four originals and twelve scaled images. Those cards have no video. Each changed document requires one JSON read and one file index read per file. An upload rechecks the index and reads up to 16 chunks per call. For the four JPEGs, expect 2, 4, 8 and 6 range calls respectively. A retry restarts that file. A matching nonempty original can avoid another download.

The [indexer](../../src/nftsLoop/serverless.yaml) runs one invocation at a time with 1,536 MB. The [uploader](../../src/s3Uploader/serverless.yaml) has 5,120 MB, a 900-second timeout and two concurrent invocations with one job each. Each process limits renderer RPC calls to two at once. A five-minute file budget stops new ranges between calls. An in-flight call and its retries can extend past the budget.

For a future video, rehearse download, upload and transcoding with that file and the target limits first. The 256 MiB descriptor ceiling permits 683 ranges and a full in-memory file. It does not guarantee that a given provider or worker can finish in time. A failed verification leaves the original unpublished. An unavailable verified original stops scaling. Keep the previous URI until the complete rehearsal succeeds.
