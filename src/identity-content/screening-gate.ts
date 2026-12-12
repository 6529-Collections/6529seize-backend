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

/** Asks `gate`, taking a throw or a malformed answer as `unavailable`. */
export async function screenFailingClosed(
  gate: ScreeningGate,
  request: ScreeningRequest
): Promise<ScreeningVerdict> {
  try {
    const answer = await gate.screen(request);
    switch (answer?.verdict) {
      case 'pass':
      case 'hold':
      case 'refuse':
        if (typeof answer.provider === 'string' && answer.provider) {
          return answer;
        }
        break;
      case 'unavailable':
        return answer;
    }
    return { verdict: 'unavailable', reason: 'malformed_answer' };
  } catch {
    return { verdict: 'unavailable', reason: 'screening_error' };
  }
}
