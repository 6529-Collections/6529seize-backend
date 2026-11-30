import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  PdfContentViolationError,
  validatePdfContent
} from '@/attachments/pdf-content-validator';
import type { PdfValidationReply } from '@/attachments/pdf-validation-worker';
import { Logger } from '@/logging';
import { Time } from '@/time';

const logger = Logger.get('PDF_VALIDATION_RUNNER');

/** The worker bundle the Lambda builds next to its handler (index.js). */
export const PDF_VALIDATION_WORKER_FILE = 'pdf-validation-worker.js';
/**
 * pdf-lib keeps module-level pools (names, references) that it never
 * empties, so each document is validated in a worker of its own, discarded
 * afterwards, with a heap limit that leaves room in the 1 GiB processor.
 */
export const PDF_VALIDATION_HEAP_MB = 384;
export const PDF_VALIDATION_TIMEOUT_MS = Time.minutes(5).toMillis();

export type ValidatedPdf = {
  pageCount: number;
  displayBytes: Buffer;
  normalized: boolean;
};

let reportedMissingWorker = false;

/**
 * Validates one PDF in a discarded worker thread. Running out of the heap
 * limit or the time limit refuses the PDF; other worker failures stay
 * operational. Without a bundled worker (tests, a broken package) it falls
 * back to validating in this process and says so.
 */
export async function validatePdfInWorker(
  original: Buffer,
  {
    workerFile = join(__dirname, PDF_VALIDATION_WORKER_FILE),
    heapMb = PDF_VALIDATION_HEAP_MB,
    timeoutMs = PDF_VALIDATION_TIMEOUT_MS
  }: { workerFile?: string; heapMb?: number; timeoutMs?: number } = {}
): Promise<ValidatedPdf> {
  if (!existsSync(workerFile)) {
    if (!reportedMissingWorker) {
      reportedMissingWorker = true;
      logger.error(
        `PDF validation worker ${workerFile} is missing; validating in process`
      );
    }
    return validatePdfContent(original);
  }
  const worker = new Worker(workerFile, {
    workerData: { original },
    resourceLimits: { maxOldGenerationSizeMb: heapMb }
  });
  try {
    const reply = await replyOf(worker, timeoutMs);
    if (!reply.ok)
      throw reply.violation
        ? new PdfContentViolationError(reply.message)
        : new Error(reply.message);
    return {
      pageCount: reply.pageCount,
      normalized: reply.normalized,
      displayBytes: reply.displayBytes
        ? Buffer.from(
            reply.displayBytes.buffer,
            reply.displayBytes.byteOffset,
            reply.displayBytes.byteLength
          )
        : original
    };
  } finally {
    await worker.terminate();
  }
}

function replyOf(
  worker: Worker,
  timeoutMs: number
): Promise<PdfValidationReply> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new PdfContentViolationError(
            'PDF could not be validated within the time limit'
          )
        ),
      timeoutMs
    );
    const settle = () => clearTimeout(timer);
    worker.once('message', (reply: PdfValidationReply) => {
      settle();
      resolve(reply);
    });
    worker.once('error', (error: NodeJS.ErrnoException) => {
      settle();
      reject(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new PdfContentViolationError(
              'PDF needs more memory than validation allows'
            )
          : error
      );
    });
    worker.once('exit', (code) => {
      settle();
      reject(new Error(`PDF validation worker exited with code ${code}`));
    });
  });
}
