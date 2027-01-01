import { apiCompliantErrorBody, isDesignedRetryResponse } from '@/exceptions';
import { shouldSentryHandleExpressError } from '@/api/sentry-express-error-handler';
import { ChainProofUnavailable, Denied } from './terms';

describe('ChainProofUnavailable', () => {
  it('answers exactly as Denied(503) but as a designed retry, out of Sentry', () => {
    const busy = new ChainProofUnavailable();
    const denied = new Denied(503);
    expect(busy).toBeInstanceOf(Denied);
    expect(busy.getStatusCode()).toBe(503);
    expect(apiCompliantErrorBody(busy)).toEqual(apiCompliantErrorBody(denied));
    expect(apiCompliantErrorBody(busy)).toEqual({
      error: 'Association unavailable'
    });
    expect(isDesignedRetryResponse(busy)).toBe(true);
    expect(busy.designedRetryLabel).toBe('WAVE_PEER_CHAIN_PROOF_UNAVAILABLE');
    expect(shouldSentryHandleExpressError(busy)).toBe(false);
  });

  it('leaves every other Denied as it was', () => {
    expect(isDesignedRetryResponse(new Denied(503))).toBe(false);
    expect(shouldSentryHandleExpressError(new Denied(503))).toBe(true);
    expect(shouldSentryHandleExpressError(new Denied(409))).toBe(false);
  });
});
