import fc from 'fast-check';
import {
  recordWriteSignatureFormat,
  WriteSignatureFormat
} from './write-signature-format-metrics';

const FORMATS: WriteSignatureFormat[] = [
  'structured',
  'memes_submission',
  'legacy_text'
];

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

  function lastLine(): Record<string, unknown> {
    const calls = stdoutWrite.mock.calls;
    return JSON.parse(String(calls[calls.length - 1][0]));
  }

  it('writes one EMF line with surface, format and outcome only', () => {
    recordWriteSignatureFormat({
      surface: 'drop',
      format: 'legacy_text',
      valid: true
    });

    expect(stdoutWrite).toHaveBeenCalledTimes(1);
    expect(lastLine()).toEqual({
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
        valid: false
      })
    ).not.toThrow();
  });

  it('reports refused only for a failed legacy signature while structured is required', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...FORMATS),
        fc.boolean(),
        fc.boolean(),
        (format, valid, required) => {
          if (required) {
            process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED = 'true';
          } else {
            delete process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED;
          }
          recordWriteSignatureFormat({ surface: 'drop', format, valid });
          let expected = 'invalid';
          if (valid) {
            expected = 'valid';
          } else if (format === 'legacy_text' && required) {
            expected = 'refused';
          }
          expect(lastLine()).toEqual(
            expect.objectContaining({ Format: format, Outcome: expected })
          );
        }
      )
    );
  });
});
