import { Transaction } from '@/entities/ITransaction';
import { Logger } from '@/logging';
import { isConfigured, publishPriorityAlert } from '@/priority-alerts.context';
import { Time } from '@/time';
import {
  transactionsDb,
  UnverifiedMintPricing
} from './transactions.discovery.db';
import {
  collectUnverifiedMintPricing,
  publishPendingMintPricingAlerts,
  reportUnconfiguredMintPricing
} from './unverified-mint-pricing-alerts';

jest.mock('@/priority-alerts.context', () => ({
  isConfigured: jest.fn(),
  publishPriorityAlert: jest.fn()
}));

const scope = { chainId: 1, contract: '0x' + '1'.repeat(40) };
const BLOCK = 26542872;
const A = '0x' + 'a'.repeat(64);
const B = '0x' + 'b'.repeat(64);
const C = '0x' + 'c'.repeat(64);

function row(transaction: string, block = BLOCK): Transaction {
  return { transaction, block } as Transaction;
}

function prepareAlerts() {
  const queue = new Map<
    string,
    { mint: UnverifiedMintPricing; delivered: boolean; due: number }
  >();
  const posted: { title: string; content: string }[] = [];
  let failNextPost = false;
  const claim = jest.spyOn(transactionsDb, 'claimUnverifiedMintPricingAlerts');
  const log = jest
    .spyOn(Logger.prototype, 'errorWithDiagnostic')
    .mockImplementation(() => undefined);

  const dueEntries = (now: number) =>
    Array.from(queue.values()).filter(
      (item) => !item.delivered && item.due <= now
    );
  jest
    .spyOn(transactionsDb, 'pendingMintPricingAlertBlocks')
    .mockImplementation(async (_scope, now) =>
      Array.from(new Set(dueEntries(now).map(({ mint }) => mint.block)))
    );
  const defer = jest
    .spyOn(transactionsDb, 'deferMintPricingAlertBlock')
    .mockImplementation(async (_scope, block, now, retryAt) => {
      dueEntries(now)
        .filter(({ mint }) => mint.block === block)
        .forEach((item) => {
          item.due = retryAt;
        });
    });

  jest
    .mocked(publishPriorityAlert)
    .mockImplementation(async (title, prepare) => {
      const ctx = { connection: { connection: {} } };
      let claimed: ReturnType<typeof dueEntries> = [];
      claim.mockImplementationOnce(
        async (_scope, block, now, _dropId, claimCtx) => {
          expect(claimCtx.connection).toBe(ctx.connection);
          claimed = dueEntries(now).filter(({ mint }) => mint.block === block);
          return claimed.map(({ mint }) => mint);
        }
      );
      const alert = await prepare('new-drop-id', ctx);
      if (!alert) return undefined;
      if (failNextPost) {
        failNextPost = false;
        throw new Error('wave post failed');
      }
      posted.push({ title, content: alert.content });
      claimed.forEach((item) => {
        item.delivered = true;
      });
      return alert.result;
    });

  return {
    posted,
    log,
    defer,
    enqueue: (mints: UnverifiedMintPricing[]) =>
      mints.forEach((mint) => {
        if (!queue.has(mint.tx_hash))
          queue.set(mint.tx_hash, { mint, delivered: false, due: 0 });
      }),
    failOnce: () => {
      failNextPost = true;
    }
  };
}

describe('unverified mint pricing alerts', () => {
  beforeEach(() => {
    jest.mocked(isConfigured).mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('reports only new unresolved hashes across live and finalized passes', async () => {
    const { posted, log, enqueue } = prepareAlerts();
    const [free, mintB, anotherRowOfB, mintC, anotherRowOfC] = [
      row(A),
      row(B),
      row(B),
      row(C),
      row(C)
    ];
    const rows = [free, mintB, anotherRowOfB];
    const unverified = new Map([
      [mintB, ['TIMEOUT']],
      [anotherRowOfB, ['TIMEOUT']]
    ]);
    const liveMints = collectUnverifiedMintPricing(rows, unverified);
    enqueue(liveMints);
    await publishPendingMintPricingAlerts(scope);
    enqueue(liveMints);
    await publishPendingMintPricingAlerts(scope);
    expect(posted).toHaveLength(1);
    expect(posted[0].title).toBe('Mint pricing unverified after trace failure');
    expect(posted[0].content).toContain(B);
    expect(posted[0].content).toContain('Saved 2 affected mint rows');
    expect(posted[0].content).not.toContain(A);

    unverified.set(mintC, ['TIMEOUT']);
    unverified.set(anotherRowOfC, ['TIMEOUT']);
    enqueue(
      collectUnverifiedMintPricing([...rows, mintC, anotherRowOfC], unverified)
    );
    await publishPendingMintPricingAlerts(scope);
    expect(posted).toHaveLength(2);
    expect(posted[1].content).toContain(C);
    expect(posted[1].content).not.toContain(B);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0].resource).toBe(
      `block:${BLOCK}:1-transactions:2-rows:${B}`
    );
    expect(log.mock.calls[1][0].resource).toBe(
      `block:${BLOCK}:1-transactions:2-rows:${C}`
    );
  });

  it('emits one grouped diagnostic per affected block without a configured wave', async () => {
    const { log } = prepareAlerts();
    jest.mocked(isConfigured).mockReturnValue(false);
    const rows = [row(B), row(B), row(C, BLOCK + 1)];
    const unverified = new Map(rows.map((mint) => [mint, ['TIMEOUT']]));

    reportUnconfiguredMintPricing(
      scope.contract,
      collectUnverifiedMintPricing(rows, unverified)
    );
    await publishPendingMintPricingAlerts(scope);

    expect(publishPriorityAlert).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operation: 'MINT_PRICING_UNVERIFIED',
        resource: `block:${BLOCK}:priority-wave-disabled:2-rows`
      }),
      expect.stringContaining(B)
    );
    expect(log.mock.calls[0][1]).toContain('Saved 2 affected mint rows');
    expect(log).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        resource: `block:${BLOCK + 1}:priority-wave-disabled:1-rows`
      }),
      expect.stringContaining(C)
    );
  });

  it('retries a failed wave post on a later invocation without rescanning the block', async () => {
    const { posted, log, enqueue, defer, failOnce } = prepareAlerts();
    const clock = jest
      .spyOn(Time, 'currentMillis')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(61000);
    const mint = row(B);
    enqueue(
      collectUnverifiedMintPricing([mint], new Map([[mint, ['TIMEOUT']]]))
    );
    failOnce();

    await publishPendingMintPricingAlerts(scope);
    expect(posted).toHaveLength(0);
    expect(defer).toHaveBeenCalledWith(scope, BLOCK, 1000, 361000);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'PUBLISH_MINT_PRICING_ALERT' }),
      expect.any(String),
      expect.any(Error)
    );
    clock.mockReturnValue(360999);
    await publishPendingMintPricingAlerts(scope);
    expect(publishPriorityAlert).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(361000);
    await publishPendingMintPricingAlerts(scope);
    await publishPendingMintPricingAlerts(scope);
    expect(posted).toHaveLength(1);
    expect(posted[0].content).toContain(B);
  });
});
