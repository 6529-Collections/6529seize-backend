import {
  journalBefore,
  journal
} from '@/subscriptions-identity/timeline/journal';
import { id, isHexString } from 'ethers';
import {
  DROP_FORGE_LAUNCHES_TABLE,
  MEMES_CONTRACT,
  MEMES_HOLDS,
  MEMES_OPERATIONS,
  SUBSCRIPTIONS_ID_CURSORS_TABLE,
  SUBSCRIPTIONS_ID_STATE_TABLE,
  MEMES_RUNS
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import {
  exactEthToWei,
  weiToExactEth
} from '@/subscription-coverage/subscription-coverage-money';
import {
  subscriptionTables,
  SubscriptionTables
} from '@/subscriptions-identity/identity/subscription-tables';
import { subscriptionCoverageRepository } from '@/subscription-coverage/subscription-coverage.repository';
import {
  WRITES_CLOSED_ID,
  SWITCH_CUT_WINDOW_MS,
  OPENING_STATE_ID,
  OpeningState,
  switchReason,
  subscriptionsIdentitySwitch
} from '@/subscriptions-identity/identity/identity-switch';
import type { MemesOperationEntity } from '@/entities/IDropForgeMemes';
import { readExtensionSnapshot } from './memes-extension-preview';
import {
  Deployment,
  prepareRelease,
  ReleaseConfig,
  ReleasePlan
} from './memes-extension-plan';
import {
  address,
  check,
  Debit,
  FinalAllocation
} from './memes-extension-subscriptions';
import { dropForgePreparationRepository } from './drop-forge.preparation.repository';
import { launchId } from './drop-forge.repository';
import type { LaunchPlanInput } from './drop-forge.plan';

type Snapshot = Omit<
  Awaited<ReturnType<typeof readExtensionSnapshot>>['snapshot'],
  'final'
> & {
  final: FinalAllocation[];
  identity: boolean;
  payer: string;
  factory: string;
};
type Row = {
  token: number;
  review_id: string;
  snapshot: string | Snapshot;
  revision: number;
  completed: number;
};
type Operation = Pick<
  MemesOperationEntity,
  'step' | 'digest' | 'tx_hash' | 'block_number' | 'block_hash'
>;
const contract = MEMES_CONTRACT.toLowerCase();
const account = (identity: boolean, key: string) =>
  id(JSON.stringify([identity, key.toLowerCase()]));
const debits = (plan: ReleasePlan) =>
  plan.deliveries.flatMap((d) => d.batches.flatMap((b) => b.debits));

async function tables() {
  const mode = await subscriptionsIdentitySwitch.writeModeOrFail();
  check(mode !== 'SHADOW', 'Reconcile the identity migration before release');
  return subscriptionTables();
}

// Recheck the migration switch on the writer, under the same transaction as the money.
async function lockAuthority(t: SubscriptionTables, options: DbQueryOptions) {
  const pause = await sqlExecutor.oneOrNull<{ block: string | number }>(
    'SELECT block FROM ' +
      SUBSCRIPTIONS_ID_CURSORS_TABLE +
      ' WHERE id=:id FOR UPDATE',
    { id: WRITES_CLOSED_ID },
    options
  );
  check(
    !pause || Date.now() - Number(pause.block) >= SWITCH_CUT_WINDOW_MS,
    'Subscription writes paused'
  );
  const state = await sqlExecutor.oneOrNull<OpeningState>(
    'SELECT * FROM ' +
      SUBSCRIPTIONS_ID_STATE_TABLE +
      ' WHERE id=:id FOR UPDATE',
    { id: OPENING_STATE_ID },
    options
  );
  check(
    (switchReason(state, Date.now()) === 'IDENTITY_TABLES') === t.identity,
    'Subscription authority changed'
  );
}

async function lockedFunds(
  t: SubscriptionTables,
  items: Debit[],
  options: DbQueryOptions,
  stage: 'reserve' | 'claim' | 'confirm'
) {
  const keys = Array.from(new Set(items.map((d) => d.key))).sort((a, b) =>
    a.localeCompare(b)
  );
  const balances = new Map<string, bigint>();
  if (!keys.length) return balances;
  const rows = await sqlExecutor.execute<{ owner: string; balance: number }>(
    'SELECT ' +
      t.key +
      ' AS owner,balance FROM ' +
      t.balances +
      ' WHERE ' +
      t.key +
      ' IN (:keys) ORDER BY ' +
      t.key +
      ' FOR UPDATE',
    { keys },
    options
  );
  for (const row of rows)
    balances.set(row.owner, exactEthToWei(String(row.balance)));
  // A finalized delivery takes precedence over unsent holds. confirmStep
  // checks every debit against this locked balance without allowing overdrafts.
  if (stage === 'confirm') {
    check(
      keys.every((key) => balances.has(key)),
      'Missing subscription balance'
    );
    return balances;
  }
  const holds = await sqlExecutor.execute<{ account: string; wei: string }>(
    'SELECT account,wei FROM ' +
      MEMES_HOLDS +
      ' WHERE account IN (:accounts) FOR UPDATE',
    { accounts: keys.map((k) => account(t.identity, k)) },
    options
  );
  const required = new Map<string, bigint>();
  for (const h of holds)
    required.set(
      h.account,
      (required.get(h.account) ?? BigInt(0)) + BigInt(h.wei)
    );
  for (const key of keys) {
    const balance = balances.get(key);
    check(
      balance !== undefined &&
        balance >= (required.get(account(t.identity, key)) ?? BigInt(0)),
      'Insufficient unreserved balance'
    );
  }
  return balances;
}

function lockedRun(token: number, options: DbQueryOptions) {
  return sqlExecutor.oneOrNull<Row>(
    'SELECT * FROM ' + MEMES_RUNS + ' WHERE token=:token FOR UPDATE',
    { token },
    options
  );
}

export async function armExtension(
  config: ReleaseConfig,
  deployment: Deployment & { factory: string },
  payer: string,
  reviewId: string,
  now: number,
  initializeAt: number,
  schedule?: LaunchPlanInput
) {
  const t = await tables();
  const token = config.token;
  return sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
    const options = { wrappedConnection: connection };
    // Use the same preparation lock and pending-job checks as Process, Reset and Finalize.
    await dropForgePreparationRepository.run(
      contract,
      token,
      async () => {},
      { connection },
      false,
      true
    );
    await lockAuthority(t, options);
    const legacy = await sqlExecutor.oneOrNull(
      'SELECT id FROM ' +
        DROP_FORGE_LAUNCHES_TABLE +
        ' WHERE id=:id FOR UPDATE',
      { id: launchId(1, contract, token) },
      options
    );
    check(!legacy, 'Manifold launch exists');
    check(!(await lockedRun(token, options)), 'Release already armed');
    await sqlExecutor.execute(
      'SELECT id FROM ' +
        t.final +
        ' WHERE contract=:contract AND token_id=:token FOR UPDATE',
      { contract, token },
      options
    );
    const { plan, snapshot } = await readExtensionSnapshot(
      config,
      deployment,
      now,
      initializeAt,
      { connection },
      schedule
    );
    check(plan.reviewId === reviewId, 'Review changed before arming');
    const frozen: Snapshot = {
      ...snapshot,
      payer: address(payer),
      factory: address(deployment.factory),
      identity: t.identity
    };
    check(
      frozen.final.every((r) => !!r.identity_key === t.identity),
      'Subscription table changed'
    );
    const items = debits(plan);
    // Serialize reservations by payer, including across different releases.
    await lockedFunds(t, items, options, 'reserve');
    await sqlExecutor.bulkInsert(
      MEMES_HOLDS,
      items.map((d) => ({
        token,
        allocation: d.allocation,
        account: account(t.identity, d.key),
        wei: d.wei.toString()
      })),
      ['token', 'allocation', 'account', 'wei'],
      { connection }
    );
    await lockedFunds(t, items, options, 'reserve');
    await sqlExecutor.execute(
      'INSERT INTO ' +
        MEMES_RUNS +
        ' (token,review_id,snapshot) VALUES (:token,:reviewId,:snapshot)',
      { token, reviewId, snapshot: JSON.stringify(frozen) },
      options
    );
  });
}

export async function readRun(token: number) {
  const primary = { forcePool: DbPoolName.WRITE };
  return sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
    const options = { ...primary, wrappedConnection: connection };
    const row = await lockedRun(token, options);
    check(row, 'Unknown release');
    const snapshot: Snapshot =
      typeof row.snapshot === 'string'
        ? JSON.parse(row.snapshot)
        : row.snapshot;
    const { config, input, source, final } = snapshot;
    const plan = prepareRelease(
      config,
      input,
      source,
      final,
      input.initialize_at
    );
    check(
      plan.reviewId === row.review_id && plan.release.tokenId === token,
      'Stored release differs from review'
    );
    const operations = await sqlExecutor.execute<Operation>(
      'SELECT * FROM ' + MEMES_OPERATIONS + ' WHERE token=:token',
      { token },
      options
    );
    return {
      token,
      plan,
      snapshot,
      revision: row.revision,
      completed: !!row.completed,
      operations
    };
  });
}
export type Run = Awaited<ReturnType<typeof readRun>>;

async function advance(
  run: Run,
  fn: (options: DbQueryOptions) => Promise<void>,
  complete = false
) {
  return sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
    const options = { wrappedConnection: connection };
    const row = await lockedRun(run.token, options);
    check(
      row?.revision === run.revision &&
        !row.completed &&
        row.review_id === run.plan.reviewId,
      'Run changed; reload'
    );
    await fn(options);
    await sqlExecutor.execute(
      'UPDATE ' +
        MEMES_RUNS +
        ' SET revision=revision+1,completed=:complete WHERE token=:token',
      { token: run.token, complete },
      options
    );
  });
}

export type Batch = ReleasePlan['deliveries'][number]['batches'][number];

async function lockBatch(
  run: Run,
  batch: Batch,
  t: SubscriptionTables,
  options: DbQueryOptions,
  stage: 'claim' | 'confirm'
) {
  const token = run.token;
  check(t.identity === run.snapshot.identity, 'Subscription authority changed');
  await lockAuthority(t, options);
  const ids = batch.debits.map((d) => d.allocation);
  const rows = await sqlExecutor.execute<FinalAllocation>(
    'SELECT * FROM ' +
      t.final +
      ' WHERE contract=:contract AND token_id=:token AND id IN (:ids) FOR UPDATE',
    { contract, token, ids },
    options
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const frozen = new Map(run.snapshot.final.map((r) => [r.id, r]));
  const balances = await lockedFunds(t, batch.debits, options, stage);
  const holds = await sqlExecutor.execute<{
    allocation: number;
    account: string;
    wei: string;
  }>(
    'SELECT * FROM ' +
      MEMES_HOLDS +
      ' WHERE token=:token AND allocation IN (:ids) FOR UPDATE',
    { token, ids },
    options
  );
  const held = new Map(holds.map((h) => [h.allocation, h]));
  for (const d of batch.debits) {
    const current = byId.get(d.allocation);
    const expected = frozen.get(d.allocation);
    const h = held.get(d.allocation);
    check(
      current &&
        expected &&
        current.redeemed_count === 0 &&
        current.subscribed_count === d.copies &&
        current.phase === expected.phase &&
        current.phase_position === expected.phase_position &&
        address(current.airdrop_address) ===
          address(expected.airdrop_address) &&
        current.consolidation_key === expected.consolidation_key &&
        current[t.key] === d.key,
      'Final allocation changed'
    );
    check(
      h && h.account === account(t.identity, d.key) && BigInt(h.wei) === d.wei,
      'Reservation changed'
    );
  }
  return { balances, byId };
}

export async function claimStep(
  run: Run,
  step: string,
  digest: string,
  batch?: Batch
) {
  const t = await tables();
  return advance(run, async (options) => {
    check(!run.operations.some((op) => !op.block_hash), 'Unconfirmed action');
    if (batch) await lockBatch(run, batch, t, options, 'claim');
    await sqlExecutor.execute(
      'INSERT INTO ' +
        MEMES_OPERATIONS +
        ' (token,step,digest) VALUES (:token,:step,:digest)',
      { token: run.token, step, digest },
      options
    );
  });
}

// A crash after claim is ambiguous. Attach the actual transaction instead of sending again.
export async function recordHash(
  run: Run,
  step: string,
  digest: string,
  hash: string
) {
  check(isHexString(hash, 32), 'Invalid transaction hash');
  return advance(run, async (options) => {
    const op = await sqlExecutor.oneOrNull<Operation>(
      'SELECT * FROM ' +
        MEMES_OPERATIONS +
        ' WHERE token=:token AND step=:step FOR UPDATE',
      { token: run.token, step },
      options
    );
    check(
      op && !op.tx_hash && op.digest === digest,
      'Transaction already attached or call changed'
    );
    await sqlExecutor.execute(
      'UPDATE ' +
        MEMES_OPERATIONS +
        ' SET tx_hash=:hash WHERE token=:token AND step=:step',
      { hash, token: run.token, step },
      options
    );
  });
}

function storedEth(wei: bigint) {
  const value = Number(weiToExactEth(wei));
  check(exactEthToWei(String(value)) === wei, 'Inexact database amount');
  return value;
}

export async function confirmStep(
  run: Run,
  operation: Operation,
  block: { number: number; hash: string; time: number },
  batch?: Batch
) {
  const t = await tables();
  const token = run.token;
  await advance(run, async (options) => {
    check(
      operation.tx_hash &&
        !operation.block_hash &&
        run.operations.some(
          (o) =>
            o.step === operation.step &&
            o.digest === operation.digest &&
            o.tx_hash === operation.tx_hash &&
            !o.block_hash
        ),
      'Unconfirmed transaction required'
    );
    if (batch) {
      const { balances, byId } = await lockBatch(
        run,
        batch,
        t,
        options,
        'confirm'
      );
      const ids = batch.debits.map((d) => d.allocation);
      const before = t.identity
        ? await journalBefore(
            {
              rows: [
                {
                  table: 'balances',
                  keys: Array.from(balances.keys(), (identity_key) => ({
                    identity_key
                  }))
                },
                { table: 'final', keys: ids.map((id) => ({ id })) }
              ]
            },
            options
          )
        : undefined;
      const redemptions = batch.debits.map((d) => {
        const row = byId.get(d.allocation)!;
        const after = balances.get(d.key)! - d.wei;
        check(after >= BigInt(0), 'Negative subscription balance');
        balances.set(d.key, after);
        return {
          contract,
          token_id: token,
          address: row.airdrop_address.toLowerCase(),
          transaction: operation.tx_hash,
          transaction_date: new Date(block.time * 1000),
          consolidation_key: row.consolidation_key,
          ...(t.identity ? { identity_key: d.key } : {}),
          value: storedEth(d.wei),
          balance_after: storedEth(after),
          count: d.copies
        };
      });
      for (const [key, wei] of Array.from(balances)) {
        await sqlExecutor.execute(
          'UPDATE ' +
            t.balances +
            ' SET balance=:balance WHERE ' +
            t.key +
            '=:key',
          { key, balance: storedEth(wei) },
          options
        );
      }
      await sqlExecutor.bulkInsert(
        t.redeemed,
        redemptions,
        Object.keys(redemptions[0]),
        undefined,
        { connection: options.wrappedConnection }
      );
      await sqlExecutor.execute(
        'UPDATE ' +
          t.final +
          ' SET redeemed_count=subscribed_count WHERE id IN (:ids)',
        { ids },
        options
      );
      await sqlExecutor.execute(
        'DELETE FROM ' +
          MEMES_HOLDS +
          ' WHERE token=:token AND allocation IN (:ids)',
        { token, ids },
        options
      );
      if (!t.identity) {
        await subscriptionCoverageRepository.markDirty(
          batch.debits.map((d) => d.key),
          'MEMES_DELIVERY',
          { connection: options.wrappedConnection }
        );
      }
      if (before) {
        const inserted = await sqlExecutor.execute<{ id: number }>(
          'SELECT id FROM ' +
            t.redeemed +
            ' WHERE contract=:contract AND token_id=:token AND transaction=:tx',
          { contract, token, tx: operation.tx_hash },
          options
        );
        check(
          inserted.length === redemptions.length,
          'Unexpected identity redemptions'
        );
        // The journal charges each copy separately. Its Ethereum verifier compares
        // token_count to all copies minted to this address in this transaction.
        const minted = new Map(
          batch.rows.map((r) => [r.recipient.toLowerCase(), r.quantity])
        );
        const charges = redemptions.flatMap((r) =>
          Array.from({ length: r.count }, () => ({
            transaction: r.transaction,
            contract,
            token_id: token,
            to_address: r.address,
            token_count: minted.get(r.address)!,
            identity_key: r.identity_key!
          }))
        );
        await journal(
          {
            kind: 'redemption',
            inputs: {
              extension: run.plan.target,
              block_hash: block.hash,
              through_block: block.number,
              step: operation.step
            },
            spread: { key: 'charges', items: charges },
            before,
            rows: [
              {
                table: 'redeemed',
                keys: inserted.map((r) => ({ id: Number(r.id) })),
                inserted: true
              }
            ]
          },
          options
        );
      }
    }
    await sqlExecutor.execute(
      'UPDATE ' +
        MEMES_OPERATIONS +
        ' SET block_hash=:hash,block_number=:number WHERE token=:token AND step=:step',
      { token, step: operation.step, hash: block.hash, number: block.number },
      options
    );
  });
}

export function finishRun(run: Run) {
  return advance(
    run,
    async (options) => {
      check(
        !(await sqlExecutor.oneOrNull(
          'SELECT allocation FROM ' +
            MEMES_HOLDS +
            ' WHERE token=:token LIMIT 1',
          { token: run.token },
          options
        )),
        'Outstanding subscription holds'
      );
    },
    true
  );
}
