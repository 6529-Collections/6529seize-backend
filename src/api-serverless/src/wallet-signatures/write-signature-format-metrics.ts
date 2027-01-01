import { Logger } from '@/logging';
import { isStructuredSignaturesRequired } from './structured-wallet-signatures';

// Signature formats seen on signed client writes (participatory drops and
// rememe submissions), so `AUTH_STRUCTURED_SIGNATURES_REQUIRED` can be enabled
// once no client still sends the old plain-text form. EMF lines on stdout (no
// CloudWatch API call or IAM change), like legacy-auth-metrics. Never records
// addresses, signatures, messages or payloads, and never changes a request.

const NAMESPACE = '6529/Auth';
const logger = Logger.get('WRITE_SIGNATURE_FORMAT_METRICS');

export type WriteSignatureSurface = 'drop' | 'rememe';

/**
 * The verification branch a signature took: `structured` for a `6529 Action`
 * message in `signature_message`, `memes_submission` for the JSON Memes
 * submission message, `legacy_text` for no `signature_message` (a signature
 * over the raw payload).
 */
export type WriteSignatureFormat =
  | 'structured'
  | 'memes_submission'
  | 'legacy_text';

/** `refused`: a legacy signature refused because structured is required. */
export type WriteSignatureOutcome = 'valid' | 'invalid' | 'refused';

/** A finished signature check, as reported by the verifier that ran it. */
export interface WriteSignatureCheck {
  readonly format: WriteSignatureFormat;
  readonly valid: boolean;
}

function outcomeOf({
  format,
  valid
}: WriteSignatureCheck): WriteSignatureOutcome {
  if (valid) {
    return 'valid';
  }
  return format === 'legacy_text' && isStructuredSignaturesRequired()
    ? 'refused'
    : 'invalid';
}

export function recordWriteSignatureFormat(
  record: WriteSignatureCheck & { readonly surface: WriteSignatureSurface }
): void {
  try {
    process.stdout.write(
      `${JSON.stringify({
        _type: '6529.write_signature_format.v1',
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: NAMESPACE,
              Dimensions: [
                ['Surface', 'Format'],
                ['Surface', 'Format', 'Outcome']
              ],
              Metrics: [{ Name: 'WriteSignatureFormat', Unit: 'Count' }]
            }
          ]
        },
        Surface: record.surface,
        Format: record.format,
        Outcome: outcomeOf(record),
        WriteSignatureFormat: 1
      })}\n`
    );
  } catch {
    // Telemetry must never change a request, not even through the logger
    // when stdout itself is failing.
    try {
      logger.error('Write signature format metric could not be emitted');
    } catch {
      // Nothing left to report to.
    }
  }
}
