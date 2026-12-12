import { Logger } from '@/logging';
import * as sentryContext from '@/sentry.context';
import { dayStartMs, utcDayOf } from './validator-roster.rule';
import {
  ValidatingIdentity,
  ValidatorAccountsDb,
  validatorAccountsDb
} from './validator-accounts.db';

/** How long an answer, or "no validators" after a failed read, is kept. */
export const VALIDATOR_BADGES_CACHE_MS = 60_000;
/**
 * How many days the newest recorded roster may be behind today and still be
 * current. The job records day D soon after its fix at 22:00 UTC on D - 1,
 * so on day T the newest is T or T + 1; one missed day is allowed.
 */
export const VALIDATOR_ROSTER_MAX_AGE_DAYS = 1;

function errorAndDriverError(error: unknown): unknown[] {
  return [error, (error as { driverError?: unknown })?.driverError];
}

function isMissingTable(error: unknown): boolean {
  return errorAndDriverError(error).some(
    (candidate) =>
      (candidate as { code?: unknown } | null)?.code === 'ER_NO_SUCH_TABLE'
  );
}

/** The table the driver's message names ("Table 'db.t' doesn't exist"). */
function missingTableName(error: unknown): string | null {
  for (const candidate of errorAndDriverError(error)) {
    const message = (candidate as { message?: unknown } | null)?.message;
    const match =
      typeof message === 'string'
        ? /Table '(?:[^'.]+\.)?([^'.]+)' doesn't exist/.exec(message)
        : null;
    if (match) {
      return match[1];
    }
  }
  return null;
}

/** What a missing table needs: the account tables' scope, or the mirror. */
function missingTableHint(table: string | null): string {
  return table?.startsWith('identity_chain_')
    ? "Badges need the identity chain mirror's tables"
    : 'Run dbMigrationsLoop with db_schema_scope=validator-accounts';
}

/**
 * Which identities are 6529 Network validators now, and since when: the
 * `validator_since` of the API's profiles. One query for every validating
 * identity (a few hundred rows), kept in memory for a minute. A roster
 * more than a day old counts as none. A failed read answers "no
 * validators" for a minute and is reported, except a missing table (the
 * API deployed before the `validator-accounts` schema scope ran, or where
 * the identity chain mirror's tables don't exist), which is only logged,
 * with its name: a badge never breaks the profiles it rides on.
 */
export class ValidatorBadges {
  private readonly logger = Logger.get(this.constructor.name);
  private cached: {
    readonly until: number;
    readonly sinceByProfileId: ReadonlyMap<string, number>;
  } | null = null;
  private loading: Promise<ReadonlyMap<string, number>> | null = null;

  constructor(
    private readonly db: Pick<ValidatorAccountsDb, 'findValidatingIdentities'>,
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
      rows = await this.db.findValidatingIdentities(
        utcDayOf(this.now()) - VALIDATOR_ROSTER_MAX_AGE_DAYS
      );
    } catch (error) {
      if (isMissingTable(error)) {
        const table = missingTableName(error);
        this.logger.warn(
          `[TABLE MISSING] [${table ?? 'UNNAMED'}] [ANSWERING NONE] ${missingTableHint(table)}`
        );
      } else {
        this.logger.warn(`[VALIDATOR BADGES UNAVAILABLE] [ANSWERING NONE]`);
        sentryContext.captureException(error);
      }
      rows = [];
    }
    const sinceByProfileId = new Map(
      rows.map((it) => [it.profile_id, dayStartMs(Number(it.first_day))])
    );
    this.cached = {
      until: this.now() + VALIDATOR_BADGES_CACHE_MS,
      sinceByProfileId
    };
    return sinceByProfileId;
  }
}

export const validatorBadges = new ValidatorBadges(validatorAccountsDb);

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
