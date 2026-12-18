import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { sqlExecutor } from '@/sql-executor';
import {
  artistPaymentQuote,
  assertPaymentQuote,
  verifyPaymentTiming
} from '@/drop-forge/drop-forge.payment';
import { testLaunchData } from '@/drop-forge/drop-forge.test-fixtures';
import { RESEARCH_DELAY_SECONDS } from '@/drop-forge/drop-forge.research';
import {
  IDENTITY_SUBSCRIPTION_TABLES,
  LEGACY_SUBSCRIPTION_TABLES,
  subscriptionTables
} from '@/subscriptions-identity/identity/subscription-tables';

jest.mock('@/sql-executor', () => ({
  ...jest.requireActual<typeof import('@/sql-executor')>('@/sql-executor'),
  sqlExecutor: { oneOrNull: jest.fn() }
}));
jest.mock('@/subscriptions-identity/identity/subscription-tables', () => ({
  ...jest.requireActual<
    typeof import('@/subscriptions-identity/identity/subscription-tables')
  >('@/subscriptions-identity/identity/subscription-tables'),
  subscriptionTables: jest.fn()
}));
beforeEach(() => {
  jest.mocked(sqlExecutor.oneOrNull).mockReset();
  jest
    .mocked(subscriptionTables)
    .mockReset()
    .mockResolvedValue(LEGACY_SUBSCRIPTION_TABLES);
});

const recipient = '0x' + '66'.repeat(20);
function fixture() {
  const data = testLaunchData();
  for (const action of data.actions)
    if (action.kind === 'AIRDROP') action.state = 'CONFIRMED';
  const action = data.actions.find((it) => it.kind === 'PAY_ARTIST')!;
  const read = jest
    .spyOn(sqlExecutor, 'oneOrNull')
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ total: '10', paid: '3' })
    .mockResolvedValueOnce({ count: '1' })
    .mockResolvedValueOnce({
      payment_details: JSON.stringify({
        payment_address: recipient,
        has_designated_payee: true
      })
    });
  return { data, action, read };
}
it('uses exact wei and the existing 50% split across paid mints and subscriptions', async () => {
  const { data } = fixture();
  expect(await artistPaymentQuote(data, 10, 100)).toEqual({
    recipient,
    amount_wei: '200',
    paid_count: 3,
    subscriptions_count: 1
  });
});
it('counts the redemptions in the table the subscriptions switch names', async () => {
  const before = fixture();
  await artistPaymentQuote(before.data, 10, 100);
  expect(before.read.mock.calls[2][0]).toContain(
    `FROM ${LEGACY_SUBSCRIPTION_TABLES.redeemed} sr `
  );

  before.read.mockReset();
  jest
    .mocked(subscriptionTables)
    .mockResolvedValue(IDENTITY_SUBSCRIPTION_TABLES);
  const after = fixture();
  expect(await artistPaymentQuote(after.data, 10, 100)).toEqual({
    recipient,
    amount_wei: '200',
    paid_count: 3,
    subscriptions_count: 1
  });
  expect(after.read.mock.calls[2][0]).toContain(
    `FROM ${IDENTITY_SUBSCRIPTION_TABLES.redeemed} sr `
  );
});
it('pays nothing when the subscriptions switch cannot be read', async () => {
  const { data, read } = fixture();
  jest
    .mocked(subscriptionTables)
    .mockRejectedValue(new Error('state unreadable'));
  await expect(artistPaymentQuote(data, 10, 100)).rejects.toThrow(
    'state unreadable'
  );
  expect(read).toHaveBeenCalledTimes(2);
});
it('waits for confirmed mint indexing rather than paying an incomplete total', async () => {
  const { data } = fixture();
  await expect(artistPaymentQuote(data, 11, 100)).rejects.toThrow('indexing');
});
it('does not trust a manually completed checkbox without transaction evidence', async () => {
  const { data, read } = fixture();
  read.mockReset().mockResolvedValueOnce({ completed: true });
  await expect(artistPaymentQuote(data, 10, 100)).rejects.toThrow(
    'transaction evidence'
  );
});
it('rejects payment-source changes after the amount and recipient are frozen', () => {
  const { action } = fixture();
  const quote = {
    recipient,
    amount_wei: '200',
    paid_count: 3,
    subscriptions_count: 1
  };
  assertPaymentQuote(action, quote, true);
  expect(() =>
    assertPaymentQuote(action, { ...quote, amount_wei: '201' }, false)
  ).toThrow('changed');
  expect(() =>
    assertPaymentQuote(
      action,
      { ...quote, recipient: '0x' + '77'.repeat(20) },
      false
    )
  ).toThrow('changed');
});
it('groups payment with Research one hour after mint close and refuses earlier execution', () => {
  const { data, action } = fixture();
  expect(action.due).toBe(data.phases.at(-1)!.end + RESEARCH_DELAY_SECONDS);
  expect(RESEARCH_DELAY_SECONDS).toBe(3600);
  expect(() => verifyPaymentTiming(data, action, action.due - 1)).toThrow(
    'one hour'
  );
  expect(() => verifyPaymentTiming(data, action, action.due)).not.toThrow();
});

afterEach(() => jest.restoreAllMocks());

it('reconciles the Museum edition in total supply without adding artist proceeds', async () => {
  const { data, read } = fixture();
  data.actions.push({
    id: 'museum',
    kind: 'AIRDROP',
    label: DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
    phase: 0,
    due: 0,
    deadline: 100,
    state: 'CONFIRMED',
    recipients: [{ address: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 }]
  });
  read
    .mockReset()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ total: '11', paid: '3' })
    .mockResolvedValueOnce({ count: '1' })
    .mockResolvedValueOnce({
      payment_details: JSON.stringify({
        payment_address: recipient,
        has_designated_payee: true
      })
    });

  await expect(artistPaymentQuote(data, 11, 100)).resolves.toMatchObject({
    amount_wei: '200',
    paid_count: 3,
    subscriptions_count: 1
  });
});
