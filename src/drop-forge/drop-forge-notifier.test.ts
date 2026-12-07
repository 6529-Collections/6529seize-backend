import { reportLaunchEvents } from '@/drop-forge/drop-forge.notifier';
import {
  reportActionSkip,
  reportPhaseCompletion
} from '@/drop-forge/drop-forge.groups';
import {
  DropForgeRepository,
  addLaunchEvent
} from '@/drop-forge/drop-forge.repository';
import { createOrUpdateDrop } from '@/drops/create-or-update-drop.use-case';
import { sendIdentityPushNotifications } from '@/api/push-notifications/push-notifications.service';
import {
  testConfig,
  testLaunchData
} from '@/drop-forge/drop-forge.test-fixtures';
import { LaunchRecord } from '@/drop-forge/drop-forge.types';
import { DROP_FORGE_ALERT_MENTION } from '@/constants/mentions';
import { signForgeReport } from '@/drop-forge/drop-forge.report-signing';
jest.mock('@/drop-forge/drop-forge-report-links', () => ({
  claimReportLinks: jest.fn().mockResolvedValue('**Claim #1** · **Meme #1**'),
  reportRecipientEns: jest.fn().mockResolvedValue(null)
}));
jest.mock('@/drops/create-or-update-drop.use-case', () => ({
  createOrUpdateDrop: { execute: jest.fn() }
}));
jest.mock('@/drops/drops.db', () => ({
  dropsDb: { updateHideLinkPreview: jest.fn().mockResolvedValue(undefined) }
}));
jest.mock('@/drop-forge/drop-forge.report-signing', () => ({
  signForgeReport: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('@/drop-forge/drop-forge.reporting-access', () => ({
  validateForgeReporting: jest.fn().mockResolvedValue('bot')
}));
jest.mock('@/api/push-notifications/push-notifications.service', () => ({
  sendIdentityPushNotifications: jest.fn().mockResolvedValue(undefined)
}));
const repository = new DropForgeRepository();
let records: LaunchRecord[];
function record(id: string): LaunchRecord {
  const result: LaunchRecord = {
    id,
    revision: 1,
    state: 'RUNNING',
    error: null,
    data: testLaunchData(),
    updated_at: 0
  };
  addLaunchEvent(result, id + ' first');
  addLaunchEvent(result, id + ' second');
  return result;
}
beforeEach(() => {
  jest.clearAllMocks();
  records = [record('launch')];
  jest
    .spyOn(repository, 'find')
    .mockImplementation(
      async (id) => records.find((row) => row.id === id) ?? null
    );
  jest.spyOn(repository, 'reporting').mockImplementation(async () => records);
  jest.spyOn(repository, 'change').mockImplementation(async (id, work) => {
    const original = records.find((row) => row.id === id)!;
    const working = structuredClone(original);
    const result = await work(working, {});
    Object.assign(original, working);
    return result;
  });
});
afterEach(() => jest.restoreAllMocks());
it('posts a single named summary with actual cards after all Phase 0 work settles', async () => {
  const claim = records[0];
  claim.data.events = [];
  const [setup, subscription] = claim.data.actions;
  const artist = { ...subscription, id: 'artist', label: 'Airdrop - Artist' };
  const team = { ...subscription, id: 'team', label: 'Airdrop - Team' };
  claim.data.actions.splice(1, 0, artist, team);
  const hashes = ['1', '2', '3', '4'].map((digit) => '0x' + digit.repeat(64));
  const actions = [setup, artist, team, subscription];
  actions.forEach((action, index) => {
    action.state = 'CONFIRMED';
    action.observed = true;
    action.hash = hashes[index];
    action.credited_tokens = [0, 20, 59, 73][index];
    action.remaining_recipients = [];
    reportActionSkip(claim, action);
    reportPhaseCompletion(claim, action);
  });
  reportPhaseCompletion(claim, subscription);
  jest.mocked(createOrUpdateDrop.execute).mockResolvedValue({
    drop_id: 'summary',
    dm_unread_recipient_ids: [],
    pending_push_notification_ids: []
  });
  expect(await reportLaunchEvents(testConfig, repository, claim.id)).toBe(true);
  expect(await reportLaunchEvents(testConfig, repository, claim.id)).toBe(true);
  expect(createOrUpdateDrop.execute).toHaveBeenCalledTimes(1);
  const report = jest.mocked(createOrUpdateDrop.execute).mock.calls[0][0]
    .parts[0].content;
  expect(report).toContain('Phase 0 setup complete');
  expect(report).toContain(
    `[Artist airdrops](https://sepolia.etherscan.io/tx/${hashes[1]}) · 20 cards`
  );
  expect(report).toContain('59 cards');
  expect(report).toContain('73 cards');
  expect(report).not.toContain('Skipped');
});
it('links only verified transfers in an incomplete phase summary', () => {
  const claim = records[0];
  const [setup, airdrop] = claim.data.actions;
  setup.state = 'CONFIRMED';
  const failedHash = '0x' + '1'.repeat(64);
  const manualHash = '0x' + '2'.repeat(64);
  Object.assign(airdrop, {
    state: 'FAILED',
    hash: failedHash,
    manual_hashes: [manualHash],
    credited_tokens: 3
  });
  reportPhaseCompletion(claim, airdrop, true);
  reportPhaseCompletion(claim, airdrop);
  expect(
    claim.data.events.filter(
      (event) => event.phase_incomplete_summary === airdrop.phase
    )
  ).toHaveLength(1);
  const report = claim.data.events.find(
    (event) => event.phase_incomplete_summary === airdrop.phase
  )?.content;
  expect(report).toContain('verified work so far');
  expect(report).toContain(`https://sepolia.etherscan.io/tx/${manualHash}`);
  expect(report).toContain('3 cards');
  expect(report).not.toContain(failedHash);
});
it('posts new preview output only in the operations wave and tags only failures', async () => {
  const previous = process.env.DEPLOYER_ANNOUNCEMENTS_WAVE_IDS;
  process.env.DEPLOYER_ANNOUNCEMENTS_WAVE_IDS = 'unrelated-announcement-wave';
  records[0].data.events = [];
  addLaunchEvent(
    records[0],
    '🔔 **Public mint closed**\n\nResearch: 18 editions'
  );
  records[0].data.events[0].formatted = true;
  addLaunchEvent(records[0], 'Supply mismatch', true);
  jest.mocked(createOrUpdateDrop.execute).mockResolvedValue({
    drop_id: 'posted',
    dm_unread_recipient_ids: [],
    pending_push_notification_ids: []
  });
  try {
    await reportLaunchEvents(testConfig, repository, 'launch');
    const messages = jest
      .mocked(createOrUpdateDrop.execute)
      .mock.calls.map(([request]) => request);
    expect(messages.map((message) => message.wave_id)).toEqual([
      testConfig.waveId,
      testConfig.waveId
    ]);
    expect(messages[0].parts[0].content).toBe(
      '🔔 **Claim #1** · **Meme #1**\n\n**Public mint closed**\n\nResearch: 18 editions'
    );
    expect(messages[1].parts[0].content).toContain(DROP_FORGE_ALERT_MENTION);
    expect(signForgeReport).toHaveBeenCalledWith(
      'posted',
      testConfig.botId,
      expect.objectContaining({
        wave_id: testConfig.waveId,
        parts: [{ content: messages[1].parts[0].content, media: [] }],
        hide_link_preview: true
      }),
      expect.any(Object)
    );
  } finally {
    if (previous === undefined)
      delete process.env.DEPLOYER_ANNOUNCEMENTS_WAVE_IDS;
    else process.env.DEPLOYER_ANNOUNCEMENTS_WAVE_IDS = previous;
  }
});
it('leaves a report pending when signing fails and acknowledges its retry once', async () => {
  records[0].data.events = [];
  addLaunchEvent(records[0], 'Launch completed');
  jest.mocked(createOrUpdateDrop.execute).mockResolvedValue({
    drop_id: 'signed-report',
    dm_unread_recipient_ids: [],
    pending_push_notification_ids: [1]
  });
  jest
    .mocked(signForgeReport)
    .mockRejectedValueOnce(new Error('KMS unavailable'));

  expect(await reportLaunchEvents(testConfig, repository, 'launch')).toBe(
    false
  );
  expect(records[0].data.events[0].drop_id).toBeFalsy();
  expect(sendIdentityPushNotifications).not.toHaveBeenCalled();
  expect(await reportLaunchEvents(testConfig, repository, 'launch')).toBe(true);
  expect(records[0].data.events[0].drop_id).toBe('signed-report');
  expect(sendIdentityPushNotifications).toHaveBeenCalledTimes(1);
});
it('posts events in order and commits their acknowledgements before pushing notifications', async () => {
  type Report = Awaited<ReturnType<typeof createOrUpdateDrop.execute>>;
  let release!: (report: Report) => void;
  let entered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  jest
    .mocked(createOrUpdateDrop.execute)
    .mockImplementationOnce(() => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    })
    .mockResolvedValueOnce({
      drop_id: 'second',
      dm_unread_recipient_ids: [],
      pending_push_notification_ids: [2]
    });
  const reporting = reportLaunchEvents(testConfig, repository, 'launch');
  await firstEntered;
  expect(createOrUpdateDrop.execute).toHaveBeenCalledTimes(1);
  expect(sendIdentityPushNotifications).not.toHaveBeenCalled();
  release({
    drop_id: 'first',
    dm_unread_recipient_ids: [],
    pending_push_notification_ids: [1]
  });
  expect(await reporting).toBe(true);
  expect(records[0].data.events.map((event) => event.drop_id)).toEqual([
    'first',
    'second'
  ]);
  expect(sendIdentityPushNotifications).toHaveBeenCalledWith([1, 2]);
});
it('leaves a failed batch unacknowledged and still processes later launches', async () => {
  records.push(record('other'));
  jest
    .mocked(createOrUpdateDrop.execute)
    .mockResolvedValueOnce({
      drop_id: 'rolled-back',
      dm_unread_recipient_ids: [],
      pending_push_notification_ids: []
    })
    .mockRejectedValueOnce(new Error('wave unavailable'))
    .mockResolvedValue({
      drop_id: 'durable',
      dm_unread_recipient_ids: [],
      pending_push_notification_ids: []
    });
  expect(await reportLaunchEvents(testConfig, repository)).toBe(false);
  expect(records[0].data.events.every((event) => !event.drop_id)).toBe(true);
  expect(
    records[1].data.events.every((event) => event.drop_id === 'durable')
  ).toBe(true);
  expect(createOrUpdateDrop.execute).toHaveBeenCalledTimes(4);
  expect(sendIdentityPushNotifications).toHaveBeenCalledTimes(1);
});
