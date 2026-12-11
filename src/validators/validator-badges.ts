import { Logger } from '@/logging';
import * as sentryContext from '@/sentry.context';
import { dayStartMs } from './validator-roster.rule';
import {
  ValidatingIdentity,
  ValidatorWalletsDb,
  validatorWalletsDb
} from './validator-wallets.db';

const CACHE_MS = 60_000;
/** After a failed read, how long "no validators" is answered. */
const FAILURE_CACHE_MS = 10_000;

/**
 * Which identities are 6529 Network validators now, and since when: the
 * `validator_since` of the API's profiles. One query for every validating
 * identity (a few hundred rows), kept in memory for a minute. A failed
 * read is reported and answers "no validators": a badge never breaks the
 * profiles it rides on.
 */
export class ValidatorBadges {
  private readonly logger = Logger.get(this.constructor.name);
  private cached: {
    readonly until: number;
    readonly sinceByProfileId: ReadonlyMap<string, number>;
  } | null = null;
  private loading: Promise<ReadonlyMap<string, number>> | null = null;

  constructor(
    private readonly db: Pick<ValidatorWalletsDb, 'findValidatingIdentities'>,
    private readonly now: () => number = Date.now
  ) {}

  /** `validator_since` (ms) of each given identity that is a validator. */
  async getValidatorSinceByProfileIds(
    profileIds: ReadonlyArray<string | null | undefined>
  ): Promise<Record<string, number>> {
    const asked = profileIds.filter((it): it is string => !!it);
    if (!asked.length) {
      return {};
    }
    const sinceByProfileId = await this.sinceByProfileId();
    const out: Record<string, number> = {};
    for (const id of asked) {
      const since = sinceByProfileId.get(id);
      if (since !== undefined) {
        out[id] = since;
      }
    }
    return out;
  }

  private async sinceByProfileId(): Promise<ReadonlyMap<string, number>> {
    if (this.cached && this.now() < this.cached.until) {
      return this.cached.sinceByProfileId;
    }
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<ReadonlyMap<string, number>> {
    let rows: ValidatingIdentity[];
    try {
      rows = await this.db.findValidatingIdentities();
    } catch (error) {
      this.logger.warn(`[VALIDATOR BADGES UNAVAILABLE] [ANSWERING NONE]`);
      sentryContext.captureException(error);
      const none = new Map<string, number>();
      this.cached = {
        until: this.now() + FAILURE_CACHE_MS,
        sinceByProfileId: none
      };
      return none;
    }
    const sinceByProfileId = new Map(
      rows.map((it) => [it.profile_id, dayStartMs(Number(it.first_day))])
    );
    this.cached = { until: this.now() + CACHE_MS, sinceByProfileId };
    return sinceByProfileId;
  }
}

export const validatorBadges = new ValidatorBadges(validatorWalletsDb);

/**
 * `{ validator_since }` for an identity that is a validator, else nothing:
 * the field is left out, never null.
 */
export function validatorSinceOf(
  sinceByProfileId: Readonly<Record<string, number>>,
  profileId: string | null | undefined
): { validator_since?: number } {
  const since = profileId ? sinceByProfileId[profileId] : undefined;
  return since === undefined ? {} : { validator_since: since };
}
