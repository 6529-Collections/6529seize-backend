import { CustomApiCompliantException } from '@/exceptions';
import { IDENTITY_FROZEN_STATUS } from '@/identity-freeze/identity-freeze';
import {
  assertXTdhGrantWritesAllowed,
  XTDH_DISABLED_CODE,
  XTDH_DISABLED_MESSAGE,
  XTDH_DISABLED_STATUS,
  XTdhDisabledException
} from './xtdh-disabled';

describe('xTDH disabled', () => {
  it('uses the status identity writes get, under its own code', () => {
    expect(XTDH_DISABLED_STATUS).toBe(423);
    expect(XTDH_DISABLED_STATUS).toBe(IDENTITY_FROZEN_STATUS);
    expect(XTDH_DISABLED_CODE).toBe('XTDH_DISABLED');
  });

  it('carries status, code and message on the exception', () => {
    const error = new XTdhDisabledException();

    expect(error).toBeInstanceOf(CustomApiCompliantException);
    expect(error.getStatusCode()).toBe(423);
    expect(error.code).toBe('XTDH_DISABLED');
    expect(error.message).toBe(XTDH_DISABLED_MESSAGE);
    expect(error.message).toMatch(/xTDH is disabled/);
  });

  it('refuses every grant write', () => {
    expect(() => assertXTdhGrantWritesAllowed()).toThrow(XTdhDisabledException);
  });
});
