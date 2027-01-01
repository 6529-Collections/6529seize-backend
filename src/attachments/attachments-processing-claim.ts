import { Time } from '@/time';

/** The attachmentsProcessor function timeout (see its serverless.yaml). */
export const ATTACHMENTS_PROCESSOR_TIMEOUT_MS = Time.seconds(900).toMillis();

/**
 * A PROCESSING claim at least this old was written by an invocation that the
 * function timeout has already ended (it started before writing the claim);
 * the margin covers clock differences between Lambda hosts.
 */
export const ABANDONED_PROCESSING_CLAIM_MS =
  ATTACHMENTS_PROCESSOR_TIMEOUT_MS + Time.seconds(10).toMillis();

/**
 * The last delivery that takes back an abandoned claim and processes the file
 * again; a later one fails the attachment instead, so a file that keeps
 * crashing the processor is not retried up to eight times. Validation and
 * upload are bounded (25 MiB PDF, 50 MiB CSV, a decompression budget and a
 * 120 s IPFS timeout), so repeated crashes point at the file. A crash usually
 * gets one more attempt this way, but not always: a claim that took 20 s or
 * more to write is not yet abandoned when the second delivery arrives, and
 * duplicate messages use up deliveries too.
 */
export const LAST_ABANDONED_CLAIM_RETAKE_DELIVERY = 2;

/** The processing queue's redrive maxReceiveCount (see its serverless.yaml). */
export const DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT = 10;

/** The deployed redrive limit, which serverless.yaml passes to the processor. */
export function attachmentsProcessingMaxReceiveCount(): number {
  const configured = Number(
    process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT
  );
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;
}

/** Claims written before this instant belong to ended invocations. */
export function abandonedProcessingClaimBefore(now: number): number {
  return now - ABANDONED_PROCESSING_CLAIM_MS;
}

/** What a failed abandoned claim records, for the owner and for operators. */
export const ABANDONED_PROCESSING_FAILURE = {
  verdict: 'PROCESSING_INCOMPLETE',
  error_reason: 'Attachment processing did not finish. Upload the file again.'
} as const;

/** The processing queue's visibility timeout (see its serverless.yaml). */
export const ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS =
  Time.seconds(930).toMillis();

/** Polling delays between a message becoming visible and its next delivery. */
const PROCESSING_MESSAGE_DELIVERY_MARGIN_MS = Time.minutes(30).toMillis();

/**
 * On-time deliveries end within the queue's deliveries times its visibility
 * timeout (about 3 hours), but a backed-up queue (throttling, an outage)
 * delivers late. A claim stuck for a day costs far less than failing one
 * whose message is still waiting, so the sweep never fails a younger claim.
 */
export const MIN_ORPHANED_PROCESSING_CLAIM_MS = Time.hours(24).toMillis();

/**
 * A claim untouched this long is taken to have no processing message left:
 * each delivery hides its message for the visibility timeout and every take
 * of the claim rewrites it. At least MIN_ORPHANED_PROCESSING_CLAIM_MS.
 */
export function orphanedProcessingClaimMs(): number {
  return Math.max(
    MIN_ORPHANED_PROCESSING_CLAIM_MS,
    attachmentsProcessingMaxReceiveCount() *
      ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS +
      PROCESSING_MESSAGE_DELIVERY_MARGIN_MS
  );
}
