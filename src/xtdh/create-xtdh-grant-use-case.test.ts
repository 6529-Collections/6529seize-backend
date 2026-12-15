import fc from 'fast-check';
import { Time } from '@/time';
import { CreateXTdhGrantUseCase } from './create-xtdh-grant.use-case';
import {
  XTDH_DISABLED_CODE,
  XTDH_DISABLED_STATUS,
  XTdhDisabledException
} from './xtdh-disabled';

function useCase() {
  const repository = {
    executeNativeQueriesInTransaction: jest.fn(),
    countPendingGrantsByGrantor: jest.fn(),
    insertGrant: jest.fn()
  };
  const indexing = { upsertOrSelectCollection: jest.fn() };
  const limits = jest.fn(() => ({
    maxTokens: 10,
    maxRangeWidth: 5,
    maxPendingGrants: 2
  }));
  return {
    repository,
    indexing,
    limits,
    useCase: new CreateXTdhGrantUseCase(
      repository as never,
      indexing as never,
      limits
    )
  };
}

describe('CreateXTdhGrantUseCase', () => {
  it('refuses every grant with 423 XTDH_DISABLED before checking or writing anything', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string(), { maxLength: 5 }),
        fc.boolean(),
        fc.option(fc.nat(), { nil: null }),
        async (target_tokens, is_irrevocable, valid_to) => {
          const { useCase: subject, repository, indexing, limits } = useCase();

          const error = await subject
            .handle(
              {
                target_chain: 1,
                target_contract: '0x0000000000000000000000000000000000000001',
                target_tokens,
                valid_to: valid_to === null ? null : Time.millis(valid_to),
                rate: 1,
                is_irrevocable,
                grantor_id: 'grantor'
              },
              {}
            )
            .catch((e: unknown) => e);

          expect(error).toBeInstanceOf(XTdhDisabledException);
          expect((error as XTdhDisabledException).getStatusCode()).toBe(
            XTDH_DISABLED_STATUS
          );
          expect((error as XTdhDisabledException).code).toBe(
            XTDH_DISABLED_CODE
          );
          expect(limits).not.toHaveBeenCalled();
          expect(
            repository.executeNativeQueriesInTransaction
          ).not.toHaveBeenCalled();
          expect(repository.insertGrant).not.toHaveBeenCalled();
          expect(indexing.upsertOrSelectCollection).not.toHaveBeenCalled();
        }
      ),
      { numRuns: 25 }
    );
  });
});
