# Drop Attachments

Date: 2026-04-28

## What Attachments Do

Attachments let authenticated profile owners attach PDF and CSV documents to
drop parts. Each drop part can reference multiple attachments.

Attachments are uploaded through a dedicated attachment flow, stored privately
while they are being verified, processed asynchronously, and exposed only after
their status has been recorded.

Ready attachments are published as IPFS directory bundles. The API returns the
processed file URL when processing succeeds.

## Accepted Files

Accepted MIME types and extensions:

- PDF files
- CSV files

Upload file names must:

- use the extension allowed for the declared MIME type
- avoid path separators
- avoid NUL bytes
- avoid leading or trailing whitespace
- avoid dangerous executable-style extensions

Published IPFS file names are sanitized from the original file name.
Published file extensions are forced from the attachment type, so PDF
attachments publish as `.pdf` and CSV attachments publish as `.csv`.

## Size And Shape Limits

PDF:

- max file size: 25 MB
- max pages: 100

CSV:

- max file size: 50 MB
- max rows: 100,000
- max columns: 256
- max cell length: 256 KB
- max line length: 1 MB

## Upload Lifecycle

1. The client starts an attachment upload.
2. The backend records the attachment as uploading.
3. The client uploads file parts directly to private storage using signed URLs.
4. The client completes the upload.
5. The backend marks the attachment as verifying.
6. The backend waits for the malware scan result.
7. Clean files are sent to the processor.
8. The processor validates and processes the file.
9. The processor publishes an IPFS directory bundle and marks the attachment as
   ready.

If scanning or processing blocks or fails a file, the API exposes the attachment
as bad.

## Statuses

- uploading: upload has started.
- verifying: upload is complete and waiting for scan or processing.
- processing: the backend is validating and preparing the final artifact.
- ready: the processed artifact is available.
- bad: the attachment was blocked or failed.

Drops reference attachments by attachment id. Drop responses include each
attachment's id, file name, MIME type, kind, status, final URL when ready, and
error reason when the attachment is bad. They also include a safety object with
the normalized attachment safety state, scanner name only when a GuardDuty
result exists, public IPFS validation marker when applicable, and final payload
size and SHA-256 when known. The size and SHA-256 fields can be null while an
attachment is pending or when a terminal failure happens before processing
records final artifact metadata.

Only files uploaded through this attachment pipeline can show "Scanned and
validated" in clients. External file links are not scanned by 6529 and must not
reuse this safety label.

## Security Measures

Authentication and ownership:

- all attachment endpoints require an authenticated user
- upload initialization requires an existing profile
- attachment lookups only return attachments owned by the authenticated profile
- signed upload part URLs are issued only after the backend verifies the
  requested storage key belongs to an attachment owned by the authenticated
  profile
- upload completion verifies both attachment ownership and that the submitted
  storage key matches the key recorded for that attachment
- drop create/update validates that referenced attachments belong to the drop
  author
- drop create/update rejects duplicate attachment references in a drop part
- blocked or failed attachments cannot be used in drops

Private ingest:

- original uploads go to private storage
- keys are scoped under the runtime environment, profile id, and attachment id
- original private files are not returned as public URLs
- clients upload directly to private storage using short-lived signed upload
  URLs

Malware scanning:

- new private uploads trigger malware scan orchestration
- the backend waits for the GuardDuty malware scan result
- files with no threats found continue to processing
- files with threats found, or files GuardDuty cannot support, are blocked
- scan timeout, access denied, or failed scan states fail the attachment
- status transitions use conditional updates so stale retry messages do not
  overwrite newer attachment states

Processing retries:

- a processing claim older than the processor's 900-second timeout plus a
  10-second margin belongs to an invocation that ran out of memory or time; a
  delivery up to the second of a processing message takes it back with a
  conditional update, so only one wins, and from that message's third
  delivery on such a claim fails the attachment. The limit is per message: a
  new processing message (see below) starts its own count and may take the
  claim back again
- a delivery that finds a younger claim is retried later rather than dropped;
  the very last delivery, which SQS does not retry, waits up to two minutes for
  a claim that is about to pass that age
- on the last two deliveries of the `attachments-processing` queue (its
  `maxReceiveCount` is 10) an abandoned claim fails the attachment instead of
  being processed again, and an operational failure on the last delivery fails
  it instead of returning it to verifying
- the orchestrator queues a new processing message for an abandoned claim
  only when an orchestration event (an object-created event or an
  orchestration retry) arrives for that attachment. It then releases the
  claim back to VERIFYING with a conditional update and a status
  notification, so the new message claims it as usual (a processor that took
  the claim back first keeps it)
- a processor that crashes on the last delivery leaves no message to finish
  its claim. After its own work, every orchestrator invocation (any upload or
  orchestration retry, from anyone) fails up to five PROCESSING attachments,
  oldest first, untouched for 24 hours. With on-time deliveries a processing
  message lives at most the queue's `maxReceiveCount` times its 930-second
  visibility timeout (about two and a half hours), but a backed-up queue
  (throttling or an outage) delivers late, and failing an attachment whose
  message is still waiting is worse than leaving a dead claim for a day. A
  queue configured to live longer than 24 hours raises the cutoff to its
  deliveries times the visibility timeout, plus 30 minutes. The sweep uses
  the same conditional transition and status notification, and a failure of
  it is logged without affecting the invocation. A larger backlog clears over
  several events
- the sweep never fails an attachment requeued by the same invocation: the
  release above takes it out of PROCESSING, and the sweep also skips the
  invocation's requeued attachments in case the release did not apply. Once
  released, no other invocation's sweep can fail it either; only a
  concurrent sweep whose update lands between another invocation's requeue
  and release, on a claim already a day old, still can
- this recovery depends on attachment activity from anyone, not on a timer:
  with no uploads or orchestration retries, a stale attachment stays
  PROCESSING until the next event. A scheduled sweep is a planned follow-up;
  until then, operators can recover stale claims by hand (below)
- each IPFS add is aborted after 120 seconds, response included

Recovering stale processing claims by hand (times are epoch milliseconds; the
cutoff is now minus 86,400,000, that is 24 hours; to retry one claim
instead of failing it, send the `attachments-orchestration` queue a retry
message for that attachment itself, in the format below, once its claim is
older than 910 seconds):

1. Find them:

   ```sql
   select id, owner_profile_id, updated_at
   from attachments
   where status = 'PROCESSING' and updated_at < :cutoff
   order by updated_at;
   ```

2. Either fail each with the sweep's conditional update (this sends no status
   notification; the owner sees the failure on the next read):

   ```sql
   update attachments
   set status = 'FAILED', verdict = 'PROCESSING_INCOMPLETE',
       error_reason = 'Attachment processing did not finish. Upload the file again.',
       updated_at = :now
   where id = :id and status = 'PROCESSING' and updated_at < :cutoff;
   ```

   or trigger orchestration events so the sweep does it, with notifications:
   send the `attachments-orchestration` queue a retry message for an
   attachment that is already READY, which the orchestrator leaves alone:
   `{"attachment_id":"<id>","original_bucket":"<its original_bucket>","original_key":"<its original_key>","upload_attempt":0,"scan_attempt":0}`.
   Each message fails up to five stale claims; repeat until the query in
   step 1 returns nothing.

PDF validation:

- PDF signature must be valid
- encrypted PDFs are blocked
- JavaScript, auto-open actions, launch actions, embedded files, rich media,
  XFA, submit forms, and similar risky markers are blocked
- file size and page limits are enforced
- PDFs must parse successfully and have a parser-readable page count
- before pdf-lib inflates object and cross-reference streams, validation
  inflates each with a bound: 16 MiB per stream and 32 MiB per document; a PDF
  over either, or whose object streams use a filter other than Flate or end
  before their final compressed block, is blocked. Content and image streams
  are not inflated during validation
- each PDF is validated in a child process of its own, discarded afterwards,
  so pdf-lib's module-level pools (names and references) never outlive one
  document; the process gets its own 384 MB heap limit (a worker thread's
  limit would be overridden by the heap flag the Lambda runtime sets), only
  the executable and native loader paths of the environment (no credentials
  or Node options), and a five-minute limit. Running out of heap (V8's report
  at the end of its stderr, or an abort) or time blocks the PDF instead of
  crashing the processor. The child peaks at about 585 MiB at that heap
  limit, which with the processor itself stays under its 1 GiB. On Lambda a
  missing validation bundle fails validation operationally; tests and local
  runs validate in process instead. attachmentsProcessor and
  artworkDocumentationProcessor bundle the validation entry
  (`pdf-validation-worker.js`) next to their handler
- pdf-lib keeps every object reference it creates in a pool it never empties;
  validation gives it a pool of its own, dropped afterwards, and blocks a PDF
  that names more than 500,000 distinct objects (cross-reference tables and
  streams, object headers and references alike)
- PDF files are validated and then published as the original PDF bytes when
  they pass validation

CSV validation and rewriting:

- binary-looking files are blocked
- NUL bytes are blocked
- UTF-8 decoding is required
- file size is enforced before and during download from private storage
- row, column, cell, and line limits are enforced
- spreadsheet formula injection is mitigated by prefixing formula-like cells
  with a tab
- output CSV cells are quoted
- the published CSV is rebuilt from parsed rows instead of publishing the
  original uploaded CSV bytes

Public artifact packaging:

- final artifacts are uploaded to IPFS with directory wrapping
- public-safe metadata is included with the artifact
- metadata includes declared MIME, detected MIME, SHA-256, size, owner profile
  id, original file name, published file name, and verdict
- SHA-256 and size are calculated from the final published payload

## Real-Time Updates

Attachment status transitions are sent over WebSocket as
attachment status updates.

Updates go to:

- the attachment owner
- online listeners subscribed to waves where the attachment is referenced

The WebSocket payload uses the same attachment shape as the REST API.
