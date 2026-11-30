import {
  PdfContentViolationError,
  validatePdfContent
} from './pdf-content-validator';

/** What the validation process sends back for one document. */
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
// handler and run as a child process; see pdf-validation-runner.ts.
if (process.send) {
  process.once('message', (message: { original: Uint8Array }) => {
    void validateOne(message.original).then((reply) =>
      process.send!(reply, () => process.exit(0))
    );
  });
}
