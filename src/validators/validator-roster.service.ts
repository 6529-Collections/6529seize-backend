import * as Sentry from '@sentry/serverless';
import {
  chainGatewayClient,
  ChainGatewayError
} from '@/chain-gateway/chain-gateway.client';
import { Logger } from '@/logging';
import { isConfigured as isSentryConfigured } from '@/sentry.context';
import {
  RosterPin,
  RosterRecord,
  ValidatorRosterReader
} from './validator-roster.reader';
import {
  admitsAt,
  firstDayOf,
  listedAtFix,
  RosterCandidate,
  rosterFixAt,
  RosterRuleValues,
  ROSTER_RULE_VALUES,
  walletOfAccount
} from './validator-roster.rule';
import {
  RosterWallet,
  ValidatorWalletsDb,
  validatorWalletsDb
} from './validator-wallets.db';

/** The furthest past the finished weight scan a fixed roster is looked for. */
const MAX_DAYS_PAST_SCAN = 7;

export type ValidatorRosterRun =
  | { readonly kind: 'scan_in_progress'; readonly scanDay: number }
  | { readonly kind: 'no_roster' }
  | { readonly kind: 'already_recorded'; readonly day: number }
  | {
      readonly kind: 'recorded';
      readonly day: number;
      readonly admitted: number;
      readonly rosterAccounts: number;
      readonly wallets: number;
    };

/** The job's count and the chain's for one day, when they differ. */
export interface RosterCountMismatch {
  readonly day: number;
  readonly height: number;
  readonly admitted: number;
  readonly rosterAccounts: number;
  readonly candidates: number;
}

export type MismatchReporter = (mismatch: RosterCountMismatch) => void;

/** A warning in Sentry, one issue for every day's mismatch. */
export function reportMismatchToSentry(mismatch: RosterCountMismatch): void {
  if (!isSentryConfigured()) {
    return;
  }
  Sentry.withScope((scope) => {
    scope.setLevel('warning');
    scope.setFingerprint(['validator-roster-count-mismatch']);
    scope.setContext('validator_roster', { ...mismatch });
    Sentry.captureMessage(
      `Validator roster count mismatch on day ${mismatch.day}: ${mismatch.admitted} by the rule, ${mismatch.rosterAccounts} on the chain's roster`
    );
  });
}

function isHeightGone(error: unknown): boolean {
  return error instanceof ChainGatewayError && error.code === 'height_gone';
}

/**
 * Records which wallets are on the 6529 Network's validator roster, one
 * roster day at a time (see docs/architecture.md, "Validator roster").
 *
 * A run pins one finalized height and reads `RosterScan`. While a weight
 * scan runs it stops. Otherwise it takes the newest fixed roster day: right
 * after the 22:00 UTC fix that is the next day, whose candidates still hold
 * the weights the fix read. A day already recorded (or older) ends the run.
 * Then every `CandidateAt` entry is read at the same height; those
 * authorized after the fix are left out, the roster rule applied, the count
 * compared with `Roster[D].accounts` (a mismatch is recorded anyway and
 * reported) and the day written in one transaction, even with no wallets.
 * A height the gateway drops mid-run is pinned again and the run starts over.
 */
export class ValidatorRosterService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly reader: ValidatorRosterReader,
    private readonly db: Pick<
      ValidatorWalletsDb,
      'findNewestRecordedDay' | 'recordDay'
    >,
    private readonly reportMismatch: MismatchReporter = reportMismatchToSentry,
    private readonly rules: RosterRuleValues = ROSTER_RULE_VALUES,
    private readonly attempts = 3
  ) {}

  async run(): Promise<ValidatorRosterRun> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.runPinned(await this.reader.pin());
      } catch (error) {
        if (!isHeightGone(error) || attempt >= this.attempts) {
          throw error;
        }
        this.logger.warn(
          `[HEIGHT GONE] [ATTEMPT ${attempt}] [PINNING AGAIN] ${(error as Error).message}`
        );
      }
    }
  }

  private async runPinned(pin: RosterPin): Promise<ValidatorRosterRun> {
    const scan = await this.reader.readScan(pin);
    if (scan.scanDay !== 0) {
      this.logger.info(
        `[WEIGHT SCAN OF DAY ${scan.scanDay} RUNNING] [HEIGHT ${pin.height}]`
      );
      return { kind: 'scan_in_progress', scanDay: scan.scanDay };
    }
    const newest = await this.newestRoster(scan.finishedDay, pin);
    if (!newest) {
      this.logger.info(`[NO FIXED ROSTER] [HEIGHT ${pin.height}]`);
      return { kind: 'no_roster' };
    }
    const { day, roster } = newest;
    const recorded = await this.db.findNewestRecordedDay();
    if (recorded !== null && recorded >= day) {
      return { kind: 'already_recorded', day };
    }
    if (day <= scan.finishedDay) {
      // The fix of `day` read the weights before this scan.
      this.logger.info(
        `[DAY ${day} READ AFTER THE NEXT WEIGHT SCAN] [WEIGHTS OF DAY ${scan.finishedDay}]`
      );
    }
    const candidates = await this.reader.readCandidates(scan.candidates, pin);
    const at = rosterFixAt(day, this.rules);
    const listed = candidates.filter((it) => listedAtFix(it, at));
    if (listed.length < candidates.length) {
      this.logger.info(
        `[${candidates.length - listed.length} CANDIDATES AUTHORIZED AFTER THE FIX OF DAY ${day}] [LEFT OFF ITS ROSTER]`
      );
    }
    const admitted = listed.filter((it) => admitsAt(it, at));
    const wallets = this.walletsOf(admitted, day);
    if (admitted.length !== roster.accounts) {
      const mismatch: RosterCountMismatch = {
        day,
        height: pin.height,
        admitted: admitted.length,
        rosterAccounts: roster.accounts,
        candidates: candidates.length
      };
      this.logger.warn(
        `[ROSTER COUNT MISMATCH] [DAY ${day}] [RULE ${admitted.length}] [ROSTER ${roster.accounts}] [CANDIDATES ${candidates.length}] [HEIGHT ${pin.height}]`
      );
      this.reportMismatch(mismatch);
    }
    await this.db.recordDay(day, wallets, {
      admitted: admitted.length,
      rosterAccounts: roster.accounts
    });
    this.logger.info(
      `[RECORDED DAY ${day}] [WALLETS ${wallets.length}] [RULE ${admitted.length}] [ROSTER ${roster.accounts}] [CANDIDATES ${candidates.length}] [HEIGHT ${pin.height}]`
    );
    return {
      kind: 'recorded',
      day,
      admitted: admitted.length,
      rosterAccounts: roster.accounts,
      wallets: wallets.length
    };
  }

  /**
   * The newest day with a fixed roster: the day after the finished scan
   * once its fix has run (days further on only while weight scans stall),
   * else the scanned day itself.
   */
  private async newestRoster(
    finishedDay: number,
    pin: RosterPin
  ): Promise<{ day: number; roster: RosterRecord } | null> {
    let newest: { day: number; roster: RosterRecord } | null = null;
    for (
      let day = finishedDay + 1;
      day <= finishedDay + MAX_DAYS_PAST_SCAN;
      day++
    ) {
      const roster = await this.reader.readRoster(day, pin);
      if (!roster) {
        break;
      }
      newest = { day, roster };
    }
    if (newest || finishedDay === 0) {
      return newest;
    }
    const roster = await this.reader.readRoster(finishedDay, pin);
    return roster ? { day: finishedDay, roster } : null;
  }

  /** Address accounts' wallets; an identity's own account names none. */
  private walletsOf(
    admitted: RosterCandidate[],
    rosterDay: number
  ): RosterWallet[] {
    const wallets = new Map<string, RosterWallet>();
    let identityAccounts = 0;
    for (const candidate of admitted) {
      const wallet = walletOfAccount(candidate.account, candidate.flags);
      if (wallet === null) {
        identityAccounts++;
        continue;
      }
      wallets.set(wallet, {
        wallet,
        firstDay: firstDayOf(candidate, rosterDay)
      });
    }
    if (identityAccounts) {
      this.logger.info(
        `[${identityAccounts} ADMITTED ACCOUNTS ARE NOT A WALLET'S] [NOT RECORDED]`
      );
    }
    return Array.from(wallets.values());
  }
}

export const validatorRosterService = new ValidatorRosterService(
  new ValidatorRosterReader(chainGatewayClient),
  validatorWalletsDb
);
