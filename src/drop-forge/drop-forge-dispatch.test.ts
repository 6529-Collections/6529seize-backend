import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  SchedulerClient
} from '@aws-sdk/client-scheduler';
import {
  GetQueueAttributesCommand,
  SendMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs';
import {
  scheduleLaunchGroups,
  queueLaunchCheck,
  launchNeedsContinuation,
  launchWatchdog,
  removeLaunchWatchdog,
  continueLaunch
} from '@/drop-forge/drop-forge.dispatch';
import { testLaunchData } from '@/drop-forge/drop-forge.test-fixtures';
import { LaunchRecord } from '@/drop-forge/drop-forge.types';
import { parseForgeDelivery } from '@/drop-forge/drop-forge.wake';

let send: jest.SpyInstance;
const previous = { ...process.env };
const source = { messageId: 'original-message' };
const record = (): LaunchRecord => ({
  id: 'launch',
  revision: 4,
  state: 'RUNNING',
  error: null,
  updated_at: 0,
  data: testLaunchData()
});
beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(0);
  process.env.DROP_FORGE_SCHEDULE_GROUP = 'drop-forge-staging';
  process.env.DROP_FORGE_SCHEDULER_ROLE_ARN =
    'arn:aws:iam::123456789012:role/scheduler';
  jest.spyOn(SQSClient.prototype, 'send').mockImplementation(async (command) =>
    command instanceof GetQueueAttributesCommand
      ? {
          Attributes: {
            QueueArn: 'arn:aws:sqs:eu-west-1:123456789012:drop-forge-launch'
          }
        }
      : { QueueUrl: 'queue' }
  );
  send = jest
    .spyOn(SchedulerClient.prototype, 'send')
    .mockResolvedValue({} as never);
});
afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...previous };
});

const queuedChecks = () =>
  jest
    .mocked(SQSClient.prototype.send)
    .mock.calls.map(([command]): unknown => command)
    .filter((command) => command instanceof SendMessageCommand);

it('keeps checking a manual receipt across several independent schedules, then stops', async () => {
  const launch = record();
  launch.state = 'PAUSED';
  launch.data.events = [];
  launch.data.manual_transactions = [
    { state: 'PENDING', hash: 'manual', mined: true }
  ];
  let delivery = parseForgeDelivery('{"id":"launch","revision":4}');
  let now = 1000;
  for (let check = 1; check <= 40; check++) {
    jest.mocked(Date.now).mockReturnValue(now * 1000);
    jest.mocked(SQSClient.prototype.send).mockClear();
    send.mockClear();
    launch.revision++;
    await continueLaunch(launch, now, true, {
      messageId: `check-${check}`,
      queueHops: delivery.queueHops
    });
    const queued = queuedChecks();
    if (check % 13 === 0) {
      expect(queued).toHaveLength(0);
      expect(send).toHaveBeenCalledTimes(1);
      const [command] = send.mock.calls[0];
      expect(command).toBeInstanceOf(CreateScheduleCommand);
      now += 65;
      expect(command.input).toMatchObject({
        GroupName: 'drop-forge-staging',
        ActionAfterCompletion: 'DELETE',
        ScheduleExpression: `at(${new Date(now * 1000).toISOString().slice(0, 19)})`,
        Target: {
          Arn: expect.stringMatching(/:drop-forge-launch$/),
          DeadLetterConfig: {
            Arn: expect.stringMatching(/:drop-forge-launch-dlq$/)
          }
        }
      });
      delivery = parseForgeDelivery(command.input.Target.Input);
      expect(delivery.queueHops).toBeUndefined();
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(queued).toHaveLength(1);
      expect(queued[0].input.DelaySeconds).toBe(15);
      now += 15;
      delivery = parseForgeDelivery(queued[0].input.MessageBody!);
      expect(delivery.queueHops).toBe(check % 13);
    }
    expect(delivery).toMatchObject({
      id: launch.id,
      revision: launch.revision
    });
  }
  launch.data.manual_transactions[0].state = 'CONFIRMED';
  jest.mocked(SQSClient.prototype.send).mockClear();
  await continueLaunch(launch, now, true, {
    ...source,
    queueHops: delivery.queueHops
  });
  expect(queuedChecks()).toHaveLength(0);
  expect(send).not.toHaveBeenCalled();
});

it('retains the signed transaction backoff and stable schedule name on duplicate delivery', async () => {
  const launch = record();
  launch.data.events = [];
  launch.data.actions[0].state = 'SIGNED';
  launch.data.actions[0].settlement_retry_at = 1900;
  jest.mocked(Date.now).mockReturnValue(1000 * 1000);
  const retry = { ...source, queueHops: 8 };
  await continueLaunch(launch, 1000, true, retry);
  jest.mocked(Date.now).mockReturnValue(1030 * 1000);
  launch.revision++;
  send.mockRejectedValueOnce(
    Object.assign(new Error('exists'), { name: 'ConflictException' })
  );
  await continueLaunch(launch, 1030, true, retry);
  expect(send.mock.calls[0][0].input.ScheduleExpression).toBe(
    'at(1970-01-01T00:31:40)'
  );
  expect(send.mock.calls[1][0].input.Name).toBe(
    send.mock.calls[0][0].input.Name
  );
  expect(JSON.parse(send.mock.calls[1][0].input.Target.Input)).toEqual({
    id: launch.id,
    revision: launch.revision
  });
  expect(queuedChecks()).toHaveLength(0);
});

it('deduplicates a delayed funding redelivery without suppressing a later independent check', async () => {
  const funding = { id: 'funding:test', revision: 0, queueHops: 8 };
  await queueLaunchCheck(funding, 60, 'first');
  jest.mocked(Date.now).mockReturnValue(30_000);
  await queueLaunchCheck(funding, 60, 'first');
  await queueLaunchCheck(funding, 60, 'next');
  const [first, retry, next] = send.mock.calls.map(
    ([command]) => command.input
  );
  expect(retry.ScheduleExpression).not.toBe(first.ScheduleExpression);
  expect(retry.Name).toBe(first.Name);
  expect(next.Name).not.toBe(first.Name);
  expect(JSON.parse(first.Target.Input)).toEqual({
    id: funding.id,
    revision: 0
  });
});

it('keeps a near phase on time and carries its queue count into the next check', async () => {
  const launch = record();
  launch.data.actions = [launch.data.actions[0]];
  launch.data.actions[0].due = 130;
  launch.data.post_mint_preview = { checked_at: 1 };
  await scheduleLaunchGroups(launch, 0);
  jest.mocked(Date.now).mockReturnValue(100_000);
  await scheduleLaunchGroups(launch, 100, 8);
  expect(queuedChecks()[0].input.DelaySeconds).toBe(30);
  const phase = parseForgeDelivery(queuedChecks()[0].input.MessageBody!);
  expect(phase).toEqual({ id: launch.id, revision: 0, queueHops: 9 });
  await queueLaunchCheck(phase, 60, source.messageId);
  await scheduleLaunchGroups(launch, 100, 12);
  expect(queuedChecks()).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(3);
  const [original, recheck, capped] = send.mock.calls.map(
    ([command]) => command.input
  );
  expect(recheck.ScheduleExpression).toBe('at(1970-01-01T00:02:45)');
  expect(capped.Name).toBe(original.Name);
  expect(capped.ScheduleExpression).toBe('at(1970-01-01T00:02:10)');
  expect(JSON.parse(capped.Target.Input)).toEqual({
    id: launch.id,
    revision: 0
  });
});

it('never falls back to self-triggering when the scheduler fails', async () => {
  send.mockRejectedValueOnce(new Error('access denied'));
  await expect(
    queueLaunchCheck(
      { id: 'funding:test', revision: 0, queueHops: 8 },
      60,
      source.messageId
    )
  ).rejects.toThrow('access denied');
  expect(queuedChecks()).toHaveLength(0);
});

it.each([-1, 0.1, '1', null, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid launch queue hop count %p',
  (queueHops) => {
    expect(() =>
      parseForgeDelivery(
        JSON.stringify({ id: 'launch', revision: 4, queueHops })
      )
    ).toThrow('Invalid launch queue hop count');
  }
);
it('establishes future phase and research wakes independently of a failed opening action', async () => {
  const launch = record();
  launch.data.actions[0].state = 'FAILED';
  launch.data.actions[0].window_reported = true;
  await scheduleLaunchGroups(launch, 0);
  expect(send).toHaveBeenCalled();
  const preview = launch.data.phases.at(-1)!.end + 900;
  expect(
    send.mock.calls.map(([command]) => command.input.ScheduleExpression)
  ).toContain(`at(${new Date(preview * 1000).toISOString().slice(0, 19)})`);
  for (const [command] of send.mock.calls) {
    expect(command).toBeInstanceOf(CreateScheduleCommand);
    expect(command.input).toEqual(
      expect.objectContaining({
        ActionAfterCompletion: 'DELETE',
        FlexibleTimeWindow: { Mode: 'OFF' }
      })
    );
    expect(JSON.parse(command.input.Target.Input)).toEqual({
      id: launch.id,
      revision: 0
    });
    expect(command.input.Target.DeadLetterConfig.Arn).toMatch(/-dlq$/);
  }
});
it('honors the signed action evidence backoff instead of an unrelated due action', async () => {
  const launch = record();
  launch.data.events = [];
  const action = launch.data.actions[0];
  action.state = 'SIGNED';
  action.retry_at = 1900;
  await continueLaunch(launch, 1000, true, source);
  expect(queuedChecks()[0].input.DelaySeconds).toBe(900);
});

it('schedules a supply recheck independently from new receipt polling while automation is off', async () => {
  const launch = record();
  launch.state = 'PAUSED';
  launch.data.events = [];
  launch.data.manual_transactions = [
    {
      hash: 'payment',
      action: 'PAY_ARTIST',
      state: 'PENDING',
      verification_retry_at: 1060
    }
  ];
  await continueLaunch(launch, 1000, true, source);
  expect(SQSClient.prototype.send).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ DelaySeconds: 60 })
    })
  );
  launch.data.manual_transactions.push({ hash: 'other', state: 'PENDING' });
  await continueLaunch(launch, 1000, true, source);
  expect(SQSClient.prototype.send).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ DelaySeconds: 15 })
    })
  );
});
it('does not requeue a manual proof awaiting review because another has a retry time', async () => {
  const launch = record();
  launch.state = 'PAUSED';
  launch.data.events = [];
  launch.data.manual_transactions = [
    { hash: 'review', state: 'PENDING', verification_error: 'Needs review' },
    { hash: 'retry', state: 'PENDING', verification_retry_at: 1060 }
  ];
  expect(launchNeedsContinuation(launch, 1000, true)).toBe(false);
  await continueLaunch(launch, 1000, true, source);
  expect(SQSClient.prototype.send).not.toHaveBeenCalled();
});
it.each(['preview', 'payment'])(
  'backs off when the %s recheck is overdue',
  async (kind) => {
    const launch = record();
    launch.state = 'PAUSED';
    launch.data.events = [];
    if (kind === 'preview') {
      launch.data.preview_retry_at = 999;
      launch.data.actions[0].state = 'SIGNED';
      launch.data.actions[0].retry_at = 1060;
    } else
      launch.data.manual_transactions = [
        {
          hash: 'payment',
          action: 'PAY_ARTIST',
          state: 'PENDING',
          verification_retry_at: 999
        }
      ];
    await continueLaunch(launch, 1000, true, source);
    expect(SQSClient.prototype.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ DelaySeconds: 15 })
      })
    );
  }
);
it('checks a manual receipt after 15 seconds while the wallet waits to retry', async () => {
  const launch = record();
  launch.data.events = [];
  launch.data.wallet_blocks = {
    'phase-0': { reason: 'ADMIN_REQUIRED', attempts: 1, retry_at: 3000 }
  };
  launch.data.manual_transactions = [{ hash: 'manual', state: 'PENDING' }];
  await continueLaunch(launch, 1000, true, source);
  const commands = jest.mocked(SQSClient.prototype.send).mock.calls;
  expect(commands.map(([command]) => command)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        input: expect.objectContaining({ DelaySeconds: 15 })
      })
    ])
  );
});
it.each(['SIGNED', 'RESERVED'] as const)(
  'checks a %s action before the backoff for an old manual receipt',
  async (state) => {
    const launch = record();
    launch.data.events = [];
    launch.data.manual_transactions = [
      { hash: 'manual', state: 'PENDING', submitted_at: 1 }
    ];
    launch.data.actions[0].state = state;
    await continueLaunch(launch, 1000, true, source);
    expect(SQSClient.prototype.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ DelaySeconds: 15 })
      })
    );
  }
);
it('keeps immutable schedules when duplicate delivery races, but surfaces other scheduling failures', async () => {
  send.mockRejectedValueOnce(
    Object.assign(new Error('exists'), { name: 'ConflictException' })
  );
  await expect(
    launchWatchdog({ id: 'launch', revision: 1 }, 1000)
  ).resolves.toBeDefined();
  send.mockRejectedValueOnce(new Error('denied'));
  await expect(
    launchWatchdog({ id: 'launch', revision: 1 }, 1001)
  ).rejects.toThrow('denied');
});
it('removes a watchdog only on normal completion and tolerates its already-firing race', async () => {
  const key = await launchWatchdog({ id: 'launch', revision: 1 }, 1000);
  send.mockRejectedValueOnce(
    Object.assign(new Error('fired'), { name: 'ResourceNotFoundException' })
  );
  await removeLaunchWatchdog('launch', key);
  expect(send.mock.calls[1][0]).toBeInstanceOf(DeleteScheduleCommand);
});
it('gives concurrent deliveries independent watchdogs even at the same revision and time', async () => {
  const first = await launchWatchdog({ id: 'launch', revision: 1 }, 1000);
  const second = await launchWatchdog({ id: 'launch', revision: 1 }, 1000);
  expect(first).not.toBe(second);
  expect(send.mock.calls[0][0].input.Name).not.toBe(
    send.mock.calls[1][0].input.Name
  );
});
it('stops between future groups and after completion, but reconciles signed work beyond cutoffs and pause', () => {
  const launch = record();
  launch.data.events = [];
  for (const action of launch.data.actions) {
    action.due = 2000;
    action.deadline = 2100;
  }
  expect(launchNeedsContinuation(launch, 1000, true)).toBe(false);
  launch.data.actions[0].state = 'SIGNED';
  launch.state = 'PAUSED';
  expect(launchNeedsContinuation(launch, 3000, false)).toBe(true);
  launch.data.actions[0].state = 'CONFIRMED';
  launch.state = 'COMPLETED';
  expect(launchNeedsContinuation(launch, 3000, true)).toBe(false);
});
it('rejects malformed queue payloads rather than scanning unrelated jobs', () => {
  expect(() => parseForgeDelivery('{}')).toThrow('Invalid');
  expect(() => parseForgeDelivery('{"id":"x","revision":1,"step":-1}')).toThrow(
    'checkpoint'
  );
  expect(parseForgeDelivery('{"id":"x","revision":2}')).toEqual({
    id: 'x',
    revision: 2
  });
});

it('keeps checking finalized manual Research supply with automation paused and the wallet retry exhausted', async () => {
  const launch = record();
  const research = launch.data.actions.find(
    (action) => action.id === 'research-airdrop'
  )!;
  launch.state = 'PAUSED';
  for (const action of launch.data.actions) {
    if (action !== research) action.state = 'CONFIRMED';
  }
  research.window_reported = true;
  research.manual_hashes = ['manual'];
  launch.data.wallet_blocks = {
    'post-mint': { reason: 'ADMIN_REQUIRED', attempts: 2, retry_at: null }
  };
  launch.data.manual_transactions = [
    {
      hash: 'manual',
      state: 'CONFIRMED',
      action: 'RESEARCH_AIRDROP',
      block_number: 100
    }
  ];
  await continueLaunch(launch, research.deadline + 1, true, source);
  expect(SQSClient.prototype.send).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ DelaySeconds: 60 })
    })
  );
  expect(launchNeedsContinuation(launch, research.deadline + 1, false)).toBe(
    true
  );
  research.supply_evidence = {
    status: 'VERIFIED',
    block_number: 100,
    checked_at: 1
  };
  jest.mocked(SQSClient.prototype.send).mockClear();
  await continueLaunch(launch, research.deadline - 300, true, source);
  expect(SQSClient.prototype.send).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ DelaySeconds: 180 })
    })
  );
  launch.state = 'RUNNING';
  research.window_reported = false;
  delete launch.data.wallet_blocks;
  jest.mocked(SQSClient.prototype.send).mockClear();
  await continueLaunch(launch, research.deadline - 300, true, source);
  expect(SQSClient.prototype.send).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ DelaySeconds: 15 })
    })
  );
  for (const state of ['COMPLETED', 'CANCELLED'] as const) {
    launch.state = state;
    expect(launchNeedsContinuation(launch, research.deadline, false)).toBe(
      false
    );
  }
  launch.state = 'PAUSED';
  research.research_review_block = 100;
  expect(launchNeedsContinuation(launch, research.deadline + 1, false)).toBe(
    false
  );
});
