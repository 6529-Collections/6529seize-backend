import { ChildProcess, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  PdfContentViolationError,
  validatePdfContent
} from '@/attachments/pdf-content-validator';
import type { PdfValidationReply } from '@/attachments/pdf-validation-worker';
import { Logger } from '@/logging';
import { minimalChildProcessEnv } from '@/media/child-process-env';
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
/**
 * The end of the child's stderr, where V8 reports running out of heap; pdf-lib
 * warnings earlier on cannot push that report out.
 */
const MAX_DIAGNOSTIC_CHARS = 64 * 1024;
const OUT_OF_MEMORY = /heap out of memory|Reached heap limit/;
/** V8 aborts on a fatal out-of-memory error: SIGABRT, or exit code 134. */
const ABORT_EXIT_CODE = 134;

export type ValidatedPdf = {
  pageCount: number;
  displayBytes: Buffer;
  normalized: boolean;
};

let reportedMissingWorker = false;

/**
 * Validates one PDF in a discarded child process. Exhausting its heap or the
 * time limit refuses the PDF; other failures of the process, and an abort
 * through `signal`, stay operational. On Lambda a missing validation bundle
 * is an operational error; elsewhere (tests, local runs) it validates in
 * this process and says so once.
 */
export async function validatePdfInWorker(
  original: Buffer,
  {
    workerFile = join(__dirname, PDF_VALIDATION_WORKER_FILE),
    heapMb = PDF_VALIDATION_HEAP_MB,
    timeoutMs = PDF_VALIDATION_TIMEOUT_MS,
    signal
  }: {
    workerFile?: string;
    heapMb?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<ValidatedPdf> {
  if (!existsSync(workerFile))
    return validateWithoutBundle(original, workerFile);
  const child = fork(workerFile, [], {
    execArgv: [`--max-old-space-size=${heapMb}`],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: minimalChildProcessEnv(),
    signal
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

async function validateWithoutBundle(
  original: Buffer,
  workerFile: string
): Promise<ValidatedPdf> {
  if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
    const message = `PDF validation bundle ${workerFile} is missing from this Lambda package`;
    logger.error(message);
    throw new Error(message);
  }
  if (!reportedMissingWorker) {
    reportedMissingWorker = true;
    logger.error(
      `PDF validation bundle ${workerFile} is missing; validating in process`
    );
  }
  return validatePdfContent(original);
}

function replyOf(
  child: ChildProcess,
  original: Buffer,
  timeoutMs: number
): Promise<PdfValidationReply> {
  return new Promise((resolve, reject) => {
    let diagnostics = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      diagnostics = (diagnostics + chunk.toString()).slice(
        -MAX_DIAGNOSTIC_CHARS
      );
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
      const outOfMemory =
        OUT_OF_MEMORY.test(diagnostics) ||
        signal === 'SIGABRT' ||
        code === ABORT_EXIT_CODE;
      reject(
        outOfMemory
          ? new PdfContentViolationError(
              'PDF needs more memory than validation allows'
            )
          : new Error(`PDF validation process exited with ${ending}`)
      );
    });
    child.send({ original });
  });
}
