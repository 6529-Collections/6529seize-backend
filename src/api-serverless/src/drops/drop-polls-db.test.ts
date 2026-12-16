import {
  CHAIN_POLLS_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE
} from '@/constants';
import { AuthenticationContext } from '@/auth-context';
import { PageSortDirection } from '@/api/page-request';
import {
  CreateDropPollCommand,
  DropPollsDb,
  DropPollsOrderBy,
  DropPollState,
  talliesOf
} from './drop-polls.db';

function createPollCommand(): CreateDropPollCommand {
  return {
    id: 'poll-1',
    wave_id: 'wave-1',
    drop_id: 'drop-1',
    closing_time: 2_000,
    multichoice: false,
    anonymous: false,
    only_droppers_can_respond: false,
    options: [
      { option_no: 1, option_string: 'First' },
      { option_no: 2, option_string: 'Second' }
    ]
  };
}

function createDb() {
  const execute = jest.fn().mockResolvedValue([]);
  const oneOrNull = jest.fn().mockResolvedValue(null);
  const bulkInsert = jest.fn().mockResolvedValue(undefined);
  const transactionalConnection = { connection: { id: 'tx' } };
  const executeNativeQueriesInTransaction = jest.fn(async (fn) =>
    fn(transactionalConnection)
  );
  const service = new DropPollsDb(
    () =>
      ({
        execute,
        oneOrNull,
        bulkInsert,
        executeNativeQueriesInTransaction
      }) as any
  );

  return {
    service,
    execute,
    oneOrNull,
    bulkInsert,
    executeNativeQueriesInTransaction,
    transactionalConnection
  };
}

describe('DropPollsDb', () => {
  it('wraps poll and option inserts in a transaction when no caller connection is provided', async () => {
    const {
      service,
      execute,
      bulkInsert,
      executeNativeQueriesInTransaction,
      transactionalConnection
    } = createDb();
    const command = createPollCommand();

    await service.createPoll(command, {});

    expect(executeNativeQueriesInTransaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining(`insert into ${DROP_POLLS_TABLE}`),
      command,
      { wrappedConnection: transactionalConnection }
    );
    expect(bulkInsert).toHaveBeenCalledWith(
      DROP_POLL_OPTIONS_TABLE,
      expect.arrayContaining([
        expect.objectContaining({
          poll_id: 'poll-1',
          option_no: 1,
          option_string: 'First'
        }),
        expect.objectContaining({
          poll_id: 'poll-1',
          option_no: 2,
          option_string: 'Second'
        })
      ]),
      ['poll_id', 'wave_id', 'drop_id', 'option_no', 'option_string'],
      { connection: transactionalConnection },
      { connection: transactionalConnection }
    );
  });

  it('reuses an existing caller connection for poll and option inserts', async () => {
    const { service, execute, bulkInsert, executeNativeQueriesInTransaction } =
      createDb();
    const command = createPollCommand();
    const existingConnection = { connection: { id: 'existing' } };

    await service.createPoll(command, { connection: existingConnection });

    expect(executeNativeQueriesInTransaction).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining(`insert into ${DROP_POLLS_TABLE}`),
      command,
      { wrappedConnection: existingConnection }
    );
    expect(bulkInsert).toHaveBeenCalledWith(
      DROP_POLL_OPTIONS_TABLE,
      expect.any(Array),
      ['poll_id', 'wave_id', 'drop_id', 'option_no', 'option_string'],
      { connection: existingConnection },
      { connection: existingConnection }
    );
  });

  it('maps authenticated poll vote option numbers when finding polls by drop ids', async () => {
    const { service, execute } = createDb();
    execute.mockResolvedValueOnce([
      {
        id: 'poll-1',
        wave_id: 'wave-1',
        drop_id: 'drop-1',
        closing_time: '2000',
        multichoice: 1,
        anonymous: 0,
        only_droppers_can_respond: 1,
        option_no: 1,
        option_string: 'First',
        votes: '5',
        voted_by_context_profile: 0
      },
      {
        id: 'poll-1',
        wave_id: 'wave-1',
        drop_id: 'drop-1',
        closing_time: '2000',
        multichoice: 1,
        anonymous: 0,
        only_droppers_can_respond: 1,
        option_no: 2,
        option_string: 'Second',
        votes: '3',
        voted_by_context_profile: 1
      }
    ]);

    const result = await service.findPollsByDropIds(['drop-1'], {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result['drop-1']).toMatchObject({
      id: 'poll-1',
      anonymous: false,
      only_droppers_can_respond: true,
      voted: [2],
      options: [
        {
          option_no: 1,
          votes: 5,
          voted_by_context_profile: false
        },
        {
          option_no: 2,
          votes: 3,
          voted_by_context_profile: true
        }
      ]
    });
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('viewer_votes.voter_id = :contextProfileId'),
      {
        dropIds: ['drop-1'],
        contextProfileId: 'viewer-1'
      },
      { wrappedConnection: undefined }
    );
  });

  it('maps authenticated poll vote option numbers when finding wave polls', async () => {
    const { service, execute } = createDb();
    execute
      .mockResolvedValueOnce([
        {
          id: 'poll-1',
          wave_id: 'wave-1',
          drop_id: 'drop-1',
          closing_time: '2000',
          multichoice: 1,
          anonymous: '1',
          only_droppers_can_respond: '0',
          created_at: '1000'
        }
      ])
      .mockResolvedValueOnce([
        {
          poll_id: 'poll-1',
          wave_id: 'wave-1',
          drop_id: 'drop-1',
          option_no: 2,
          option_string: 'Second',
          votes: '3',
          voted_by_context_profile: 1
        },
        {
          poll_id: 'poll-1',
          wave_id: 'wave-1',
          drop_id: 'drop-1',
          option_no: 1,
          option_string: 'First',
          votes: '5',
          voted_by_context_profile: 0
        }
      ]);

    const result = await service.findWavePolls(
      {
        waveId: 'wave-1',
        limit: 20,
        offset: 0,
        order: PageSortDirection.ASC,
        orderBy: DropPollsOrderBy.CREATED_AT,
        state: null,
        now: 1_500
      },
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'poll-1',
      anonymous: true,
      only_droppers_can_respond: false,
      voted: [2],
      options: [
        {
          option_no: 2,
          voted_by_context_profile: true
        },
        {
          option_no: 1,
          voted_by_context_profile: false
        }
      ]
    });
    expect(execute.mock.calls[1][1]).toEqual({
      pollIds: ['poll-1'],
      contextProfileId: 'viewer-1'
    });
  });

  it('sorts wave polls by closing time and filters closed polls', async () => {
    const { service, execute } = createDb();

    const result = await service.findWavePolls(
      {
        waveId: 'wave-1',
        limit: 10,
        offset: 5,
        order: PageSortDirection.DESC,
        orderBy: DropPollsOrderBy.CLOSING_TIME,
        state: DropPollState.CLOSED,
        now: 2_000
      },
      {}
    );

    expect(result).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('and p.closing_time <= :now');
    expect(sql).toContain('order by p.closing_time DESC, p.id DESC');
    expect(params).toEqual({
      waveId: 'wave-1',
      now: 2_000,
      limit: 10,
      offset: 5
    });
  });

  it('counts only open wave polls when open state is requested', async () => {
    const { service, oneOrNull } = createDb();
    oneOrNull.mockResolvedValueOnce({ cnt: '3' });

    const count = await service.countWavePolls(
      {
        waveId: 'wave-1',
        state: DropPollState.OPEN,
        now: 2_000
      },
      {}
    );

    expect(count).toBe(3);
    const [sql, params] = oneOrNull.mock.calls[0];
    expect(sql).toContain('and p.closing_time > :now');
    expect(params).toEqual({
      waveId: 'wave-1',
      now: 2_000
    });
  });

  it('counts all open wave polls as unanswered without a read context profile', async () => {
    const { service, oneOrNull } = createDb();
    oneOrNull.mockResolvedValueOnce({ cnt: '4' });

    const count = await service.countOpenUnansweredWavePolls(
      {
        waveId: 'wave-1',
        now: 2_000
      },
      {}
    );

    expect(count).toBe(4);
    const [sql, params] = oneOrNull.mock.calls[0];
    expect(sql).toContain('and p.closing_time > :now');
    expect(sql).toContain(':contextProfileId is null');
    expect(sql).toContain(`from ${DROP_POLL_VOTES_TABLE} v`);
    expect(params).toEqual({
      waveId: 'wave-1',
      now: 2_000,
      contextProfileId: null
    });
  });

  it('excludes open wave polls already answered by the read context profile', async () => {
    const { service, oneOrNull } = createDb();
    oneOrNull.mockResolvedValueOnce({ cnt: 2 });

    const count = await service.countOpenUnansweredWavePolls(
      {
        waveId: 'wave-1',
        now: 2_000
      },
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(count).toBe(2);
    const [sql, params] = oneOrNull.mock.calls[0];
    expect(sql).toContain('not exists');
    expect(sql).toContain('v.poll_id = p.id');
    expect(sql).toContain('and v.voter_id = :contextProfileId');
    expect(params).toEqual({
      waveId: 'wave-1',
      now: 2_000,
      contextProfileId: 'viewer-1'
    });
  });

  it('skips replacing voter votes when selected options are unchanged', async () => {
    const { service, execute, bulkInsert } = createDb();
    execute.mockResolvedValueOnce([{ option_no: '2' }, { option_no: 3 }]);

    const result = await service.replaceVoterVotes(
      {
        pollId: 'poll-1',
        waveId: 'wave-1',
        dropId: 'drop-1',
        voterId: 'voter-1',
        optionNos: [3, 2],
        voteTime: 1_000
      },
      {}
    );

    expect(result).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining(`from ${DROP_POLL_VOTES_TABLE}`),
      { pollId: 'poll-1', voterId: 'voter-1' },
      { wrappedConnection: undefined }
    );
    expect(bulkInsert).not.toHaveBeenCalled();
  });

  it('reports changed and replaces voter votes when selected options differ', async () => {
    const { service, execute, bulkInsert } = createDb();
    execute.mockResolvedValueOnce([{ option_no: 1 }]);

    const result = await service.replaceVoterVotes(
      {
        pollId: 'poll-1',
        waveId: 'wave-1',
        dropId: 'drop-1',
        voterId: 'voter-1',
        optionNos: [2],
        voteTime: 1_000
      },
      {}
    );

    expect(result).toBe(true);
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(`delete from ${DROP_POLL_VOTES_TABLE}`),
      { pollId: 'poll-1', voterId: 'voter-1' },
      { wrappedConnection: undefined }
    );
    expect(bulkInsert).toHaveBeenCalledWith(
      DROP_POLL_VOTES_TABLE,
      [
        {
          poll_id: 'poll-1',
          wave_id: 'wave-1',
          drop_id: 'drop-1',
          option_no: 2,
          vote_time: 1_000,
          voter_id: 'voter-1'
        }
      ],
      ['poll_id', 'wave_id', 'drop_id', 'option_no', 'vote_time', 'voter_id'],
      {}
    );
  });

  it('drops source poll votes when the merge target already voted in the same poll', async () => {
    const { service, execute } = createDb();

    await service.mergeOnProfileIdChange(
      { previous_id: 'source-profile', new_id: 'target-profile' },
      {}
    );

    expect(execute.mock.calls[0][0]).toContain(
      'target_votes.poll_id = source_votes.poll_id'
    );
    expect(execute.mock.calls[0][0]).not.toContain('target_votes.option_no');
  });

  describe("a poll made on the 6529 chain shows the chain's counts", () => {
    const CHAIN_POLL = `0x${'b7'.repeat(32)}`;
    const optionRow = (
      optionNo: number,
      votes: string,
      voted: number,
      id = CHAIN_POLL
    ) => ({
      id,
      wave_id: 'wave-1',
      drop_id: `drop-${id}`,
      closing_time: '2000',
      multichoice: 1,
      anonymous: 0,
      only_droppers_can_respond: 0,
      option_no: optionNo,
      option_string: `Choice ${optionNo}`,
      votes,
      voted_by_context_profile: voted
    });

    it('takes each count from the tally, keeping who answered from the rows', async () => {
      const { service, execute } = createDb();
      execute
        // One identity's ballot is known; the chain counts three.
        .mockResolvedValueOnce([
          optionRow(1, '1', 1),
          optionRow(2, '0', 0),
          optionRow(1, '4', 0, 'poll-6529'),
          optionRow(2, '2', 0, 'poll-6529')
        ])
        .mockResolvedValueOnce([
          { poll_id: CHAIN_POLL, data: { tallies: [2, 1], ballots: 3 } }
        ]);

      const result = await service.findPollsByDropIds(
        [`drop-${CHAIN_POLL}`, 'drop-poll-6529'],
        { authenticationContext: AuthenticationContext.fromProfileId('v-1') }
      );

      expect(
        result[`drop-${CHAIN_POLL}`].options.map((o) => [o.option_no, o.votes])
      ).toEqual([
        [1, 2],
        [2, 1]
      ]);
      expect(result[`drop-${CHAIN_POLL}`].voted).toEqual([1]);
      // A poll of 6529.io's own counts its rows.
      expect(
        result['drop-poll-6529'].options.map((o) => [o.option_no, o.votes])
      ).toEqual([
        [1, 4],
        [2, 2]
      ]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[1][0]).toContain(CHAIN_POLLS_TABLE);
      expect(execute.mock.calls[1][1]).toEqual({ ids: [CHAIN_POLL] });
    });

    it('takes the tallies on the wave polls list too, as JSON text or parsed', async () => {
      const { service, execute } = createDb();
      execute
        .mockResolvedValueOnce([
          {
            id: CHAIN_POLL,
            wave_id: 'wave-1',
            drop_id: 'drop-1',
            closing_time: '2000',
            multichoice: 0,
            anonymous: 0,
            only_droppers_can_respond: 0,
            created_at: '1000'
          }
        ])
        .mockResolvedValueOnce([
          {
            poll_id: CHAIN_POLL,
            wave_id: 'wave-1',
            drop_id: 'drop-1',
            option_no: 1,
            option_string: 'Yes',
            votes: '0',
            voted_by_context_profile: 0
          },
          {
            poll_id: CHAIN_POLL,
            wave_id: 'wave-1',
            drop_id: 'drop-1',
            option_no: 2,
            option_string: 'No',
            votes: '0',
            voted_by_context_profile: 0
          }
        ])
        .mockResolvedValueOnce([
          { poll_id: CHAIN_POLL, data: '{"tallies":[7,3]}' }
        ]);

      const [poll] = await service.findWavePolls(
        {
          waveId: 'wave-1',
          limit: 20,
          offset: 0,
          order: PageSortDirection.ASC,
          orderBy: DropPollsOrderBy.CREATED_AT,
          state: null,
          now: 1_500
        },
        {}
      );

      expect(poll.options.map((o) => o.votes)).toEqual([7, 3]);
    });

    it('keeps the counted rows when the chain row has no readable tallies', async () => {
      const { service, execute } = createDb();
      execute
        .mockResolvedValueOnce([optionRow(1, '1', 0), optionRow(2, '1', 0)])
        .mockResolvedValueOnce([
          { poll_id: CHAIN_POLL, data: { tallies: ['x', 1] } }
        ]);

      const result = await service.findPollsByDropIds(
        [`drop-${CHAIN_POLL}`],
        {}
      );

      expect(result[`drop-${CHAIN_POLL}`].options.map((o) => o.votes)).toEqual([
        1, 1
      ]);
      expect(talliesOf('{')).toBeNull();
      expect(talliesOf({ tallies: [1, -1] })).toBeNull();
      expect(talliesOf({ tallies: ['2', 3] })).toEqual([2, 3]);
      for (const invalid of [null, true, '', ' ', '1e2', [], { toString: 1 }]) {
        expect(talliesOf({ tallies: [1, invalid] })).toBeNull();
      }
    });
  });
});
