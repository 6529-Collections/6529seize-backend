import { CustomApiCompliantException } from '@/exceptions';
import { IDENTITY_FROZEN_STATUS } from '@/identity-freeze/identity-freeze';

/**
 * xTDH is retired: nothing recalculates it, and xTDH grants can no longer be
 * created or changed. xTDH reads keep serving the last figures and grants.
 *
 * A grant write is refused with the status identity writes get now that
 * identities live on the 6529 chain (423), under its own code.
 */
export const XTDH_DISABLED_CODE = 'XTDH_DISABLED';

export const XTDH_DISABLED_STATUS = IDENTITY_FROZEN_STATUS;

export const XTDH_DISABLED_MESSAGE =
  'xTDH is disabled. xTDH grants can no longer be created or changed.';

export class XTdhDisabledException extends CustomApiCompliantException {
  constructor() {
    super(XTDH_DISABLED_STATUS, XTDH_DISABLED_MESSAGE, XTDH_DISABLED_CODE);
  }
}

/**
 * Refuses an xTDH grant write. The API routes refuse first; the services call
 * this too, so a write that reaches them another way is refused the same way.
 */
export function assertXTdhGrantWritesAllowed(): void {
  throw new XTdhDisabledException();
}
