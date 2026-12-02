import { Transaction } from '@/entities/ITransaction';
import { Logger } from '@/logging';
import { publishPriorityAlert } from '@/priority-alerts.context';
import { transactionsDb } from './transactions.discovery.db';
import { reportUnverifiedMintPricing } from './unverified-mint-pricing-alerts';

jest.mock('@/priority-alerts.context', () => ({
  publishPriorityAlert: jest.fn()
}));

const CONTRACT = '0x' + '1'.repeat(40);
const A = '0x' + 'a'.repeat(64);
const B = '0x' + 'b'.repeat(64);
const C = '0x' + 'c'.repeat(64);

function row(transaction: string): Transaction {
  return { transaction, block: 26542872 } as Transaction;
}

function prepareAlerts() {
  const reported = new Set<string>();
  const posted: { title: string; content: string }[] = [];
  let failNextPost = false;
  const claim = jest.spyOn(transactionsDb, 'claimUnverifiedMintPricingAlerts');
  const log = jest
    .spyOn(Logger.prototype, 'errorWithDiagnostic')
    .mockImplementation(() => undefined);

  jest
    .mocked(publishPriorityAlert)
    .mockImplementation(async (title, prepare) => {
      const claimedInTransaction = new Set<string>();
      const ctx = { connection: { connection: {} } };
      claim.mockImplementationOnce(
        async (_chainId, _contract, hashes, _dropId, claimCtx) => {
          expect(claimCtx.connection).toBe(ctx.connection);
          hashes
            .filter((hash) => !reported.has(hash))
            .forEach((hash) => claimedInTransaction.add(hash));
          return claimedInTransaction;
        }
      );
      const alert = await prepare('new-drop-id', ctx);
      if (!alert) return undefined;
      if (failNextPost) {
        failNextPost = false;
        throw new Error('wave post failed');
      }
      posted.push({ title, content: alert.content });
      claimedInTransaction.forEach((hash) => reported.add(hash));
      return alert.result;
    });

  return {
    posted,
    log,
    failOnce: () => {
      failNextPost = true;
    }
  };
}

describe('unverified mint pricing alerts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('reports only new unresolved hashes across live and finalized passes', async () => {
    const { posted, log } = prepareAlerts();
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

    await reportUnverifiedMintPricing(1, CONTRACT, rows, unverified);
    await reportUnverifiedMintPricing(1, CONTRACT, rows, unverified);
    expect(posted).toHaveLength(1);
    expect(posted[0].title).toBe('Mint pricing unverified after trace failure');
    expect(posted[0].content).toContain(B);
    expect(posted[0].content).toContain('Saved 2 affected mint rows');
    expect(posted[0].content).not.toContain(A);

    unverified.set(mintC, ['TIMEOUT']);
    unverified.set(anotherRowOfC, ['TIMEOUT']);
    await reportUnverifiedMintPricing(
      1,
      CONTRACT,
      [...rows, mintC, anotherRowOfC],
      unverified
    );
    expect(posted).toHaveLength(2);
    expect(posted[1].content).toContain(C);
    expect(posted[1].content).not.toContain(B);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0].resource).toBe(
      `block:26542872:1-transactions:2-rows:${B}`
    );
    expect(log.mock.calls[1][0].resource).toBe(
      `block:26542872:1-transactions:2-rows:${C}`
    );
  });

  it('can report the same hash on a later pass if posting fails', async () => {
    const { posted, log, failOnce } = prepareAlerts();
    const mint = row(B);
    const unverified = new Map([[mint, ['TIMEOUT']]]);
    failOnce();

    await reportUnverifiedMintPricing(1, CONTRACT, [mint], unverified);
    expect(posted).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'PUBLISH_MINT_PRICING_ALERT' }),
      expect.any(String),
      expect.any(Error)
    );

    await reportUnverifiedMintPricing(1, CONTRACT, [mint], unverified);
    expect(posted).toHaveLength(1);
    expect(posted[0].content).toContain(B);
  });
});
