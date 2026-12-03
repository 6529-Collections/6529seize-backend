import type { Context } from 'aws-lambda';
import { Logger } from '../logging';
import * as sentryContext from '../sentry.context';
import { doInDbContext } from '../secrets';
import { repRatingsRemovalJob } from '@/rep-ratings-removal/rep-ratings-removal';
import {
  isRepRatingsRemovalEvent,
  parseRepRatingsRemovalRequest
} from '@/rep-ratings-removal/rep-ratings-removal.request';
import {
  isSeaportSalePriceRepairEvent,
  parseSeaportSalePriceRepairRequest,
  repairSeaportSalePrices
} from '@/transactions/seaport-sale-repair';
import {
  MUSEUM_DISTRIBUTION_REPAIR_JOB,
  parseMuseumDistributionRepairMode,
  repairMuseumDistributions
} from './museum-distribution-repair';

const logger = Logger.get('CUSTOM_REPLAY_LOOP');

/**
 * Operator-invoked one-off jobs, chosen by the payload's `job`. With no job
 * nothing runs.
 */
export const handler = sentryContext.wrapLambdaHandler(
  async (event: unknown, context?: Context) => {
    if (
      event &&
      typeof event === 'object' &&
      'job' in event &&
      event.job === MUSEUM_DISTRIBUTION_REPAIR_JOB
    ) {
      const mode = parseMuseumDistributionRepairMode(event);
      return doInDbContext(() => repairMuseumDistributions(mode), {
        logger,
        skipRedis: true
      });
    }
    if (isSeaportSalePriceRepairEvent(event)) {
      const request = parseSeaportSalePriceRepairRequest(event);
      return doInDbContext(() => repairSeaportSalePrices(request), {
        logger,
        skipRedis: true
      });
    }
    if (isRepRatingsRemovalEvent(event)) {
      // Refuses a bad payload before connecting to anything.
      const request = parseRepRatingsRemovalRequest(event);
      return doInDbContext(
        () =>
          repRatingsRemovalJob.run(request, {
            remainingMillis: () =>
              context?.getRemainingTimeInMillis?.() ?? Number.MAX_SAFE_INTEGER
          }),
        { logger }
      );
    }
    if (event && typeof event === 'object' && 'job' in event) {
      throw new Error(`Unknown custom replay job ${JSON.stringify(event.job)}`);
    }
    logger.info('[CUSTOM REPLAY NOT IMPLEMENTED]');
  }
);
