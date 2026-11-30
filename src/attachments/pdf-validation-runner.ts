import { ChildProcess, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  PdfContentViolationError,
  validatePdfContent
} from '@/attachments/pdf-content-validator';
import type { PdfValidationReply } from '@/attachments/pdf-validation-worker';
import { Logger } from '@/logging';
import { Time } from '@/time';

const logger = Logger.get('PDF_VALIDATION_RUNNER');

/** The validation bundle each Lambda builds next to its handler (index.js). */
export const PDF_VALIDATION_WORKER_FILE = 'pdf-validation-worker.js';
/**
 * pdf-lib keeps module-level pools (names, references) that it never
 * empties, so each document is validated in a child process of its own,
 * discarded afterwards. A process, not a worker thread: the Lambda runtime
 * starts Node with --max-old-space-size, which overrides a worker's heap
 * limit but not a child's own flag. This leaves room in the 1 GiB processor.
 */
export const PDF_VALIDATION_HEAP_MB = 384;
export const PDF_VALIDATION_TIMEOUT_MS = Time.minutes(5).toMillis();
/** Enough of the child's stderr to recognise V8's out-of-memory report. */
const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const OUT_OF_MEMORY = /heap out of memory|Reached heap limit/;

export type ValidatedPdf = {
  pageCount: number;
  displayBytes: Buffer;
  normalized: boolean;
};

let reportedMissingWorker = false;

/**
 * Validates one PDF in a discarded child process. Exhausting its heap or the
 * time limit refuses the PDF; other failures of the process stay
 * operational. Without a bundled validation file (tests, a broken package)
 * it validates in this process and says so once.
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
        `PDF validation bundle ${workerFile} is missing; validating in process`
      );
    }
    return validatePdfContent(original);
  }
  const child = fork(workerFile, [], {
    execArgv: [`--max-old-space-size=${heapMb}`],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    // Withhold credentials and Node hooks such as NODE_OPTIONS.
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  });
  try {
    const reply = await replyOf(child, original, timeoutMs);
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
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
  }
}

function replyOf(
  child: ChildProcess,
  original: Buffer,
  timeoutMs: number
): Promise<PdfValidationReply> {
  return new Promise((resolve, reject) => {
    let diagnostics = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (diagnostics.length < MAX_DIAGNOSTIC_BYTES)
        diagnostics += chunk.toString();
    });
    const timer = setTimeout(
      () =>
        reject(
          new PdfContentViolationError(
            'PDF could not be validated within the time limit'
          )
        ),
      timeoutMs
    );
    child.once('message', (reply: PdfValidationReply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // After the process ends and its stderr is fully read.
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      const ending = signal ?? `code ${code}`;
      reject(
        OUT_OF_MEMORY.test(diagnostics)
          ? new PdfContentViolationError(
              'PDF needs more memory than validation allows'
            )
          : new Error(`PDF validation process exited with ${ending}`)
      );
    });
    child.send({ original });
  });
}
