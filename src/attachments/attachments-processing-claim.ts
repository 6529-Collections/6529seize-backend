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
