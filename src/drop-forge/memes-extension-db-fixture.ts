import {
  DROP_FORGE_PREPARATIONS_TABLE,
  MINTING_MERKLE_ROOTS_TABLE,
  MINTING_MERKLE_PROOFS_TABLE,
  SUBSCRIPTION_COVERAGE_REFRESH_REQUESTS_TABLE,
  SIGNED_RECORD_LOG_ENTRIES_TABLE,
  SUBSCRIPTIONS_ID_CURSORS_TABLE,
  MEMES_CONTRACT,
  MINTING_CLAIMS_TABLE,
  MEMES_RUNS,
  MEMES_HOLDS,
  MEMES_OPERATIONS,
  DISTRIBUTION_TABLE,
  DISTRIBUTION_NORMALIZED_TABLE,
  SUBSCRIPTIONS_ID_STATE_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { populateDistribution } from '@/api/distributions/api.distributions.service';
import {
  prepareDistributionPhase,
  finalizeDistribution
} from './drop-forge.preparation';
import { syntheticRelease, wallet, names } from './memes-extension-fixture';
import { previewExtension } from './memes-extension-preview';
import { armExtension } from './memes-extension-store';
import { extensionSchedule } from './memes-extension-plan';
import {
  LEGACY_SUBSCRIPTION_TABLES,
  IDENTITY_SUBSCRIPTION_TABLES
} from '@/subscriptions-identity/identity/subscription-tables';
import { subscriptionsIdentitySwitch } from '@/subscriptions-identity/identity/identity-switch';

const contract = MEMES_CONTRACT.toLowerCase();
export async function clearMemesTest() {
  if (!process.env.DB_NAME?.includes('_jest_worker_'))
    throw new Error('Disposable Jest database required');
  await sqlExecutor.execute(
    'DELETE FROM ' +
      MINTING_MERKLE_PROOFS_TABLE +
      ' WHERE merkle_root IN (SELECT merkle_root FROM ' +
      MINTING_MERKLE_ROOTS_TABLE +
      ' WHERE contract=:contract AND card_id=592)',
    { contract }
  );
  await sqlExecutor.execute(
    'DELETE FROM ' + DROP_FORGE_PREPARATIONS_TABLE + ' WHERE id=:id',
    { id: contract + ':592' }
  );
  await sqlExecutor.execute(
    'DELETE FROM ' + SIGNED_RECORD_LOG_ENTRIES_TABLE + " WHERE lane='subs'"
  );
  await sqlExecutor.execute(
    'DELETE FROM ' + SUBSCRIPTIONS_ID_CURSORS_TABLE + " WHERE id='journal'"
  );
  for (const table of [
    MEMES_OPERATIONS,
    MEMES_HOLDS,
    MEMES_RUNS,
    SUBSCRIPTIONS_ID_STATE_TABLE
  ])
    await sqlExecutor.execute('DELETE FROM ' + table);
  await sqlExecutor.execute(
    'DELETE FROM ' +
      SUBSCRIPTION_COVERAGE_REFRESH_REQUESTS_TABLE +
      " WHERE consolidation_key LIKE 'synthetic-%'"
  );
  for (const t of [LEGACY_SUBSCRIPTION_TABLES, IDENTITY_SUBSCRIPTION_TABLES]) {
    await sqlExecutor.execute(
      'DELETE FROM ' +
        t.redeemed +
        ' WHERE token_id=592 AND contract=:contract',
      { contract }
    );
    await sqlExecutor.execute(
      'DELETE FROM ' + t.final + ' WHERE token_id=592 AND contract=:contract',
      { contract }
    );
    await sqlExecutor.execute(
      'DELETE FROM ' + t.balances + ' WHERE ' + t.key + " LIKE 'synthetic-%'"
    );
  }
  for (const table of [
    DISTRIBUTION_TABLE,
    DISTRIBUTION_NORMALIZED_TABLE,
    MINTING_MERKLE_ROOTS_TABLE
  ])
    await sqlExecutor.execute(
      'DELETE FROM ' + table + ' WHERE card_id=592 AND contract=:contract',
      { contract }
    );
  await sqlExecutor.execute(
    'DELETE FROM ' +
      MINTING_CLAIMS_TABLE +
      ' WHERE claim_id=592 AND contract=:contract',
    { contract }
  );
  await subscriptionsIdentitySwitch.writeModeOrFail();
}

export async function seedMemes(
  identity = false,
  local?: {
    network: string;
    extension: string;
    verifier: string;
    factory: string;
    core: string;
    chainId: number;
  },
  payer = wallet(21)
) {
  const { config, source, final } = syntheticRelease();
  const t = identity
    ? IDENTITY_SUBSCRIPTION_TABLES
    : LEGACY_SUBSCRIPTION_TABLES;
  if (identity)
    await sqlExecutor.execute(
      'INSERT INTO ' +
        SUBSCRIPTIONS_ID_STATE_TABLE +
        " (id,opening_sha256,history_sha256,cut_at,loaded_at,verified_at,switch_at) VALUES ('opening','test','test',1,1,1,1)"
    );
  await subscriptionsIdentitySwitch.writeModeOrFail();
  if (local)
    Object.assign(config, {
      extension: local.extension,
      verifier: local.verifier,
      network: local.network
    });
  const deployment = local ?? {
    ...config,
    chainId: 1,
    core: MEMES_CONTRACT,
    factory: wallet(707)
  };
  await sqlExecutor.execute(
    'INSERT INTO ' +
      MINTING_CLAIMS_TABLE +
      " (drop_id,contract,claim_id,name,description,edition_size,metadata_location,attributes) VALUES ('memes-test',:contract,592,'synthetic','synthetic',333,:metadata,'[]')",
    { contract, metadata: source.metadata }
  );
  const rows = final.map((f, i) => ({
    ...f,
    id: undefined,
    consolidation_key: 'synthetic-' + wallet(2000 + i).toLowerCase(),
    phase: null,
    phase_position: -1,
    subscribed_at: new Date(Date.UTC(2026, 11, 23, 0, 0, i)),
    ...(identity ? { identity_key: 'synthetic-identity-' + i } : {})
  }));
  await sqlExecutor.bulkInsert(
    t.final,
    rows,
    Object.keys(rows[0]).filter((k) => k !== 'id')
  );
  await sqlExecutor.bulkInsert(
    t.balances,
    rows.map((row) => ({ [t.key]: row[t.key], balance: 1 })),
    [t.key, 'balance']
  );
  // Supply the EMMA result boundary. Process does the wallet join, rankings,
  // consolidation and public fallback before Finalize builds the stored proofs.
  for (const name of names) {
    const phase = name === 'Public' ? 'public' : name;
    const grants = [
      ...source.rows
        .filter((r) => r.phase === name && r.count_allowlist)
        .map((r) => ({ wallet: r.wallet, amount: r.count_allowlist })),
      ...final.flatMap((r, i) =>
        r.phase === name && phase !== 'public'
          ? [{ wallet: wallet(2000 + i), amount: 1 }]
          : []
      )
    ];
    await prepareDistributionPhase(
      contract,
      config.token,
      'local',
      phase,
      '',
      {},
      {
        name,
        rows: grants.map((r, i) => ({
          ...r,
          id: String(i),
          phaseId: phase,
          allowlistId: 'local',
          phaseComponentId: 'fixture'
        }))
      }
    );
  }
  const artist = source.rows
    .filter((r) => r.phase === 'Airdrop - Artist')
    .map((r) => ({ wallet: r.wallet, amount: r.count_airdrop }));
  await populateDistribution(contract, config.token, 'Airdrop - Artist', {
    airdrops: artist,
    airdrops_unconsolidated: artist,
    allowlists: []
  });
  await finalizeDistribution(contract, config.token);
  const schedule = extensionSchedule(600, source, 0);
  const now = schedule.phases[0].start - 7200;
  schedule.initialize_at = now;
  const plan = await previewExtension(config, deployment, now, now, schedule);
  return {
    plan,
    now,
    config,
    t,
    arm: () =>
      armExtension(config, deployment, payer, plan.reviewId, now, now, schedule)
  };
}
