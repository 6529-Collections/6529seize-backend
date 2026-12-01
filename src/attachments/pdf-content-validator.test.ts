import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import {
  MAX_PDF_INFLATED_STREAM_BYTES,
  MAX_PDF_INFLATED_TOTAL_BYTES,
  MAX_PDF_OBJECT_REFERENCES,
  MAX_PDF_OBJECT_STREAM_ENTRIES,
  MAX_PDF_XREF_ENTRIES,
  PdfContentViolationError,
  validatePdfContent,
  withDocumentReferences
} from '@/attachments/pdf-content-validator';

const MiB = 1024 * 1024;

interface RawObject {
  readonly dict: string;
  readonly stream?: Buffer;
}

/** A one-page PDF whose extra objects are numbered from 4, written as given. */
function buildPdf(extra: RawObject[]): Buffer {
  const objects: RawObject[] = [
    { dict: '<< /Type /Catalog /Pages 2 0 R >>' },
    { dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { dict: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>' },
    ...extra
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.5\n')];
  objects.forEach(({ dict, stream }, index) => {
    parts.push(Buffer.from(`${index + 1} 0 obj\n`));
    if (stream) {
      const withLength = dict.replace(/>>$/, `/Length ${stream.length} >>`);
      parts.push(
        Buffer.from(`${withLength}\nstream\n`),
        stream,
        Buffer.from('\nendstream\n')
      );
    } else {
      parts.push(Buffer.from(`${dict}\n`));
    }
    parts.push(Buffer.from('endobj\n'));
  });
  parts.push(
    Buffer.from(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n%%EOF\n`
    )
  );
  return Buffer.concat(parts);
}

/** One object (number 100) followed by padding that inflates to `bytes`. */
function objectStreamContents(bytes: number): Buffer {
  const header = Buffer.from('100 0 << /Synthetic 1 >>');
  return Buffer.concat([header, Buffer.alloc(bytes - header.length, 0x20)]);
}

function objectStream(contents: Buffer, filter = '/FlateDecode'): RawObject {
  return {
    dict: `<< /Type /ObjStm /N 1 /First 6 /Filter ${filter} >>`,
    stream: deflateSync(contents)
  };
}

async function expectRefusedBeforeParsing(bytes: Buffer, message: string) {
  const load = jest.spyOn(PDFDocument, 'load');
  try {
    const validation = validatePdfContent(bytes);
    await expect(validation).rejects.toBeInstanceOf(PdfContentViolationError);
    await expect(validation).rejects.toThrow(message);
    expect(load).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
  }
}

describe('validatePdfContent decompression budget', () => {
  it('keeps budgets that leave headroom in the 1 GiB processor', () => {
    expect(MAX_PDF_INFLATED_STREAM_BYTES).toBe(16 * MiB);
    expect(MAX_PDF_INFLATED_TOTAL_BYTES).toBe(32 * MiB);
  });

  it('accepts and normalizes a compressed object stream within the budget', async () => {
    const pdf = buildPdf([objectStream(objectStreamContents(4 * MiB))]);
    const result = await validatePdfContent(pdf);
    expect(result).toMatchObject({ pageCount: 1, normalized: true });
    const normalized = await PDFDocument.load(result.displayBytes);
    expect(normalized.context.lookup(PDFRef.of(100))?.toString()).toContain(
      '/Synthetic 1'
    );
  });

  it('accepts a compressed object stream without its Adler-32 trailer, as pdf-lib does', async () => {
    const compressed = deflateSync(objectStreamContents(1024));
    const pdf = buildPdf([
      {
        dict: '<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode >>',
        stream: compressed.subarray(0, compressed.length - 4)
      }
    ]);
    await expect(validatePdfContent(pdf)).resolves.toMatchObject({
      normalized: true
    });
  });

  it('refuses a compression bomb before pdf-lib inflates it', async () => {
    const bomb = objectStream(
      objectStreamContents(MAX_PDF_INFLATED_STREAM_BYTES + 1)
    );
    // About 17 KB on disk.
    expect(bomb.stream!.length).toBeLessThan(64 * 1024);
    await expectRefusedBeforeParsing(
      buildPdf([bomb]),
      'PDF object streams decompress beyond the validation limit'
    );
  });

  it('refuses a cut compression bomb, measuring what it inflates before the cut', async () => {
    const bomb = deflateSync(objectStreamContents(64 * MiB));
    await expectRefusedBeforeParsing(
      buildPdf([
        {
          dict: '<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode >>',
          stream: bomb.subarray(0, Math.floor(bomb.length / 2))
        }
      ]),
      'PDF object streams decompress beyond the validation limit'
    );
  });

  describe('with the whole document budget spent', () => {
    const half = MAX_PDF_INFLATED_TOTAL_BYTES / 2;
    const spent = [
      objectStream(objectStreamContents(half)),
      objectStream(objectStreamContents(half))
    ];

    it('still accepts a stream that inflates to nothing', async () => {
      expect(half).toBe(MAX_PDF_INFLATED_STREAM_BYTES);
      await expect(
        validatePdfContent(
          buildPdf([
            ...spent,
            {
              dict: '<< /Type /ObjStm /N 0 /First 0 /Filter /FlateDecode >>',
              stream: deflateSync(Buffer.alloc(0))
            }
          ])
        )
      ).resolves.toMatchObject({ normalized: true });
    });

    it('refuses a stream that inflates to a single byte', async () => {
      await expectRefusedBeforeParsing(
        buildPdf([
          ...spent,
          {
            dict: '<< /Type /ObjStm /N 0 /First 0 /Filter /FlateDecode >>',
            stream: deflateSync(Buffer.from(' '))
          }
        ]),
        'PDF object streams decompress beyond the validation limit'
      );
    });
  });

  it('counts every object stream in the document against one total', async () => {
    const third = Math.floor(MAX_PDF_INFLATED_TOTAL_BYTES / 3) + 1024;
    expect(third).toBeLessThan(MAX_PDF_INFLATED_STREAM_BYTES);
    await expectRefusedBeforeParsing(
      buildPdf([
        objectStream(objectStreamContents(third)),
        objectStream(objectStreamContents(third)),
        objectStream(objectStreamContents(third))
      ]),
      'PDF object streams decompress beyond the validation limit'
    );
  });

  it('bounds every stage of chained Flate filters', async () => {
    const inner = deflateSync(
      objectStreamContents(MAX_PDF_INFLATED_STREAM_BYTES + 1)
    );
    await expectRefusedBeforeParsing(
      buildPdf([
        {
          dict: '<< /Type /ObjStm /N 1 /First 6 /Filter [/FlateDecode /FlateDecode] >>',
          stream: deflateSync(inner)
        }
      ]),
      'PDF object streams decompress beyond the validation limit'
    );
  });

  it('bounds cross-reference streams, which pdf-lib also inflates', async () => {
    await expectRefusedBeforeParsing(
      buildPdf([
        {
          dict: '<< /Type /XRef /Size 5 /W [1 2 1] /Filter /FlateDecode >>',
          stream: deflateSync(Buffer.alloc(MAX_PDF_INFLATED_STREAM_BYTES + 1))
        }
      ]),
      'PDF object streams decompress beyond the validation limit'
    );
  });

  it('resolves an indirect Type and Filter as pdf-lib does', async () => {
    await expectRefusedBeforeParsing(
      buildPdf([
        { dict: '/ObjStm' },
        { dict: '/FlateDecode' },
        {
          dict: '<< /Type 4 0 R /N 1 /First 6 /Filter 5 0 R >>',
          stream: deflateSync(
            objectStreamContents(MAX_PDF_INFLATED_STREAM_BYTES + 1)
          )
        }
      ]),
      'PDF object streams decompress beyond the validation limit'
    );
  });

  it('refuses object streams under a filter it cannot bound', async () => {
    const contents = objectStreamContents(64);
    await expectRefusedBeforeParsing(
      buildPdf([
        {
          dict: '<< /Type /ObjStm /N 1 /First 6 /Filter /ASCIIHexDecode >>',
          stream: Buffer.from(`${contents.toString('hex')}>`)
        }
      ]),
      'PDF object and cross-reference streams must use Flate compression'
    );
  });

  it('refuses corrupt compressed object streams', async () => {
    const compressed = deflateSync(objectStreamContents(1024));
    compressed[2] = 0xff;
    await expectRefusedBeforeParsing(
      buildPdf([
        {
          dict: '<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode >>',
          stream: compressed
        }
      ]),
      'PDF object stream could not be decompressed safely'
    );
  });

  it.each([
    [
      'a cut stored block, which pdf-lib pads to its declared length',
      // zlib header, then a final stored block declaring 65,535 bytes of
      // which only 10 follow.
      Buffer.concat([
        Buffer.from([0x78, 0x9c, 0x01, 0xff, 0xff, 0x00, 0x00]),
        Buffer.alloc(10, 0x20)
      ])
    ],
    [
      'a cut compressed block',
      deflateSync(objectStreamContents(64 * 1024)).subarray(0, 64)
    ]
  ])('refuses an incomplete object stream: %s', async (_name, stream) => {
    await expectRefusedBeforeParsing(
      buildPdf([
        {
          dict: '<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode >>',
          stream
        }
      ]),
      'PDF object stream could not be decompressed safely'
    );
  });
});

describe('cross-reference stream entries', () => {
  const MISMATCH =
    'PDF cross-reference stream does not match its declared entries';

  function xrefStream(dict: string, data: Buffer, compress = true): RawObject {
    return {
      dict: `<< /Type /XRef ${dict}${compress ? ' /Filter /FlateDecode' : ''} >>`,
      stream: compress ? deflateSync(data) : data
    };
  }

  it.each([
    ['compressed', true],
    ['uncompressed', false]
  ])(
    'refuses millions of entries declared over no data (%s) before pdf-lib reads them',
    async (_name, compress) => {
      await expectRefusedBeforeParsing(
        buildPdf([
          xrefStream('/Size 10000000 /W [1 2 1]', Buffer.alloc(0), compress)
        ]),
        MISMATCH
      );
    }
  );

  it.each([
    ['a field wider than 8 bytes', '/Size 1 /W [1 9 0]'],
    ['no field width at all', '/Size 1 /W [0 0 0]'],
    ['two field widths', '/Size 1 /W [1 2]'],
    ['a negative width', '/Size 1 /W [1 -2 1]'],
    ['no field widths', '/Size 1'],
    ['no entry count', '/W [1 2 1]'],
    ['an odd /Index', '/Index [0 1 5] /W [1 2 1]'],
    ['more /Index entries than data', '/Index [0 2 100 3] /W [1 2 1]']
  ])('refuses %s', async (_name, dict) => {
    await expectRefusedBeforeParsing(
      buildPdf([xrefStream(dict, Buffer.alloc(16))]),
      MISMATCH
    );
  });

  it('accepts entries that fit the decoded data', async () => {
    // Five entries of four bytes: free object 0 and four objects in use.
    const data = Buffer.alloc(20);
    for (let entry = 1; entry < 5; entry++) data[entry * 4] = 1;
    data[0] = 0;
    await expect(
      validatePdfContent(
        buildPdf([xrefStream('/Size 5 /Index [0 2 2 3] /W [1 2 1]', data)])
      )
    ).resolves.toMatchObject({ pageCount: 1 });
  });

  it('caps the entries the whole document may declare', async () => {
    const half = Math.floor(MAX_PDF_XREF_ENTRIES / 2) + 1;
    // One byte per entry: about 250 KB each, compressed to a few hundred bytes.
    await expectRefusedBeforeParsing(
      buildPdf([
        xrefStream(`/Size ${half} /W [1 0 0]`, Buffer.alloc(half)),
        xrefStream(`/Size ${half} /W [1 0 0]`, Buffer.alloc(half))
      ]),
      'PDF cross-reference streams exceed the validation limit'
    );
  });
});

describe('object stream entries', () => {
  const MISMATCH = 'PDF object stream does not match its declared objects';

  /** An object stream whose objects start right after `entries`. */
  function objectStreamOf(
    entries: string,
    bodies: string,
    count: number
  ): RawObject {
    return {
      dict: `<< /Type /ObjStm /N ${count} /First ${entries.length} /Filter /FlateDecode >>`,
      stream: deflateSync(Buffer.from(entries + bodies, 'latin1'))
    };
  }

  /** Room for `count` entries and nothing else, compressed to a few KB. */
  function emptyObjectStream(count: number): RawObject {
    const first = count * 4;
    return {
      dict: `<< /Type /ObjStm /N ${count} /First ${first} /Filter /FlateDecode >>`,
      stream: deflateSync(Buffer.alloc(first + 4, 0x20))
    };
  }

  it('accepts separate bodies listed in any order', async () => {
    await expect(
      validatePdfContent(buildPdf([objectStreamOf('6 5 5 0 ', 'null true', 2)]))
    ).resolves.toMatchObject({ pageCount: 1, normalized: true });
  });

  it.each([
    ['more entries than its list has room for', '5 0 ', 'null', 1_000_000],
    ['two entries for one object', '5 0 5 5 ', 'null null', 2],
    ['two entries at one offset', '5 0 6 0 ', 'null', 2],
    ['an entry past the data', '5 0 6 50 ', 'null null', 2],
    ['a body running into the next', '5 0 6 2 ', '(a) null', 2],
    ['an unreadable entries list', '5 x ', 'null', 1]
  ])(
    'refuses %s before pdf-lib parses it',
    async (_name, entries, bodies, count) => {
      await expectRefusedBeforeParsing(
        buildPdf([objectStreamOf(entries, bodies, count)]),
        MISMATCH
      );
    }
  );

  it('caps the entries one stream may declare', async () => {
    await expectRefusedBeforeParsing(
      buildPdf([emptyObjectStream(MAX_PDF_OBJECT_STREAM_ENTRIES + 1)]),
      'PDF object streams exceed the validation limit'
    );
  });

  it('counts entries across every stream in the document', async () => {
    await expectRefusedBeforeParsing(
      buildPdf([
        objectStreamOf('5 0 6 5 ', 'null true', 2),
        emptyObjectStream(MAX_PDF_OBJECT_STREAM_ENTRIES - 1)
      ]),
      'PDF object streams exceed the validation limit'
    );
  });
});

describe('object references', () => {
  const OVER_LIMIT = 'PDF names more objects than the validation limit';
  const LIMIT = 50;

  /** A valid page followed by a classic table of `entries` lines. */
  function withClassicTable(entries: number): Buffer {
    const pdf = buildPdf([]).toString('latin1');
    const trailer = pdf.lastIndexOf('trailer');
    const table = `xref\n0 ${entries}\n${'0 0 n\n'.repeat(entries)}`;
    return Buffer.from(
      `${pdf.slice(0, trailer)}${table}${pdf.slice(trailer)}`,
      'latin1'
    );
  }

  it('gives each validation a reference pool of its own, dropped afterwards', async () => {
    // A tag pdf-lib's own pool has not seen.
    const objectNumber = 987_654_321;
    let scoped: PDFRef | undefined;
    await withDocumentReferences(async () => {
      scoped = PDFRef.of(objectNumber, 3);
      expect(PDFRef.of(objectNumber, 3)).toBe(scoped);
    });
    expect(scoped).toBeInstanceOf(PDFRef);
    expect(String(scoped)).toBe(`${objectNumber} 3 R`);
    const pooled = PDFRef.of(objectNumber, 3);
    expect(pooled).not.toBe(scoped);
    expect(PDFRef.of(objectNumber, 3)).toBe(pooled);
  });

  it('counts each distinct reference once against the limit', async () => {
    await expect(
      withDocumentReferences(async () => {
        for (let repeat = 0; repeat < 10; repeat++)
          for (let objectNumber = 0; objectNumber < 3; objectNumber++)
            PDFRef.of(objectNumber, 0);
      }, 3)
    ).resolves.toBeUndefined();
    await expect(
      withDocumentReferences(async () => {
        for (let objectNumber = 0; objectNumber < 4; objectNumber++)
          PDFRef.of(objectNumber, 0);
      }, 3)
    ).rejects.toThrow(OVER_LIMIT);
  });

  it('refuses after a limit that pdf-lib swallowed', async () => {
    // pdf-lib's matchIndirectObjectHeader catches errors and can then skip
    // the object, so the work itself may still succeed.
    await expect(
      withDocumentReferences(async () => {
        for (let objectNumber = 0; objectNumber < 4; objectNumber++) {
          try {
            PDFRef.of(objectNumber, 0);
          } catch {
            // swallowed, as pdf-lib does
          }
        }
        return 'parsed';
      }, 3)
    ).rejects.toThrow(OVER_LIMIT);
  });

  it('keeps the default limit well above real documents', () => {
    expect(MAX_PDF_OBJECT_REFERENCES).toBe(500_000);
  });

  it('refuses a classic cross-reference table over the limit before loading it', async () => {
    const load = jest.spyOn(PDFDocument, 'load');
    try {
      await expect(
        validatePdfContent(withClassicTable(LIMIT + 1), {
          maxObjectReferences: LIMIT
        })
      ).rejects.toThrow(OVER_LIMIT);
      expect(load).not.toHaveBeenCalled();
      await expect(
        validatePdfContent(withClassicTable(LIMIT - 10), {
          maxObjectReferences: LIMIT
        })
      ).resolves.toMatchObject({ pageCount: 1 });
    } finally {
      load.mockRestore();
    }
  });

  it('refuses object headers over the limit', async () => {
    const objects = Array.from({ length: LIMIT }, () => ({ dict: 'null' }));
    await expectRefusedBeforeParsingWith(buildPdf(objects), LIMIT);
  });

  it('refuses references over the limit', async () => {
    const references = Array.from(
      { length: LIMIT },
      (_, index) => `${1000 + index} 0 R`
    ).join(' ');
    await expectRefusedBeforeParsingWith(
      buildPdf([{ dict: `[${references}]` }]),
      LIMIT
    );
  });

  it('counts the references of a pdf-lib document with object streams', async () => {
    const document = await PDFDocument.create();
    for (let page = 0; page < 5; page++) document.addPage([100, 100]);
    const pdf = Buffer.from(await document.save());
    expect(pdf.toString('latin1')).toContain('/ObjStm');
    await expect(validatePdfContent(pdf)).resolves.toMatchObject({
      pageCount: 5,
      normalized: true
    });
    await expect(
      validatePdfContent(pdf, { maxObjectReferences: 5 })
    ).rejects.toThrow(OVER_LIMIT);
  });

  async function expectRefusedBeforeParsingWith(pdf: Buffer, limit: number) {
    const load = jest.spyOn(PDFDocument, 'load');
    try {
      const validation = validatePdfContent(pdf, {
        maxObjectReferences: limit
      });
      await expect(validation).rejects.toBeInstanceOf(PdfContentViolationError);
      await expect(validation).rejects.toThrow(OVER_LIMIT);
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  }
});

describe('validatePdfContent stream scope', () => {
  it('does not inflate or count large compressed images', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([100, 100]);
    const width = 4096;
    const height = Math.ceil((MAX_PDF_INFLATED_TOTAL_BYTES + MiB) / width);
    const image = document.context.register(
      document.context.flateStream(Buffer.alloc(width * height, 0x80), {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: 'DeviceGray',
        BitsPerComponent: 8
      })
    );
    page.node.set(
      PDFName.of('Resources'),
      document.context.obj({ XObject: { Image: image } })
    );
    const pdf = Buffer.from(await document.save({ useObjectStreams: false }));
    await expect(validatePdfContent(pdf)).resolves.toMatchObject({
      pageCount: 1,
      displayBytes: pdf,
      normalized: false
    });
  });
});
