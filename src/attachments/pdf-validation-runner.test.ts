import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { PdfContentViolationError } from '@/attachments/pdf-content-validator';
import {
  PDF_VALIDATION_HEAP_MB,
  PDF_VALIDATION_WORKER_FILE,
  validatePdfInWorker
} from '@/attachments/pdf-validation-runner';

// Bundle the worker exactly as the Lambda builds do, so these tests run the
// file that ships.
const outdir = mkdtempSync(join(tmpdir(), 'pdf-validation-worker-'));
const workerFile = join(outdir, PDF_VALIDATION_WORKER_FILE);

beforeAll(() => {
  require('esbuild').buildSync({
    entryPoints: [join(__dirname, 'pdf-validation-worker.ts')],
    bundle: true,
    platform: 'node',
    target: 'es2020',
    outdir,
    entryNames: '[name]',
    logLevel: 'silent'
  });
}, 60_000);
afterAll(() => rmSync(outdir, { recursive: true, force: true }));

async function pdfWithObjectStreams(): Promise<Buffer> {
  const document = await PDFDocument.create();
  document.addPage([100, 100]);
  return Buffer.from(await document.save());
}

/** One page, then an array naming `names` distinct PDF names. */
function pdfNaming(names: number): Buffer {
  const array = Array.from({ length: names }, (_, index) => `/n${index}`);
  return Buffer.from(
    [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj',
      `4 0 obj [${array.join(' ')}] endobj`,
      'trailer << /Root 1 0 R >>',
      '%%EOF'
    ].join('\n')
  );
}

describe('validatePdfInWorker', () => {
  it('validates and normalizes in a child process, returning the derivative', async () => {
    const result = await validatePdfInWorker(await pdfWithObjectStreams(), {
      workerFile
    });
    expect(result).toMatchObject({ pageCount: 1, normalized: true });
    expect(result.displayBytes.toString('latin1')).not.toContain('/ObjStm');
    await expect(PDFDocument.load(result.displayBytes)).resolves.toBeDefined();
  }, 30_000);

  it('returns the original bytes when nothing needed normalizing', async () => {
    const original = pdfNaming(3);
    const result = await validatePdfInWorker(original, { workerFile });
    expect(result).toMatchObject({ pageCount: 1, normalized: false });
    expect(result.displayBytes).toBe(original);
  }, 30_000);

  it('keeps a content violation a content violation', async () => {
    const document = await PDFDocument.create();
    document.addPage([100, 100]);
    document.addJavaScript('blocked', 'app.alert(1)');
    const validation = validatePdfInWorker(
      Buffer.from(await document.save({ useObjectStreams: false })),
      { workerFile }
    );
    await expect(validation).rejects.toBeInstanceOf(PdfContentViolationError);
    await expect(validation).rejects.toThrow(/blocked feature/);
  }, 30_000);

  it('refuses a PDF that exhausts the validation heap without harming this process', async () => {
    // A million distinct names: about 7 MB of file, far more pdf-lib heap.
    // A heap flag in this process's environment (as Lambda and CI set)
    // must not lift the child's own limit.
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--max-old-space-size=4096';
    const validation = validatePdfInWorker(pdfNaming(1_000_000), {
      workerFile,
      heapMb: 32
    });
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
    await expect(validation).rejects.toBeInstanceOf(PdfContentViolationError);
    await expect(validation).rejects.toThrow(
      'PDF needs more memory than validation allows'
    );
    // The process carries on validating.
    await expect(
      validatePdfInWorker(pdfNaming(3), { workerFile })
    ).resolves.toMatchObject({ pageCount: 1 });
  }, 60_000);

  it('refuses a PDF that does not finish within the time limit', async () => {
    await expect(
      validatePdfInWorker(pdfNaming(3), { workerFile, timeoutMs: 1 })
    ).rejects.toThrow('PDF could not be validated within the time limit');
  }, 30_000);

  it('validates in process when no validation bundle is present', async () => {
    await expect(
      validatePdfInWorker(pdfNaming(3), {
        workerFile: join(outdir, 'missing.js')
      })
    ).resolves.toMatchObject({ pageCount: 1, normalized: false });
  });

  it('keeps headroom in the 1 GiB attachments processor', () => {
    expect(PDF_VALIDATION_HEAP_MB).toBe(384);
  });
});

describe('validatePdfInWorker process handling', () => {
  /** A stand-in validation process, written next to the real bundle. */
  function childScript(name: string, onMessage: string): string {
    const file = join(outdir, `${name}.js`);
    writeFileSync(file, `process.once('message', () => {\n${onMessage}\n});\n`);
    return file;
  }

  const FLOOD = `
    const warning = 'Parsed number that is too large for some PDF readers: 1e400, not capping.\\n';
    for (let line = 0; line < 4000; line++) process.stderr.write(warning);`;
  const violation = 'PDF needs more memory than validation allows';

  it('recognises a heap report after more than 64 KiB of warnings', async () => {
    const workerFile = childScript(
      'flood-then-report',
      `${FLOOD}
      process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n', () => process.exit(1));`
    );
    await expect(
      validatePdfInWorker(Buffer.from('%PDF-'), { workerFile })
    ).rejects.toThrow(violation);
  }, 30_000);

  it('treats an abort without a reply as running out of heap', async () => {
    const workerFile = childScript('abort', `${FLOOD}\nprocess.abort();`);
    const validation = validatePdfInWorker(Buffer.from('%PDF-'), {
      workerFile
    });
    await expect(validation).rejects.toBeInstanceOf(PdfContentViolationError);
    await expect(validation).rejects.toThrow(violation);
  }, 30_000);

  it('refuses a real heap exhaustion after a flood of warnings', async () => {
    const workerFile = childScript(
      'flood-then-exhaust',
      `${FLOOD}
      const held = [];
      for (;;) held.push(new Array(100000).fill(Math.random()));`
    );
    await expect(
      validatePdfInWorker(Buffer.from('%PDF-'), { workerFile, heapMb: 32 })
    ).rejects.toThrow(violation);
  }, 60_000);

  it('keeps any other exit operational', async () => {
    const workerFile = childScript('exit', 'process.exit(3);');
    const validation = validatePdfInWorker(Buffer.from('%PDF-'), {
      workerFile
    });
    await expect(validation).rejects.not.toBeInstanceOf(
      PdfContentViolationError
    );
    await expect(validation).rejects.toThrow('exited with code 3');
  }, 30_000);

  it('passes native loader paths but no credentials or Node options', async () => {
    const workerFile = childScript(
      'environment',
      `process.send({ ok: false, violation: false, message: JSON.stringify(process.env) });`
    );
    const saved = { ...process.env };
    Object.assign(process.env, {
      LD_LIBRARY_PATH: '/opt/lib',
      DB_PASS: 'not-for-children',
      NODE_OPTIONS: '--require=./hook.js'
    });
    let message = '';
    try {
      await validatePdfInWorker(Buffer.from('%PDF-'), { workerFile }).catch(
        (error: Error) => {
          message = error.message;
        }
      );
    } finally {
      process.env = saved;
    }
    const childEnv = JSON.parse(message);
    expect(childEnv.LD_LIBRARY_PATH).toBe('/opt/lib');
    expect(childEnv).not.toHaveProperty('DB_PASS');
    expect(childEnv).not.toHaveProperty('NODE_OPTIONS');
  }, 30_000);

  it('kills the process and fails operationally when the caller aborts', async () => {
    const workerFile = childScript(
      'hang',
      'setInterval(() => undefined, 1000);'
    );
    const controller = new AbortController();
    const validation = validatePdfInWorker(Buffer.from('%PDF-'), {
      workerFile,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 200);
    await expect(validation).rejects.toMatchObject({ name: 'AbortError' });
    await expect(validation).rejects.not.toBeInstanceOf(
      PdfContentViolationError
    );
  }, 30_000);

  it('fails closed on Lambda when the bundle is missing', async () => {
    const previous = process.env.AWS_LAMBDA_FUNCTION_NAME;
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'attachmentsProcessor';
    try {
      const validation = validatePdfInWorker(pdfNaming(3), {
        workerFile: join(outdir, 'missing.js')
      });
      await expect(validation).rejects.toThrow(
        'is missing from this Lambda package'
      );
      await expect(validation).rejects.not.toBeInstanceOf(
        PdfContentViolationError
      );
    } finally {
      if (previous === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      else process.env.AWS_LAMBDA_FUNCTION_NAME = previous;
    }
  });
});

describe('PDF validation worker packaging', () => {
  it.each(['attachmentsProcessor', 'artworkDocumentationProcessor'])(
    '%s bundles and ships the worker next to its handler',
    (service) => {
      const scripts = JSON.parse(
        readFileSync(join(__dirname, '..', service, 'package.json'), 'utf8')
      ).scripts;
      expect(scripts.build).toContain(
        '../attachments/pdf-validation-worker.ts'
      );
      expect(scripts.build).toContain('--outdir=dist --entry-names=[name]');
      expect(scripts.postbuild).toContain(PDF_VALIDATION_WORKER_FILE);
    }
  );
});
