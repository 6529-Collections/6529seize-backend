import { IdentityContentKind } from '@/entities/IIdentityContent';

/** What the intake asks a screening provider about one upload. */
export interface ScreeningRequest {
  readonly kind: IdentityContentKind;
  /** Raw CID of exactly `bytes`. */
  readonly cid: string;
  readonly contentType: string;
  readonly bytes: Buffer;
  /** The uploader's profile id, for the provider's own records. */
  readonly profileId: string;
}

/**
 * A provider's answer. Only `pass` lets the intake store the content or
 * answer its CID. `hold` waits for review; `refuse` is final for these
 * bytes. `unavailable` means no provider could answer: the intake then
 * stores nothing, exactly as for `refuse`.
 */
export type ScreeningVerdict =
  | {
      readonly verdict: 'pass';
      readonly provider: string;
      readonly ref?: string;
    }
  | {
      readonly verdict: 'hold' | 'refuse';
      readonly provider: string;
      readonly ref?: string;
      /** A short code for the record; never the content. */
      readonly reason?: string;
    }
  | { readonly verdict: 'unavailable'; readonly reason: string };

/**
 * The one place a screening provider plugs in (known-image hash matching,
 * classifiers, text checks). It must answer `pass` only for content it has
 * checked, and must not throw: an error is taken as `unavailable`.
 */
export interface ScreeningGate {
  screen(request: ScreeningRequest): Promise<ScreeningVerdict>;
}

/**
 * The gate until a provider is set up: it passes nothing, so the intake
 * stores nothing and answers no CID.
 */
export const closedScreeningGate: ScreeningGate = {
  async screen() {
    return { verdict: 'unavailable', reason: 'no_screening_provider' };
  }
};

/** The longest values the uploads table keeps. */
const MAX_PROVIDER = 50;
const MAX_REF = 200;
const MAX_REASON = 100;

function textUpTo(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function optionalUpTo(value: unknown, max: number): boolean {
  return value === undefined || value === null || textUpTo(value, max);
}

/**
 * Asks `gate`, taking a throw or a malformed answer as `unavailable`. An
 * answer is malformed if a field is of the wrong type or too long to
 * record; only the known fields are kept.
 */
export async function screenFailingClosed(
  gate: ScreeningGate,
  request: ScreeningRequest
): Promise<ScreeningVerdict> {
  try {
    const answer: unknown = await gate.screen(request);
    const it = (answer ?? {}) as Record<string, unknown>;
    switch (it.verdict) {
      case 'pass':
      case 'hold':
      case 'refuse':
        if (
          textUpTo(it.provider, MAX_PROVIDER) &&
          it.provider.length > 0 &&
          optionalUpTo(it.ref, MAX_REF) &&
          (it.verdict === 'pass' || optionalUpTo(it.reason, MAX_REASON))
        ) {
          const ref = typeof it.ref === 'string' ? it.ref : undefined;
          if (it.verdict === 'pass') {
            return { verdict: 'pass', provider: it.provider, ref };
          }
          const reason = typeof it.reason === 'string' ? it.reason : undefined;
          return { verdict: it.verdict, provider: it.provider, ref, reason };
        }
        break;
      case 'unavailable':
        if (textUpTo(it.reason, MAX_REASON)) {
          return { verdict: 'unavailable', reason: it.reason };
        }
        break;
    }
    return { verdict: 'unavailable', reason: 'malformed_answer' };
  } catch {
    return { verdict: 'unavailable', reason: 'screening_error' };
  }
}
