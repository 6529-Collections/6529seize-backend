import { Time } from '@/time';
import { XTdhDisabledException } from './xtdh-disabled';
import { XTdhGrantsFinder } from './xtdh-grants.finder';

describe('XTdhGrantsFinder.updateXTdhGrant', () => {
  it.each([null, Time.millis(1_900_000_000_000)])(
    'refuses with 423 XTDH_DISABLED before touching the grant (valid_to %s)',
    async (proposedValidTo) => {
      const repository = {
        executeNativeQueriesInTransaction: jest.fn(),
        lockGrantById: jest.fn()
      };
      const finder = new XTdhGrantsFinder(repository as never);

      await expect(
        finder.updateXTdhGrant({ grantId: 'grant-1', proposedValidTo }, {})
      ).rejects.toBeInstanceOf(XTdhDisabledException);
      expect(
        repository.executeNativeQueriesInTransaction
      ).not.toHaveBeenCalled();
      expect(repository.lockGrantById).not.toHaveBeenCalled();
    }
  );
});
