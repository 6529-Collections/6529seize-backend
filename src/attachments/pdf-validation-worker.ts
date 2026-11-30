import { parentPort, workerData } from 'node:worker_threads';
import {
  PdfContentViolationError,
  validatePdfContent
} from './pdf-content-validator';

/** What the worker sends back for one document. */
export type PdfValidationReply =
  | {
      readonly ok: true;
      readonly pageCount: number;
      readonly normalized: boolean;
      /** Present only when normalization produced new bytes. */
      readonly displayBytes: Uint8Array | null;
    }
  | {
      readonly ok: false;
      readonly violation: boolean;
      readonly message: string;
    };

async function validateOne(original: Uint8Array): Promise<PdfValidationReply> {
  try {
    const result = await validatePdfContent(
      Buffer.from(original.buffer, original.byteOffset, original.byteLength)
    );
    return {
      ok: true,
      pageCount: result.pageCount,
      normalized: result.normalized,
      displayBytes: result.normalized ? result.displayBytes : null
    };
  } catch (error) {
    return {
      ok: false,
      violation: error instanceof PdfContentViolationError,
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

// Bundled as its own entry (pdf-validation-worker.js) next to the Lambda
// handler; see pdf-validation-runner.ts.
if (parentPort) {
  const port = parentPort;
  void validateOne(workerData.original as Uint8Array).then((reply) =>
    port.postMessage(reply)
  );
}
