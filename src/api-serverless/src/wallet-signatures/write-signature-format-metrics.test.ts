import fc from 'fast-check';
import {
  recordWriteSignatureFormat,
  writeSignatureFormatOf,
  writeSignatureOutcome
} from './write-signature-format-metrics';

describe('write signature format metrics', () => {
  let stdoutWrite: jest.SpyInstance;

  beforeEach(() => {
    stdoutWrite = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWrite.mockRestore();
    delete process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED;
  });

  it('writes one EMF line with surface, format and outcome only', () => {
    recordWriteSignatureFormat({
      surface: 'drop',
      format: 'legacy_text',
      outcome: 'valid'
    });

    expect(stdoutWrite).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(stdoutWrite.mock.calls[0][0]));
    expect(line).toEqual({
      _type: '6529.write_signature_format.v1',
      _aws: {
        Timestamp: expect.any(Number),
        CloudWatchMetrics: [
          {
            Namespace: '6529/Auth',
            Dimensions: [
              ['Surface', 'Format'],
              ['Surface', 'Format', 'Outcome']
            ],
            Metrics: [{ Name: 'WriteSignatureFormat', Unit: 'Count' }]
          }
        ]
      },
      Surface: 'drop',
      Format: 'legacy_text',
      Outcome: 'valid',
      WriteSignatureFormat: 1
    });
  });

  it('never throws when stdout fails', () => {
    stdoutWrite.mockImplementation(() => {
      throw new Error('stdout closed');
    });

    expect(() =>
      recordWriteSignatureFormat({
        surface: 'rememe',
        format: 'structured',
        outcome: 'invalid'
      })
    ).not.toThrow();
  });

  it('classifies a missing message as legacy text', () => {
    expect(writeSignatureFormatOf(undefined)).toBe('legacy_text');
    expect(writeSignatureFormatOf(null)).toBe('legacy_text');
    expect(writeSignatureFormatOf('')).toBe('legacy_text');
  });

  it('classifies JSON messages as Memes submissions and others as structured', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (text) => {
        const expected = text.trimStart().startsWith('{')
          ? 'memes_submission'
          : 'structured';
        expect(writeSignatureFormatOf(text)).toBe(expected);
      })
    );
    expect(writeSignatureFormatOf('  {"version":1}')).toBe('memes_submission');
    expect(writeSignatureFormatOf('6529 Action\nVersion: 1')).toBe(
      'structured'
    );
  });

  it('reports a refused legacy signature only while structured is required', () => {
    expect(writeSignatureOutcome('legacy_text', true)).toBe('valid');
    expect(writeSignatureOutcome('legacy_text', false)).toBe('invalid');
    process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED = 'true';
    expect(writeSignatureOutcome('legacy_text', false)).toBe('refused');
    expect(writeSignatureOutcome('structured', false)).toBe('invalid');
    expect(writeSignatureOutcome('memes_submission', true)).toBe('valid');
  });
});
