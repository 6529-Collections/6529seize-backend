import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
