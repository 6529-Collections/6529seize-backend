import { XTdhIdentitySnapshotDb } from './xtdh-identity-snapshot.db';
import { SqlExecutor } from '@/sql-executor';
import { XTdhIdentitySnapshotChangedError } from '@/xtdh/xtdh-identity-snapshot-changed-error';

const connection = { connection: null };
const rows = [{ consolidation_key: 'key', profile_id: 'profile' }];
function fixture(current = rows) {
  const execute = jest
    .fn()
    .mockResolvedValueOnce(current)
    .mockResolvedValueOnce(rows)
    .mockResolvedValue([]);
  const bulkInsert = jest.fn();
  const bulkUpsert = jest.fn();
  const db = { execute, bulkInsert, bulkUpsert } as unknown as SqlExecutor;
  return {
    repo: new XTdhIdentitySnapshotDb(() => db),
    execute,
    bulkInsert,
    bulkUpsert
  };
}

const SWITCH_ON_ENV = ['FEATURE_IDENTITY_ON_CHAIN', 'IDENTITY_SWITCH_ON_AT'];

// Runs the body with the switch-on env set as given (unset when undefined)
// and restores the caller's env afterwards.
async function withSwitchOnEnv(
  values: Record<string, string | undefined>,
  body: () => Promise<void>
) {
  const original = SWITCH_ON_ENV.map((name) => ({
    name,
    value: process.env[name]
  }));
  const set = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  for (const name of SWITCH_ON_ENV) set(name, values[name]);
  try {
    await body();
  } finally {
    for (const { name, value } of original) set(name, value);
  }
}

it('publishes all xTDH fields together using current REP and TDH', async () => {
  await withSwitchOnEnv({}, async () => {
    const { repo, execute } = fixture();
    await repo.publish({ connection });
    expect(execute.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(execute.mock.calls[2][0]).toMatch(
      /i\.xtdh_rate = w\.xtdh_rate,\s+i\.level_raw = i\.rep \+ i\.tdh \+ w\.xtdh$/
    );
    expect(execute.mock.calls[2][0]).not.toMatch(/SET i\.rep|i\.tdh =/);
    expect(execute.mock.calls[2][2]).toEqual({ wrappedConnection: connection });
  });
});

it('leaves levels alone once identities are on the chain', async () => {
  await withSwitchOnEnv({ FEATURE_IDENTITY_ON_CHAIN: 'true' }, async () => {
    const { repo, execute } = fixture();
    await repo.publish({ connection });
    expect(execute.mock.calls[2][0]).toMatch(/i\.xtdh_rate = w\.xtdh_rate$/);
    expect(execute.mock.calls[2][0]).not.toContain('level_raw');
  });
});

it.each(
  [
    [],
    [{ consolidation_key: 'changed', profile_id: 'profile' }],
    [{ consolidation_key: 'key', profile_id: 'changed' }]
  ].map((current) => ({ current }))
)(
  'rejects changed identity membership before publishing',
  async ({ current }) => {
    const { repo, execute } = fixture(current);
    await expect(repo.publish({ connection })).rejects.toThrow(
      XTdhIdentitySnapshotChangedError
    );
    expect(execute).toHaveBeenCalledTimes(2);
  }
);

it('prepares private working data using a nonlocking SELECT', async () => {
  const { repo, execute, bulkInsert } = fixture();
  execute
    .mockReset()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(rows);
  await repo.prepare({ connection });
  expect(execute.mock.calls[1][0]).toContain('CREATE TEMPORARY TABLE');
  expect(execute.mock.calls[2][0]).toBe(
    'SELECT consolidation_key, profile_id FROM identities'
  );
  expect(bulkInsert).toHaveBeenCalledWith(
    'xtdh_identity_work',
    [expect.objectContaining({ ...rows[0], xtdh: 0, produced_xtdh: 0 })],
    [
      'consolidation_key',
      'profile_id',
      'produced_xtdh',
      'granted_xtdh',
      'xtdh',
      'xtdh_rate'
    ],
    { connection }
  );
});

it('leaves identities created after the snapshot outside this publication', async () => {
  const { repo, execute } = fixture([
    ...rows,
    { consolidation_key: 'new', profile_id: 'new' }
  ]);
  await repo.publish({ connection });
  expect(execute.mock.calls[2][0]).toContain('JOIN xtdh_identity_work');
});
