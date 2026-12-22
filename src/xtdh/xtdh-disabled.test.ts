import { CustomApiCompliantException } from '@/exceptions';
import { IDENTITY_FROZEN_STATUS } from '@/identity-freeze/identity-freeze';
import {
  XTDH_DISABLED_CODE,
  XTDH_DISABLED_MESSAGE,
  XTDH_DISABLED_STATUS,
  XTDH_READ_DISABLED_MESSAGE,
  XTdhDisabledException,
  XTdhReadDisabledException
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

  it('refuses a retired read with the same status and code, and its own message', () => {
    const error = new XTdhReadDisabledException();

    expect(error).toBeInstanceOf(XTdhDisabledException);
    expect(error.getStatusCode()).toBe(423);
    expect(error.code).toBe('XTDH_DISABLED');
    expect(error.message).toBe(XTDH_READ_DISABLED_MESSAGE);
    expect(error.message).not.toBe(XTDH_DISABLED_MESSAGE);
    expect(error.message).toMatch(/xTDH is disabled/);
  });
});
