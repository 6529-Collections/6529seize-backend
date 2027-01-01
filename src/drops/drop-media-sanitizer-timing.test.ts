import fc from 'fast-check';
import { UnprocessableResizeInput } from '@/media/resize-input';
import {
  DropMediaSanitizerRunTiming,
  SANITIZER_PHASES,
  sanitizerErrorKind
} from '@/drops/drop-media-sanitizer-timing';

/** The documented Logs Insights parse, as a regex over the same fixed order. */
const FIELD_ORDER = [
  'v',
  'upload',
  'outcome',
  'reached',
  'failed_in',
  'error',
  'receive_count',
  'first_run',
  'init',
  'declared_type',
  'input_bytes',
  'output_bytes',
  'width',
  'height',
  'frames',
  'animated',
  'strip',
  'total_ms',
  ...SANITIZER_PHASES.map((phase) => `${phase}_ms`)
];
const LINE_PATTERN = new RegExp(
  `^drop_media_sanitizer_timing ${FIELD_ORDER.map(
    (field) => `${field}=(\\S+)`
  ).join(' ')}$`
);

function parse(line: string): Record<string, string> {
  const match = LINE_PATTERN.exec(line);
  expect(match).not.toBeNull();
  return Object.fromEntries(
    FIELD_ORDER.map((field, index) => [field, match![index + 1]])
  );
}

function fakeClock(start = 1000) {
  let now = start;
  return {
    now: () => now,
    advance: (millis: number) => {
      now += millis;
    }
  };
}

describe('DropMediaSanitizerRunTiming', () => {
  const originalInitType = process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
  afterEach(() => {
    if (originalInitType === undefined)
      delete process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
    else process.env.AWS_LAMBDA_INITIALIZATION_TYPE = originalInitType;
  });

  it('times each phase until the next one starts', () => {
    const clock = fakeClock();
    const timing = new DropMediaSanitizerRunTiming('id-1', 1, clock.now);
    clock.advance(3);
    timing.enter('find');
    clock.advance(10);
    timing.enter('claim');
    clock.advance(20);
    timing.enter('ingest_fetch');
    clock.advance(300.4);
    timing.enter('prepare');
    clock.advance(1200);
    timing.finish('ready');
    clock.advance(5000);
    const line = parse(timing.toLogLine());
    expect(line).toMatchObject({
      find_ms: '10',
      claim_ms: '20',
      ingest_fetch_ms: '300',
      prepare_ms: '1200',
      previews_ms: '-',
      total_ms: '1533',
      reached: 'prepare',
      outcome: 'ready'
    });
  });

  it('adds up a phase entered more than once', () => {
    const clock = fakeClock();
    const timing = new DropMediaSanitizerRunTiming('id', 1, clock.now);
    timing.enter('claim');
    clock.advance(5);
    timing.enter('find');
    clock.advance(1);
    timing.enter('claim');
    clock.advance(7);
    timing.finish('skipped');
    expect(parse(timing.toLogLine())).toMatchObject({
      claim_ms: '12',
      find_ms: '1'
    });
  });

  it('keeps the first error and the phase it stopped', () => {
    const clock = fakeClock();
    const timing = new DropMediaSanitizerRunTiming('id', 3, clock.now);
    timing.enter('previews');
    timing.recordError(new Error('timeout: 0% complete'));
    timing.enter('handle_error');
    timing.recordError(new TypeError('later'));
    timing.finish('retry');
    expect(parse(timing.toLogLine())).toMatchObject({
      outcome: 'retry',
      reached: 'handle_error',
      failed_in: 'previews',
      error: 'sharp_timeout',
      receive_count: '3'
    });
  });

  it('marks only the first run in this environment', () => {
    jest.isolateModules(() => {
      const isolated: typeof import('@/drops/drop-media-sanitizer-timing') = require('@/drops/drop-media-sanitizer-timing');
      const first = new isolated.DropMediaSanitizerRunTiming('a', 1);
      const second = new isolated.DropMediaSanitizerRunTiming('b', 1);
      expect(parse(first.toLogLine()).first_run).toBe('true');
      expect(parse(second.toLogLine()).first_run).toBe('false');
    });
  });

  it('reports how Lambda initialised the environment', () => {
    process.env.AWS_LAMBDA_INITIALIZATION_TYPE = 'provisioned-concurrency';
    const timing = new DropMediaSanitizerRunTiming('id', 1);
    expect(parse(timing.toLogLine()).init).toBe('provisioned-concurrency');
    delete process.env.AWS_LAMBDA_INITIALIZATION_TYPE;
    expect(
      parse(new DropMediaSanitizerRunTiming('id', 1).toLogLine()).init
    ).toBe('-');
  });

  it('derives animation from the frame count', () => {
    const still = new DropMediaSanitizerRunTiming('id', 1);
    still.note({ frames: 1 });
    const animated = new DropMediaSanitizerRunTiming('id', 1);
    animated.note({ frames: 12, width: 300, height: 200, strip: 'kept' });
    expect(parse(still.toLogLine()).animated).toBe('false');
    expect(parse(animated.toLogLine())).toMatchObject({
      animated: 'true',
      frames: '12',
      width: '300',
      height: '200',
      strip: 'kept'
    });
    expect(
      parse(new DropMediaSanitizerRunTiming('id', 1).toLogLine()).animated
    ).toBe('-');
  });

  it('stays one parseable line whatever the upload id and declared type', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.nat(),
        (uploadId, declaredType, receiveCount) => {
          const timing = new DropMediaSanitizerRunTiming(
            uploadId,
            receiveCount
          );
          timing.note({ declaredType });
          const line = timing.toLogLine();
          expect(line).not.toMatch(/[\r\n]/);
          const fields = parse(line);
          expect(fields.upload).toMatch(/^[A-Za-z0-9_.:/+-]{1,64}$/);
          expect(fields.declared_type).toMatch(/^[a-z0-9_.:/+-]{1,64}$/);
        }
      )
    );
  });
});

describe('sanitizerErrorKind', () => {
  it.each([
    [
      new UnprocessableResizeInput('DECODED_IMAGE_TOO_LARGE'),
      'input:DECODED_IMAGE_TOO_LARGE'
    ],
    [new Error('timeout: 42% complete'), 'sharp_timeout'],
    [
      new Error('PNG_PREVIEW_MEMORY_LIMIT at /tmp/x'),
      'png_preview_memory_limit'
    ],
    [new TypeError('Body is not a stream for /tmp/source'), 'TypeError'],
    ['not an error', 'non_error']
  ])('classifies %p without its message', (error, kind) => {
    expect(sanitizerErrorKind(error)).toBe(kind);
  });

  it('never returns message text', () => {
    fc.assert(
      fc.property(fc.string(), (message) => {
        const kind = sanitizerErrorKind(new Error(`/tmp/${message} user.jpg`));
        expect(kind).toBe('Error');
      })
    );
  });
});
