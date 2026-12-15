import { ForbiddenException } from '@/exceptions';
import { Time } from '@/time';
import {
  XTdhGrantEntity,
  XTdhGrantStatus,
  XTdhGrantTokenMode
} from '@/entities/IXTdhGrant';
import { XTdhGrantsFinder } from './xtdh-grants.finder';
import { XTDH_GRANT_END_EARLIER_ONLY_MESSAGE } from './xtdh-ending';

const DAY = 24 * 60 * 60 * 1000;

function grant(overrides: Partial<XTdhGrantEntity> = {}): XTdhGrantEntity {
  const now = Date.now();
  return {
    id: 'grant',
    tokenset_id: null,
    replaced_grant_id: null,
    grantor_id: 'grantor',
    target_chain: 1,
    target_contract: '0x0000000000000000000000000000000000000001',
    target_partition: '1:0x0000000000000000000000000000000000000001',
    token_mode: XTdhGrantTokenMode.ALL,
    created_at: now - 10 * DAY,
    updated_at: now - 10 * DAY,
    valid_from: now - 10 * DAY,
    valid_to: now + 5 * DAY,
    rate: 100,
    status: XTdhGrantStatus.GRANTED,
    error_details: null,
    is_irrevocable: false,
    ...overrides
  } as XTdhGrantEntity;
}

function finder(before: XTdhGrantEntity) {
  const repository = {
    executeNativeQueriesInTransaction: jest.fn(
      async (run: (connection: unknown) => Promise<unknown>) => run({})
    ),
    lockGrantById: jest.fn().mockResolvedValue(before),
    updateStatus: jest.fn(),
    insertGrant: jest.fn(),
    getGrantsByIds: jest.fn(async (ids: string[]) =>
      ids.map((id) => ({ ...before, id }))
    ),
    getGrantsTokenCounts: jest.fn().mockResolvedValue({}),
    getCollectionNames: jest.fn().mockResolvedValue({}),
    getXTdhGrantedByGrantIds: jest.fn().mockResolvedValue({})
  };
  const ctx = {
    authenticationContext: { getLoggedInUsersProfileId: () => 'grantor' }
  } as never;
  return {
    repository,
    update: (proposedValidTo: Time | null) =>
      new XTdhGrantsFinder(repository as never).updateXTdhGrant(
        { grantId: before.id, proposedValidTo },
        ctx
      )
  };
}

describe('XTdhGrantsFinder.updateXTdhGrant after the grant stop', () => {
  const lengthenings: Array<{
    name: string;
    before: XTdhGrantEntity;
    proposed: Time | null;
  }> = [
    { name: 'no end date', before: grant(), proposed: null },
    {
      name: 'no end date on an open-ended grant',
      before: grant({ valid_to: null }),
      proposed: null
    },
    {
      name: 'a later end date',
      before: grant({ valid_to: 2_000_000_000_000 }),
      proposed: Time.millis(2_000_000_000_000 + DAY)
    },
    {
      name: 'the same end date',
      before: grant({ valid_to: 2_000_000_000_000 }),
      proposed: Time.millis(2_000_000_000_000)
    }
  ];

  it.each(lengthenings)(
    'refuses $name and changes nothing',
    async ({ before, proposed }) => {
      const { repository, update } = finder(before);

      const error = await update(proposed).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getStatusCode()).toBe(403);
      expect((error as Error).message).toBe(
        XTDH_GRANT_END_EARLIER_ONLY_MESSAGE
      );
      expect(repository.updateStatus).not.toHaveBeenCalled();
      expect(repository.insertGrant).not.toHaveBeenCalled();
    }
  );

  it('stops a grant that has run for days: disables it and inserts a replacement ending now', async () => {
    const before = grant();
    const { repository, update } = finder(before);
    const now = Time.now();

    const updated = await update(now);

    expect(repository.updateStatus).toHaveBeenCalledWith(
      {
        grantId: 'grant',
        status: XTdhGrantStatus.DISABLED,
        error: 'User updated the grant validity'
      },
      expect.anything()
    );
    expect(repository.insertGrant).toHaveBeenCalledTimes(1);
    const [replacement, tokens] = repository.insertGrant.mock.calls[0];
    expect(replacement).toEqual(
      expect.objectContaining({
        grantor_id: 'grantor',
        rate: before.rate,
        status: XTdhGrantStatus.GRANTED,
        valid_from: before.valid_from,
        valid_to: now.toMillis(),
        replaced_grant_id: 'grant'
      })
    );
    expect(replacement.id).not.toBe('grant');
    expect(tokens).toEqual([]);
    expect(updated.id).toBe(replacement.id);
  });

  it('stops an open-ended grant', async () => {
    const { repository, update } = finder(grant({ valid_to: null }));
    const now = Time.now();

    await update(now);

    expect(repository.insertGrant.mock.calls[0][0].valid_to).toBe(
      now.toMillis()
    );
  });

  it('revokes a grant: disables it and inserts nothing', async () => {
    const before = grant();
    const { repository, update } = finder(before);

    const updated = await update(Time.millis(before.valid_from!));

    expect(repository.updateStatus).toHaveBeenCalledWith(
      {
        grantId: 'grant',
        status: XTdhGrantStatus.DISABLED,
        error: 'User disabled the grant'
      },
      expect.anything()
    );
    expect(repository.insertGrant).not.toHaveBeenCalled();
    expect(updated.id).toBe('grant');
  });

  it('revokes a pending grant that has not started', async () => {
    const { repository, update } = finder(
      grant({ status: XTdhGrantStatus.PENDING, valid_from: null })
    );

    await update(Time.now());

    expect(repository.updateStatus).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'User disabled the grant' }),
      expect.anything()
    );
    expect(repository.insertGrant).not.toHaveBeenCalled();
  });
});
