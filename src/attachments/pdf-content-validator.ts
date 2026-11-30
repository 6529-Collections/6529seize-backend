import { AsyncLocalStorage } from 'node:async_hooks';
import { inflateRawSync } from 'node:zlib';
import {
  EncryptedPDFError,
  PDFArray,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFObjectParser,
  PDFParser,
  PDFRawStream,
  PDFRef,
  PDFStream
} from 'pdf-lib';
import { MAX_PDF_BYTES } from './attachment-limits';

export { MAX_PDF_BYTES };

const MAX_PDF_PAGES = 100;
/**
 * pdf-lib inflates every object stream and cross-reference stream while it
 * parses, in memory and without a limit, then builds an object for each
 * entry: about 11 bytes of heap per inflated byte of small objects. Flate
 * expands up to about 1,000 times, so the 25 MiB file cap alone does not bound
 * it. These budgets keep the worst case well inside the 1 GiB
 * attachmentsProcessor; real documents within the page limit inflate a few
 * MiB. Validation never inflates content or image streams, so they do not
 * count.
 */
export const MAX_PDF_INFLATED_STREAM_BYTES = 16 * 1024 * 1024;
export const MAX_PDF_INFLATED_TOTAL_BYTES = 32 * 1024 * 1024;
/**
 * pdf-lib builds a reference object (about 180 bytes of heap) for every
 * entry a cross-reference stream declares in /Size or /Index, reading past
 * the end of the decoded data without complaint. Declared entries must fit
 * the decoded data, and the document may declare at most this many (about
 * 90 MiB of heap); real documents within the page limit declare far fewer.
 */
export const MAX_PDF_XREF_ENTRIES = 500_000;
/**
 * pdf-lib interns every object reference (object and generation number) in a
 * module-level pool that it never empties. References from every PDF a warm
 * worker validated would stay there, and one file can name millions of them:
 * a classic cross-reference table needs about six bytes per entry. Validation
 * gives pdf-lib a pool of its own, dropped when validation ends, and refuses a
 * PDF that would put more than this many distinct references in it (about
 * 65 MiB); real documents within the page limit use far fewer.
 */
export const MAX_PDF_OBJECT_REFERENCES = 500_000;
/**
 * pdf-lib parses one object per object-stream entry, at the entry's offset,
 * however many entries name the same body. Entries across the document are
 * capped here, apart from MAX_PDF_OBJECT_REFERENCES because each compressed
 * object already makes two distinct references there; entries must also
 * name distinct objects whose bodies do not overlap, so parsing them reads
 * each decoded byte about once.
 */
export const MAX_PDF_OBJECT_STREAM_ENTRIES = 500_000;
/** An object number, an offset and a separator after each: `0 0 `. */
const MIN_OBJECT_STREAM_ENTRY_BYTES = 4;
const OBJECT_STREAM_MISMATCH =
  'PDF object stream does not match its declared objects';
/** pdf-lib reads each field as an integer of up to this many bytes. */
const MAX_XREF_FIELD_BYTES = 8;
const OBJECT_STREAM_TYPE = PDFName.of('ObjStm');
const XREF_STREAM_TYPE = PDFName.of('XRef');
const FLATE_DECODE = PDFName.of('FlateDecode');
const BLOCKED_MARKERS = [
  '/JS',
  '/JavaScript',
  '/OpenAction',
  '/AA',
  '/Launch',
  '/SubmitForm',
  '/EmbeddedFile',
  '/RichMedia',
  '/XFA',
  '/Encrypt'
];

/** Shared website/documentation policy. Never replace an archival original with the returned derivative. */
export class PdfContentViolationError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function checkSize(bytes: Buffer): void {
  if (bytes.byteLength > MAX_PDF_BYTES)
    throw new PdfContentViolationError(
      `PDF exceeds the ${MAX_PDF_BYTES.toLocaleString()} byte limit`
    );
}

const blockedNames = new Map(
  BLOCKED_MARKERS.map((marker) => [marker.slice(1).toLowerCase(), marker])
);

function checkName(object: PDFName): void {
  // decodeText expands name bytes as function arguments in the pinned library.
  if (object.asString().length > 4096)
    throw new PdfContentViolationError('PDF name exceeds the validation limit');
  const name = object.decodeText();
  // pdf-lib decodes only uppercase hex in source names. Remaining lowercase
  // escapes are ambiguous with literal names and cannot be trusted structurally
  // (including names such as ObjStm). Refuse them rather than reinterpret bytes.
  const ambiguous = /#(?:[a-f][0-9a-fA-F]|[0-9A-Fa-f][a-f])/.test(name);
  const candidate = ambiguous
    ? name.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) =>
        String.fromCodePoint(Number.parseInt(hex, 16))
      )
    : name;
  const marker = blockedNames.get(candidate.toLowerCase());
  if (marker)
    throw new PdfContentViolationError(
      `PDF contains blocked feature ${marker}`
    );
  if (ambiguous)
    throw new PdfContentViolationError(
      'PDF contains an unsupported escaped name'
    );
}

/** Inspect PDF names, including decoded object streams, never image/content bytes or literal strings. */
function checkObjects(document: PDFDocument): void {
  const pending = document.context
    .enumerateIndirectObjects()
    .map(([, object]) => object);
  const seen = new Set<PDFObject>();
  while (pending.length) {
    const object = pending.pop()!;
    if (seen.has(object)) continue;
    seen.add(object);
    if (object instanceof PDFName) {
      checkName(object);
    } else if (object instanceof PDFStream) {
      pending.push(object.dict);
    } else if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) pending.push(key, value);
    } else if (object instanceof PDFArray) {
      for (let index = 0; index < object.size(); index++)
        pending.push(object.get(index));
    }
  }
}

interface ReferenceScope {
  readonly references: Map<string, PDFRef>;
  readonly limit: number;
  violation: PdfContentViolationError | null;
}

const referenceScopes = new AsyncLocalStorage<ReferenceScope>();
const pooledReference = PDFRef.of;

// Every reference pdf-lib creates goes through PDFRef.of. Outside a
// validation it still uses pdf-lib's own pool.
PDFRef.of = (objectNumber: number, generationNumber = 0): PDFRef => {
  const scope = referenceScopes.getStore();
  return scope
    ? scopedReference(scope, objectNumber, generationNumber)
    : pooledReference(objectNumber, generationNumber);
};

function scopedReference(
  scope: ReferenceScope,
  objectNumber: number,
  generationNumber: number
): PDFRef {
  const tag = `${objectNumber} ${generationNumber} R`;
  const known = scope.references.get(tag);
  if (known) return known;
  if (scope.references.size >= scope.limit) {
    scope.violation ??= new PdfContentViolationError(
      'PDF names more objects than the validation limit'
    );
    throw scope.violation;
  }
  // pdf-lib's private constructor sets only these fields.
  const reference: PDFRef = Object.assign(Object.create(PDFRef.prototype), {
    objectNumber,
    generationNumber,
    tag
  });
  scope.references.set(tag, reference);
  return reference;
}

/**
 * Runs `work` with a reference pool of its own (see
 * MAX_PDF_OBJECT_REFERENCES). pdf-lib catches some errors and throws its own,
 * or none at all (it can skip an object whose header it could not read), so
 * a refused reference is reported here even when `work` succeeds.
 */
export async function withDocumentReferences<T>(
  work: () => Promise<T>,
  limit = MAX_PDF_OBJECT_REFERENCES
): Promise<T> {
  const scope: ReferenceScope = {
    references: new Map(),
    limit,
    violation: null
  };
  let result: T;
  try {
    result = await referenceScopes.run(scope, work);
  } catch (error) {
    throw scope.violation ?? error;
  }
  if (scope.violation) throw scope.violation;
  return result;
}

/** The Flate filters pdf-lib would apply, or null when it would apply another. */
function flateFilterCount(stream: PDFRawStream): number | null {
  const filter = stream.dict.lookup(PDFName.of('Filter'));
  if (filter === undefined) return 0;
  if (filter === FLATE_DECODE) return 1;
  if (!(filter instanceof PDFArray)) return null;
  for (let index = 0; index < filter.size(); index++) {
    if (filter.lookup(index) !== FLATE_DECODE) return null;
  }
  return filter.size();
}

function inflateWithinBudget(data: Uint8Array, limit: number): Buffer {
  // pdf-lib reads the two-byte zlib header and ignores the Adler-32 trailer,
  // so inflate the raw deflate data, which needs no trailer. The data must
  // reach its final block: pdf-lib fails on most cut streams but pads a cut
  // stored block to its declared length, which a partial inflate would not
  // count, so an incomplete stream is refused.
  const method = data[0];
  const flags = data[1];
  if (
    data.length < 2 ||
    (method & 0x0f) !== 8 ||
    ((method << 8) | flags) % 31 !== 0 ||
    (flags & 0x20) !== 0
  )
    throw new PdfContentViolationError(
      'PDF object stream could not be decompressed safely'
    );
  let inflated: Buffer;
  try {
    // zlib needs a positive limit. With the budget spent (limit 0) a stream
    // that inflates to nothing still passes and any byte fails below.
    inflated = inflateRawSync(data.subarray(2), {
      maxOutputLength: Math.max(1, limit)
    });
  } catch (error) {
    throw new PdfContentViolationError(
      (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
        ? 'PDF object streams decompress beyond the validation limit'
        : 'PDF object stream could not be decompressed safely'
    );
  }
  if (inflated.length > limit)
    throw new PdfContentViolationError(
      'PDF object streams decompress beyond the validation limit'
    );
  return inflated;
}

/** A non-negative whole number, or null for anything else. */
function wholeNumber(object: PDFObject | undefined): number | null {
  if (!(object instanceof PDFNumber)) return null;
  const value = object.asNumber();
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Bytes per entry from /W: three widths, each 0-8 bytes, not all zero. */
function xrefEntryBytes(dict: PDFDict): number | null {
  const widths = dict.lookup(PDFName.of('W'));
  if (!(widths instanceof PDFArray) || widths.size() !== 3) return null;
  let total = 0;
  for (let index = 0; index < widths.size(); index++) {
    const width = wholeNumber(widths.lookup(index));
    if (width === null || width > MAX_XREF_FIELD_BYTES) return null;
    total += width;
  }
  return total > 0 ? total : null;
}

/** Entries pdf-lib will read: the /Index lengths when present, else /Size. */
function xrefEntryCount(dict: PDFDict): number | null {
  const index = dict.lookup(PDFName.of('Index'));
  if (!(index instanceof PDFArray))
    return wholeNumber(dict.lookup(PDFName.of('Size')));
  if (index.size() % 2 !== 0) return null;
  let count = 0;
  for (let at = 0; at < index.size(); at += 2) {
    const first = wholeNumber(index.lookup(at));
    const length = wholeNumber(index.lookup(at + 1));
    if (first === null || length === null) return null;
    count += length;
  }
  return count;
}

/** pdf-lib's own parser, with the members this check drives directly. */
interface ObjectStreamReader {
  readonly bytes: { offset(): number; moveTo(offset: number): void };
  skipWhitespaceAndComments(): void;
  parseRawInt(): number;
  parseObject(): PDFObject;
}

function readObjectStreamEntries(
  reader: ObjectStreamReader,
  count: number,
  first: number
): { objectNumber: number; offset: number }[] {
  const entries: { objectNumber: number; offset: number }[] = [];
  try {
    for (let index = 0; index < count; index++) {
      reader.skipWhitespaceAndComments();
      const objectNumber = reader.parseRawInt();
      reader.skipWhitespaceAndComments();
      entries.push({ objectNumber, offset: reader.parseRawInt() });
    }
  } catch {
    throw new PdfContentViolationError(OBJECT_STREAM_MISMATCH);
  }
  // The entries list precedes the first object.
  if (reader.bytes.offset() > first)
    throw new PdfContentViolationError(OBJECT_STREAM_MISMATCH);
  return entries;
}

/**
 * Reads the entries as pdf-lib does, then parses each object in offset order
 * and requires it to end before the next one starts. Duplicate numbers or
 * offsets, or a body running into the next, are refused; an overrunning body
 * is the only one read past its span.
 */
function checkObjectStreamLayout(
  decoded: Uint8Array,
  count: number,
  first: number
): void {
  const reader = PDFObjectParser.forBytes(
    decoded,
    PDFContext.create()
  ) as unknown as ObjectStreamReader;
  const entries = readObjectStreamEntries(reader, count, first).sort(
    (left, right) => left.offset - right.offset
  );
  const objectNumbers = new Set<number>();
  for (let index = 0; index < entries.length; index++) {
    const { objectNumber, offset } = entries[index];
    const start = first + offset;
    const end =
      index + 1 < entries.length
        ? first + entries[index + 1].offset
        : decoded.length;
    if (objectNumbers.has(objectNumber) || start >= end)
      throw new PdfContentViolationError(OBJECT_STREAM_MISMATCH);
    objectNumbers.add(objectNumber);
    reader.bytes.moveTo(start);
    try {
      reader.parseObject();
    } catch {
      throw new PdfContentViolationError(OBJECT_STREAM_MISMATCH);
    }
    if (reader.bytes.offset() > end)
      throw new PdfContentViolationError(OBJECT_STREAM_MISMATCH);
  }
}

/**
 * Sees every stream as pdf-lib's parser reads it and before it decodes any:
 * the same bytes, filters and Type lookup that decide what pdf-lib inflates.
 * Its parse catches errors from an object, so a refusal is kept here.
 */
class BoundedStreamParser extends PDFParser {
  hasObjectStreams = false;
  violation: PdfContentViolationError | null = null;
  private remainingInflatedBytes = MAX_PDF_INFLATED_TOTAL_BYTES;
  private remainingXrefEntries = MAX_PDF_XREF_ENTRIES;
  private remainingObjectStreamEntries = MAX_PDF_OBJECT_STREAM_ENTRIES;

  override parseObject(): PDFObject {
    const object = super.parseObject();
    if (!(object instanceof PDFRawStream)) return object;
    const type = object.dict.lookup(PDFName.of('Type'));
    if (type === OBJECT_STREAM_TYPE) this.hasObjectStreams = true;
    if (type === OBJECT_STREAM_TYPE || type === XREF_STREAM_TYPE) {
      try {
        const decoded = this.inflateWithinBudget(object);
        if (type === XREF_STREAM_TYPE)
          this.admitXrefEntries(object.dict, decoded.length);
        else this.admitObjectStream(object.dict, decoded);
      } catch (error) {
        if (error instanceof PdfContentViolationError) this.violation ??= error;
        throw error;
      }
    }
    return object;
  }

  /** Returns the decoded data, which pdf-lib will read. */
  private inflateWithinBudget(stream: PDFRawStream): Uint8Array {
    const filters = flateFilterCount(stream);
    if (filters === null)
      throw new PdfContentViolationError(
        'PDF object and cross-reference streams must use Flate compression'
      );
    let data: Uint8Array = stream.getContents();
    for (let stage = 0; stage < filters; stage++) {
      const inflated = inflateWithinBudget(
        data,
        Math.min(MAX_PDF_INFLATED_STREAM_BYTES, this.remainingInflatedBytes)
      );
      this.remainingInflatedBytes -= inflated.length;
      data = inflated;
    }
    return data;
  }

  private admitObjectStream(dict: PDFDict, decoded: Uint8Array): void {
    const count = wholeNumber(dict.lookup(PDFName.of('N')));
    const first = wholeNumber(dict.lookup(PDFName.of('First')));
    if (
      count === null ||
      first === null ||
      first > decoded.length ||
      count * MIN_OBJECT_STREAM_ENTRY_BYTES > first + 1
    )
      throw new PdfContentViolationError(OBJECT_STREAM_MISMATCH);
    if (count > this.remainingObjectStreamEntries)
      throw new PdfContentViolationError(
        'PDF object streams exceed the validation limit'
      );
    this.remainingObjectStreamEntries -= count;
    checkObjectStreamLayout(decoded, count, first);
  }

  private admitXrefEntries(dict: PDFDict, decodedBytes: number): void {
    const entryBytes = xrefEntryBytes(dict);
    const entries = xrefEntryCount(dict);
    if (
      entryBytes === null ||
      entries === null ||
      entries * entryBytes > decodedBytes
    )
      throw new PdfContentViolationError(
        'PDF cross-reference stream does not match its declared entries'
      );
    if (entries > this.remainingXrefEntries)
      throw new PdfContentViolationError(
        'PDF cross-reference streams exceed the validation limit'
      );
    this.remainingXrefEntries -= entries;
  }
}

/**
 * Parse with the decompression budget before pdf-lib inflates anything, and
 * report whether the document uses object streams.
 */
async function inspectStreams(
  bytes: Buffer
): Promise<{ hasObjectStreams: boolean }> {
  const parser = new BoundedStreamParser(bytes, 100, true);
  try {
    await parser.parseDocument();
  } catch {
    throw (
      parser.violation ??
      new PdfContentViolationError('PDF could not be parsed safely')
    );
  }
  // pdf-lib swallows errors only around object headers, not the streams these
  // limits check; refuse a recorded violation anyway, as for references.
  if (parser.violation) throw parser.violation;
  return { hasObjectStreams: parser.hasObjectStreams };
}

type ValidatedPdf = {
  pageCount: number;
  displayBytes: Buffer;
  normalized: boolean;
};

/** `maxObjectReferences` defaults to MAX_PDF_OBJECT_REFERENCES. */
export async function validatePdfContent(
  original: Buffer,
  { maxObjectReferences }: { maxObjectReferences?: number } = {}
): Promise<ValidatedPdf> {
  return withDocumentReferences(
    () => validateDocument(original),
    maxObjectReferences
  );
}

async function validateDocument(original: Buffer): Promise<ValidatedPdf> {
  if (!original.subarray(0, 5).equals(Buffer.from('%PDF-')))
    throw new PdfContentViolationError(
      'Uploaded file does not have a valid PDF signature'
    );
  checkSize(original);
  const { hasObjectStreams } = await inspectStreams(original);
  let document: PDFDocument;
  try {
    document = await PDFDocument.load(original, {
      ignoreEncryption: false,
      updateMetadata: false,
      throwOnInvalidObject: true
    });
  } catch (error) {
    throw new PdfContentViolationError(
      error instanceof EncryptedPDFError
        ? 'Encrypted PDFs are not supported'
        : 'PDF could not be parsed safely'
    );
  }
  checkObjects(document);
  let pageCount: number;
  try {
    pageCount = document.getPageCount();
  } catch {
    throw new PdfContentViolationError('PDF could not be parsed safely');
  }
  if (!pageCount)
    throw new PdfContentViolationError('PDF must contain at least one page');
  if (pageCount > MAX_PDF_PAGES)
    throw new PdfContentViolationError(
      `PDF exceeds the ${MAX_PDF_PAGES} page limit`
    );
  if (!hasObjectStreams)
    return { pageCount, displayBytes: original, normalized: false };
  let displayBytes: Buffer;
  try {
    displayBytes = Buffer.from(
      await document.save({ useObjectStreams: false })
    );
  } catch {
    throw new PdfContentViolationError(
      'PDF object streams could not be normalized safely'
    );
  }
  checkSize(displayBytes);
  if ((await inspectStreams(displayBytes)).hasObjectStreams)
    throw new PdfContentViolationError(
      'PDF object streams could not be normalized safely'
    );
  return { pageCount, displayBytes, normalized: true };
}
