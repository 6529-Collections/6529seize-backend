import {
  ValidatorAccountDayEntity,
  ValidatorAccountEntity,
  ValidatorRosterDayEntity
} from '@/entities/IValidatorWallet';
import { Logger } from '@/logging';
import { doInDbContext } from '@/secrets';
import * as sentryContext from '@/sentry.context';
import { validatorRosterService } from '@/validators/validator-roster.service';

const logger = Logger.get('VALIDATOR_ROSTER_LOOP');

/**
 * Hourly: records the accounts on the 6529 Network's newest fixed validator
 * roster, once per roster day (src/validators/validator-roster.service.ts).
 */
export const handler = sentryContext.wrapLambdaHandler(async () => {
  await doInDbContext(
    async () => {
      const run = await validatorRosterService.run();
      logger.info(`[RUN] ${JSON.stringify(run)}`);
    },
    {
      logger,
      entities: [
        ValidatorRosterDayEntity,
        ValidatorAccountDayEntity,
        ValidatorAccountEntity
      ],
      skipRedis: true
    }
  );
});
