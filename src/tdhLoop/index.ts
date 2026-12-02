import { CONSOLIDATED_WALLETS_TDH_TABLE, IDENTITIES_TABLE } from '@/constants';
import { fetchLatestTDHBDate } from '../db';
import { NextGenTokenTDH } from '../entities/INextGen';
import { NFT } from '../entities/INFT';
import { NFTOwner } from '../entities/INFTOwner';
import {
  ConsolidatedOwnerBalances,
  OwnerBalances
} from '../entities/IOwnerBalances';
import { MemesSeason } from '../entities/ISeason';
import {
  ConsolidatedTDH,
  ConsolidatedTDHEditions,
  ConsolidatedTDHMemes,
  HistoricConsolidatedTDH,
  NftTDH,
  TDH,
  TDHBlock,
  TDHEditions,
  TDHMemes
} from '../entities/ITDH';
import { ConsolidatedTDHUpload } from '../entities/IUpload';
import { env } from '../env';
import { Logger } from '../logging';
import { metricsRecorder } from '../metrics/MetricsRecorder';
import * as notifier from '../notifier';
import { numbers } from '../numbers';
import * as priorityAlertsContext from '../priority-alerts.context';
import { doInDbContext } from '../secrets';
import * as sentryContext from '../sentry.context';
import { dbSupplier } from '../sql-executor';
import { competitionMainStageRepository } from '@/competitions/competition-main-stage.repository';
import { Time } from '../time';
import { findNftTDH } from './nft_tdh';
import { updateTDH } from './tdh';
import { consolidateAndPersistTDH } from './tdh_consolidation';
import { identityTdhSyncStateDb } from '../identity-tdh-sync-state.db';
import { tdhUploadGuard } from './tdh-upload-guard';

const logger = Logger.get('TDH_LOOP');
const ALERT_TITLE = 'TDH Loop';

export const handler = sentryContext.wrapLambdaHandler(async () => {
  await doInDbContext(
    priorityAlertsContext.wrapAsyncFunction(ALERT_TITLE, async () => {
      const force = process.env.TDH_RESET == 'true';
      logger.info(`[force=${force}]`);
      await tdhLoop(force);
    }),
    {
      logger,
      entities: [
        TDH,
        ConsolidatedTDH,
        TDHMemes,
        ConsolidatedTDHMemes,
        NextGenTokenTDH,
        ConsolidatedTDHUpload,
        NFT,
        MemesSeason,
        NFTOwner,
        NftTDH,
        OwnerBalances,
        ConsolidatedOwnerBalances,
        TDHBlock,
        TDHEditions,
        ConsolidatedTDHEditions,
        HistoricConsolidatedTDH
      ]
    }
  );
});

export async function tdhLoop(force?: boolean) {
  const computed = await tdh(force);
  if (!computed) await findNftTDH();
  if (computed) {
    // The identities sync for this TDH runs in delegationsLoop, which
    // announces "TDH calculations done" once identities reflect it.
    logger.info(
      `[TDH CALCULATIONS DONE] [ANNOUNCED AFTER THE IDENTITIES SYNC]`
    );
    return;
  }
  if (await identityTdhSyncStateDb.hasPendingFullAnnouncement()) {
    logger.info(
      `[TDH CALCULATIONS DONE] [STILL WAITING FOR THE IDENTITIES SYNC]`
    );
    return;
  }
  await notifier.notifyTdhCalculationsDone();
}

async function recordMetrics() {
  const mainStageWaveId = env.getStringOrNull(`MAIN_STAGE_WAVE_ID`);
  const tdhOnMainStageSubmissions =
    await competitionMainStageRepository.totalActiveVotes(mainStageWaveId, {});
  await metricsRecorder.recordTdhOnMainStageSubmissions(
    { tdhOnMainStageSubmissions },
    {}
  );
  if (mainStageWaveId) {
    const db = dbSupplier();
    await Promise.all([
      db
        .oneOrNull<{
          cnt: number;
        }>(
          `select count(*) as cnt from ${CONSOLIDATED_WALLETS_TDH_TABLE} where consolidation_key like ('%-%')`
        )
        .then(async (consolidationsFormedRow) => {
          const consolidationsFormed = numbers.parseNumberOrThrow(
            consolidationsFormedRow?.cnt ?? 0
          );
          await metricsRecorder.recordConsolidationsFormed(
            { consolidationsFormed },
            {}
          );
        }),
      db
        .oneOrNull<{
          cnt: number;
        }>(
          `select count(*) as cnt from ${IDENTITIES_TABLE} where normalised_handle is not null and normalised_handle not like 'id-0x%'`
        )
        .then(async (profileCountRow) => {
          const profileCount = numbers.parseNumberOrThrow(
            profileCountRow?.cnt ?? 0
          );
          await metricsRecorder.recordProfileCount({ profileCount }, {});
        })
    ]);
  }
}

/** True when this run computed and wrote today's TDH. */
async function tdh(force?: boolean): Promise<boolean> {
  const lastTDHCalc = Time.latestUtcMidnight().toDate();
  // An export the newest committed day still lacks, before a recompute
  // could replace its rows; never one it already has.
  await tdhUploadGuard.uploadMissingForLatestBlock();

  const lastTdhDB = await fetchLatestTDHBDate();
  const lastTdhFromNow = lastTdhDB.timestamp.diffFromNow();

  if (lastTdhFromNow.gt(Time.hours(24)) || force) {
    const { block, blockTimestamp, tdh } = await updateTDH(lastTDHCalc);
    const consolidatedTdh = await consolidateAndPersistTDH(
      block,
      blockTimestamp,
      { mode: 'FULL' }
    );
    await recordMetrics();
    // Finish calculations before an external export can fail. The upload still
    // propagates errors and uses the same payment guard and completion rules.
    await findNftTDH();
    await tdhUploadGuard.uploadComputed(
      block,
      blockTimestamp,
      tdh,
      consolidatedTdh
    );
    return true;
  } else {
    logger.info(
      `[TODAY'S TDH ALREADY CALCULATED ${lastTdhFromNow} ago] [SKIPPING...]`
    );
    return false;
  }
}
