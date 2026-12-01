# Chat video previews

During a drop-video upload the frontend attempts one frame from the local file
while its multipart data transfers. There is no extra upload step in the UI.
The API stores a validated device JPEG before completing the video object. The
converter creates JPEG previews only when that device image is unavailable;
HLS/MP4 conversion continues in either case. Chat uses the still image without
loading video before Play. NFT and submission page playback policies are unchanged.

## Upload and storage contract

The optional `video_poster_base64` multipart-completion field contains a JPEG,
without a data-URL prefix. The client seeks to one second, or halfway through a
sub-second clip, fits the frame within 640 by 640 pixels without upscaling, and
uses JPEG quality 75. Capture stops after eight seconds, cancellation, or app/tab
backgrounding; unsupported codecs and encoder failures omit the field. Parts
transfer concurrently with capture. Completion waits for the attempt to settle.

After checking upload ownership, the API rejects non-canonical base64. A raw
base64-length check limits allocation before decoding; the decoded 128 KiB
compressed limit is authoritative. It checks the JPEG signature before dimension
parsing, validates 640 by 640 dimensions, then decodes and re-encodes the JPEG
at quality 80 to strip client metadata. JPEG APP1 metadata (including EXIF and
XMP) is rejected before dimension parsing, including duplicate blocks and blocks
after scan data, so conflicting or unrecognized display transforms cannot be
discarded accidentally. Such uploads use the converter's automatically rotated
preview instead. Unknown or truncated marker codes and invalid segment lengths
are rejected rather than using their claimed lengths to skip more input. A
segment's payload is data, so APP1-shaped bytes inside another segment are not
interpreted as display metadata. Normal canvas captures already contain oriented
pixels and do not require APP1 metadata. It confirms the multipart upload still
exists before writing. Both S3 operations share a three-second deadline. Invalid
images, failed storage, and missing device images leave video completion usable;
the converter remains the fallback. Oversized request fields are rejected by the
request validator. Device posters are restricted to generated per-upload drop
video keys; wave media, distributions and attachments do not use this flow.

The poster write deliberately precedes multipart completion: completing first
could trigger conversion before the device image exists and post a video without
its preview. Only clients supplying a device JPEG incur these two S3 calls;
their combined wait is bounded to three seconds, after which video completion
continues with backend capture. The converter reuses its S3 client across warm
invocations and skips device-poster lookups for legacy drop paths, which cannot
receive device posters through the API. Those paths use backend capture.

API fallback emits one warning from `DEVICE_VIDEO_POSTER` with event
`device_video_poster_fallback` and stage `validation`, `pending-upload`, or
`storage`. These bounded fields distinguish failed image validation, upload
lookup and image writing without logging JPEG bytes, keys or raw error details.
Use warning counts by event/stage to investigate device-poster loss; this
best-effort path does not add a separate metric publisher or fail video posting.

For `drops/<author>/<upload-uuid>/<name>.<extension>`, the API writes
`renditions/drops/<author>/<upload-uuid>/<name>/poster/<name>_device.jpg`
with `Content-Type: image/jpeg` and metadata `chat-video-poster: validated-v1`.
The API awaits the poster write before issuing multipart completion, which
triggers the video-created event. The worker
checks this image's type, length and validation marker; a failed lookup generates
the backend preview instead. The two image paths are independent and cannot
overwrite each other. The uploaded original video is immediately playable;
HLS/MP4 renditions still arrive asynchronously.

Fallback is selected from S3 state when the conversion job is submitted. A
successful HEAD with the validation marker omits backend JPEG capture for that
job. HEAD is best effort: an unavailable lookup generates backend JPEGs even if
the device poster exists, and the frontend continues to prefer the device image.
Redelivery rechecks that state, but does not promise a replacement job within
MediaConvert's token-deduplication window. S3 existence does not prove public
CloudFront delivery. A later CDN error
can therefore leave this video without a visible poster until public delivery
is repaired. The frontend's bounded retries do not request backend regeneration.
This follows the device-first design and avoids generating duplicate previews
for successful device uploads. Verify public device-JPEG delivery during rollout;
persistent delivery failures require repair of the CDN/object access path.

The backend fallback captures the first frame and a frame at one second with
`MaxCaptures: 2` and a one-frame-per-second interval. Its keys are
`<name>_poster.0000000.jpg` and `<name>_poster.0000001.jpg` in the same poster
folder. JPEG quality 80 and automatic rotation retain proportions within 640 by
640. Short clips can have only the first capture. A clip still black at the
selected time can still have a black preview.

The frontend derives these URLs from the owned original upload URL; no poster
URL is added to the upload response or database. It prefers the device JPEG,
then the backend one-second image, then the legacy first image. A successful
device or later backend image stops probing. Missing images get at most 20
lookup cycles, backing off to one cycle per minute while visible and active;
each cycle checks at most three keys. Legacy first-frame images get at most
four additional cycles. Play remains available throughout. Device success
normally gives chat a poster as soon as the video is posted; CDN errors or
backend fallback can delay its appearance without requiring refresh within
the retry window.

## Conversion and deployment

The worker reads `MC_DROPS_VIDEO_TEMPLATE_NAME`, preserves its codec, audio,
and group settings, preserves input-selector settings except for forcing
`VideoSelector.Rotate` to `AUTO`, replaces the existing HLS/MP4 destinations,
and conditionally appends a fully specified JPEG group. The existing regular video outputs
remain in the same job because MediaConvert requires them for frame capture.
The shared AWS template is not modified. An incompatible/missing template
fails before job submission and uses the existing Lambda retry/error path.
The template must contain exactly one nonempty HLS group and one nonempty
FILE group for MP4 renditions. Additional or duplicate groups are rejected
before submission rather than sharing output destinations.

The deployed template, bucket, and bucket region are captured before shared
secret loading and retained for warm invocations.
`S3_BUCKET`, `BUCKET_REGION`, and `MC_DROPS_VIDEO_TEMPLATE_NAME` must be
provided by the function's Serverless environment configuration at cold start;
they must not be moved solely into the shared secret. `MC_ENDPOINT` and
`MC_ROLE_ARN` continue to come from the existing `prepEnvironment` secret-loading
path. The template-scoped policy intentionally attaches to the existing shared
`lambda-vpc-role`; other users of that role also gain read access to this one
template. The role ARN and policy role name identify the same configured account.

Each EventBridge event ID produces a stable 64-character job request token.
MediaConvert deduplicates repeat submissions within its one-minute idempotency
window. Keys come from the upload service's generated author/upload UUID path
and sanitized filename, and are passed as opaque S3 keys.

Before any MediaConvert call the worker bounds the work per object
(`video-conversion-admission.ts`). It HEADs the object and skips it when it no
longer exists, when a later write replaced the version the event announced, or
when it is larger than `DROP_VIDEO_CONVERSION_MAX_BYTES` (default 2 GiB; the
event's reported size is used if HEAD is forbidden). Each started job is
recorded in a small per-key ledger object under `_video-conversion-ledger/v1/`,
written only with S3 conditional writes so concurrent events for one key cannot
both pass. A version (key + ETag) gets one job: a repeated PUT of identical
bytes, or another event for it, is skipped, while a redelivery of the same
event may retry its own submission. At most
`DROP_VIDEO_CONVERSION_MAX_JOBS_PER_KEY` jobs (default 3) start per key within
`DROP_VIDEO_CONVERSION_JOB_WINDOW_HOURS` (default 24). Skips log
`[VIDEO_CONVERSION_SKIPPED]` with the reason. NFT link preview videos under
`drops/nftlinkvideos/` are converted like uploads: clients play their
renditions through the same `/drops/` rendition convention. Converted
extensions are `.mp4`, `.mov`, `.qt`, `.avi` and `.webm`. An optional
`MAX_VIDEO_CONVERSION_SECONDS` (a positive whole number, unset by default)
converts only that many seconds from the start of the file, through an input
clip counted from zero; unset, the whole video converts as before.

Chat videos uploaded while `DROP_MEDIA_SANITIZE_VIDEOS=true` complete into the
private drop-media ingest bucket and are published later by `dropMediaSanitizer`
after their metadata is stripped. Their device poster is still stored at
completion, before the video exists at its public key: the pending-upload check
lists the parts of the private multipart upload instead of the public one, and
the poster is written next to the public key as before. Conversion therefore
finds the device poster when the sanitizer publishes the video. Objects the chat
media backfill rewrites in place carry `metadata-backfill-run` user metadata and
are skipped (`backfill_rewrite`): they hold the same frames, so their existing
renditions and posters stay.

Before enabling this frontend, deploy the converter and its policy, then the
API completion handler. The converter's existing shared `lambda-vpc-role`
policy gains `s3:GetObject` and `s3:PutObject` for device-poster keys and
`s3:ListMultipartUploadParts` for drop originals, alongside template-read access.
The API deployment reuses its existing function and execution role. There is
no separate pre-rollout API-role inspection gate for this change. Poster
lookup/write failures retain normal video completion and backend fallback.
During IAM propagation, a failed converter HEAD can temporarily generate backend
JPEGs alongside an existing device poster. The frontend still prefers the device
poster; this safe fallback does not block uploads or require a new rollout gate.

Existing endpoint, execution role, template, bucket, and region configuration
remain required. The conversion bounds above are set in the function's
Serverless environment; there are no new services, queues or migrations. The
HEAD of drop originals and the reads and conditional writes under
`_video-conversion-ledger/` use the shared execution role's existing access to
the media bucket (its attached managed policy); the function's inline policy is
unchanged, because deployments may not change policies on that shared role.
The converter remains a shared-media, staging-only service under the current
catalog; API deployment follows the ordinary environment catalog.
Keep the converter deployed before API/FE so clients without a usable device
poster still get fallback capture. Old clients omit the optional field. An
older API may reject it, so deploying frontend first is unsupported. Rolling
back capture does not remove already-stored images. Check template lookup and
public JPEG delivery during rollout.

Before release, use separately authorized uploads to verify the live storage
contract with the accompanying frontend:

- With supported desktop/mobile uploads, confirm the completion request includes
  a bounded JPEG, the validated device object exists before completion returns,
  chat shows it without refresh, and the conversion job retains HLS/MP4 while
  omitting the capture group. Include portrait/rotated preview/playback geometry.
- With device capture omitted or deliberately unavailable, confirm backend job
  completion, playable HLS/MP4 and both long-clip JPEGs. Verify sequence 1 is
  preferred and missing posters do not start downloading video.
- With device capture omitted for a sub-second clip, confirm job completion and playable video renditions.
  Verify the emitted sequence-0 JPEG is displayed without refresh when sequence 1
  is absent, and that video is not fetched before Play. Observe that preferred-key
  retries stop within the configured four additional checks after fallback loads.

Unit tests guard submitted capture settings; they do not prove frame numbering,
timestamps, the account's live template, IAM permissions, or service acceptance.
Live verification of the long and sub-second cases remains required during rollout.

## Existing videos

Deploying this change does **not** enumerate or backfill existing uploads.
Their existing video renditions still play. A separate, explicitly authorized
backfill can replay selected original video keys through the updated worker;
this re-runs the whole conversion job, replaces the existing video renditions,
and incurs conversion cost. An authorized backfill needs its own plan for
protecting existing renditions; replacement is not atomic across the HLS/MP4
output objects. Do not replay rendition keys or copy/overwrite originals merely
to generate S3 events. Check for an existing preferred preview first,
bound the selected originals, and retain submitted job IDs before any retry.
There is no automatic backfill or scheduled replay in this PR.

Reference: [AWS frame capture outputs](https://docs.aws.amazon.com/mediaconvert/latest/ug/file-group-with-frame-capture-output.html).
See also [MediaConvert idempotency](https://docs.aws.amazon.com/mediaconvert/latest/apireference/idempotency.html).
