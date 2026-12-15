import {
  latestWalletRetry,
  recordWalletBlock
} from '@/drop-forge/drop-forge.wallet-retry';
import {
  testConfig,
  testLaunchData
} from '@/drop-forge/drop-forge.test-fixtures';
import { LaunchRecord } from '@/drop-forge/drop-forge.types';

function launch(): LaunchRecord {
  return {
    id: 'launch',
    revision: 1,
    state: 'RUNNING',
    error: null,
    updated_at: 0,
    data: testLaunchData()
  };
}

it('schedules Phase 0 wallet retries forty minutes before mint', () => {
  const record = launch();
  const [action] = record.data.actions;
  expect(
    recordWalletBlock(record, action, testConfig, 'ADMIN_REQUIRED', 1000)
  ).toMatchObject({ retryAt: record.data.phases[0].start - 2400 });
});

it('uses the earlier deadline when the remaining batches need more time', () => {
  const record = launch();
  const [action, airdrop] = record.data.actions;
  record.data.actions.push(
    ...Array.from({ length: 28 }, (_, index) => ({
      ...airdrop,
      id: `additional-${index}`
    }))
  );
  const latest = latestWalletRetry(record, action, testConfig);
  expect(latest).toBeLessThan(record.data.phases[0].start - 2400);
  expect(
    recordWalletBlock(record, action, testConfig, 'ADMIN_REQUIRED', 1000)
  ).toMatchObject({ retryAt: latest });
});

it('offers a retry a minute after a late failure when there is time', () => {
  const record = launch();
  const [action] = record.data.actions;
  expect(
    recordWalletBlock(record, action, testConfig, 'ADMIN_REQUIRED', 1700)
  ).toMatchObject({ retryAt: 1760 });
});

it('keeps the calculated retry deadline for later phases', () => {
  const record = launch();
  const action = record.data.actions.find((item) => item.phase === 1)!;
  const latest = latestWalletRetry(record, action, testConfig);
  expect(
    recordWalletBlock(record, action, testConfig, 'ADMIN_REQUIRED', 1000)
  ).toMatchObject({ retryAt: latest });
});
