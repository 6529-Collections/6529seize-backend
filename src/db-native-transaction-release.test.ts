// A data source whose query runners are fakes, so the loop transaction's
// connection handling can be checked without a database.
const mockRunner = {
  isTransactionActive: false,
  connect: jest.fn(),
  startTransaction: jest.fn(),
  commitTransaction: jest.fn(),
  rollbackTransaction: jest.fn(),
  release: jest.fn()
};

jest.mock('typeorm', () => {
  const actual = jest.requireActual('typeorm');
  class FakeDataSource {
    isInitialized = true;
    async initialize() {
      return this;
    }
    createQueryRunner() {
      return mockRunner;
    }
  }
  return { ...actual, DataSource: FakeDataSource };
});

import { connect } from '@/db';
import { SqlExecutor, sqlExecutor } from '@/sql-executor';

describe('loop transactions release their pooled connection', () => {
  // db.ts's executor, as connect() installs it. Taken here: the shared test
  // setup puts its own executor back before each test.
  let loopExecutor: SqlExecutor;

  beforeAll(async () => {
    await connect([]);
    loopExecutor = sqlExecutor;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRunner.isTransactionActive = false;
    mockRunner.connect.mockResolvedValue({});
    mockRunner.startTransaction.mockImplementation(async () => {
      mockRunner.isTransactionActive = true;
    });
    mockRunner.commitTransaction.mockImplementation(async () => {
      mockRunner.isTransactionActive = false;
    });
    mockRunner.rollbackTransaction.mockImplementation(async () => {
      mockRunner.isTransactionActive = false;
    });
    mockRunner.release.mockResolvedValue(undefined);
  });

  it('releases the connection when BEGIN fails', async () => {
    mockRunner.startTransaction.mockRejectedValue(new Error('BEGIN failed'));
    const work = jest.fn();

    await expect(
      loopExecutor.executeNativeQueriesInTransaction(work)
    ).rejects.toThrow('BEGIN failed');

    expect(work).not.toHaveBeenCalled();
    expect(mockRunner.commitTransaction).not.toHaveBeenCalled();
    expect(mockRunner.release).toHaveBeenCalledTimes(1);
  });

  it('releases the runner when the pool cannot hand out a connection', async () => {
    mockRunner.connect.mockRejectedValue(new Error('pool exhausted'));

    await expect(
      loopExecutor.executeNativeQueriesInTransaction(jest.fn())
    ).rejects.toThrow('pool exhausted');

    expect(mockRunner.startTransaction).not.toHaveBeenCalled();
    expect(mockRunner.rollbackTransaction).not.toHaveBeenCalled();
    expect(mockRunner.release).toHaveBeenCalledTimes(1);
  });

  it('still commits and releases once on success', async () => {
    await expect(
      loopExecutor.executeNativeQueriesInTransaction(async () => 'done')
    ).resolves.toBe('done');

    expect(mockRunner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(mockRunner.release).toHaveBeenCalledTimes(1);
  });

  it('still rolls back and releases once when the work fails', async () => {
    await expect(
      loopExecutor.executeNativeQueriesInTransaction(async () => {
        throw new Error('work failed');
      })
    ).rejects.toThrow('work failed');

    expect(mockRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(mockRunner.release).toHaveBeenCalledTimes(1);
  });
});
