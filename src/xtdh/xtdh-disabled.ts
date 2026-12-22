import { CustomApiCompliantException } from '@/exceptions';
import { IDENTITY_FROZEN_STATUS } from '@/identity-freeze/identity-freeze';

/**
 * xTDH is retired: nothing recalculates it, and xTDH grants can no longer be
 * created or changed. Five xTDH reads keep serving the last figures and
 * grants; the four reads nothing in the apps called any more are retired.
 *
 * A grant write and a retired read are refused with the status identity
 * writes get now that identities live on the 6529 chain (423), under their
 * own code.
 */
export const XTDH_DISABLED_CODE = 'XTDH_DISABLED';

export const XTDH_DISABLED_STATUS = IDENTITY_FROZEN_STATUS;

export const XTDH_DISABLED_MESSAGE =
  'xTDH is disabled. xTDH grants can no longer be created or changed.';

export const XTDH_READ_DISABLED_MESSAGE =
  'xTDH is disabled. This xTDH read is no longer served.';

export class XTdhDisabledException extends CustomApiCompliantException {
  constructor(message: string = XTDH_DISABLED_MESSAGE) {
    super(XTDH_DISABLED_STATUS, message, XTDH_DISABLED_CODE);
  }
}

/** The answer of a retired xTDH read. */
export class XTdhReadDisabledException extends XTdhDisabledException {
  constructor() {
    super(XTDH_READ_DISABLED_MESSAGE);
  }
}
