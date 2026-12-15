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
  listedAtFix,
  RosterCandidate,
  RosterFixAt,
  rosterFixAt,
  RosterRuleValues,
  ROSTER_RULE_VALUES,
  walletOfAccount
} from './validator-roster.rule';
import {
  RosterAccount,
  ValidatorAccountsDb,
  validatorAccountsDb
} from './validator-accounts.db';

/** The furthest past the finished weight scan a fixed roster is looked for. */
const MAX_DAYS_PAST_SCAN = 7;

/**
 * How far the rule's count may run above the chain's without a report. The
 * chain seats one account per TDH cluster, which the job doesn't reproduce,
 * so a few accounts over is expected; a count below the chain's is not.
 */
export const MAX_REPORTED_COUNT_EXCESS = 5;

/** Whether a difference between the two counts goes to Sentry. */
export function isReportedCountMismatch(
  admitted: number,
  rosterAccounts: number
): boolean {
  return (
    admitted < rosterAccounts ||
    admitted > rosterAccounts + MAX_REPORTED_COUNT_EXCESS
  );
}

export type ValidatorRosterRun =
  | { readonly kind: 'scan_in_progress'; readonly scanDay: number }
  | { readonly kind: 'no_roster' }
  | { readonly kind: 'already_recorded'; readonly day: number }
  | {
      readonly kind: 'recorded';
      readonly day: number;
      readonly admitted: number;
      readonly rosterAccounts: number;
      readonly accounts: number;
    };

/** The job's count and the chain's for one day, when they differ. */
export interface RosterCountMismatch {
  readonly day: number;
  readonly height: number;
  readonly admitted: number;
  readonly rosterAccounts: number;
  readonly candidates: number;
  /** Candidates authorized after the fix, kept as renewals. */
  readonly renewals: number;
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
 * Records which accounts are on the 6529 Network's validator roster, one
 * roster day at a time (see docs/architecture.md, "Validator roster"): an
 * address account with its wallet, an identity's own account with none.
 *
 * A run pins one finalized height and reads `RosterScan`. While a weight
 * scan runs it stops. Otherwise it takes the newest fixed roster day: right
 * after the 22:00 UTC fix that is the next day, whose candidates still hold
 * the weights the fix read. A day already recorded (or older) ends the run.
 * Then every `CandidateAt` entry is read at the same height; those
 * authorized after the fix are left out unless their account is on the
 * recorded day just before (a renewal), the roster rule applied, the count
 * compared with `Roster[D].accounts` (both logged; a count below the
 * chain's, or more than a few above it, reported), each admitted account
 * dated by the day its keys were named
 * (`ValidatorRosterReader.readNamedDays`, at the same height) and the day
 * written in one transaction, even with no accounts.
 * A height the gateway drops mid-run is pinned again and the run starts over.
 */
export class ValidatorRosterService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly reader: ValidatorRosterReader,
    private readonly db: Pick<
      ValidatorAccountsDb,
      | 'findNewestRecordedDay'
      | 'findAccountsOnDay'
      | 'findWalletAccountsOnDay'
      | 'recordDay'
    >,
    private readonly reportMismatch: MismatchReporter = reportMismatchToSentry,
    private readonly rules: RosterRuleValues = ROSTER_RULE_VALUES,
    private readonly attempts = 3,
    private readonly now: () => number = Date.now
  ) {}

  async run(): Promise<ValidatorRosterRun> {
    const startedMs = this.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.runPinned(await this.reader.pin(), startedMs);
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

  private async runPinned(
    pin: RosterPin,
    startedMs: number
  ): Promise<ValidatorRosterRun> {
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
    const { listed, renewals } = await this.listedCandidates(
      candidates,
      at,
      recorded
    );
    const admitted = listed.filter((it) => admitsAt(it, at));
    const accounts = await this.accountsOf(admitted, day, pin);
    if (admitted.length !== roster.accounts) {
      const mismatch: RosterCountMismatch = {
        day,
        height: pin.height,
        admitted: admitted.length,
        rosterAccounts: roster.accounts,
        candidates: candidates.length,
        renewals
      };
      this.logger.warn(
        `[ROSTER COUNT MISMATCH] [DAY ${day}] [RULE ${admitted.length}] [ROSTER ${roster.accounts}] [CANDIDATES ${candidates.length}] [RENEWALS ${renewals}] [HEIGHT ${pin.height}]`
      );
      if (isReportedCountMismatch(admitted.length, roster.accounts)) {
        this.reportMismatch(mismatch);
      }
    }
    await this.db.recordDay(day, accounts, {
      admitted: admitted.length,
      rosterAccounts: roster.accounts
    });
    this.logger.info(
      `[RECORDED DAY ${day}] [ACCOUNTS ${accounts.length}] [RULE ${admitted.length}] [ROSTER ${roster.accounts}] [CANDIDATES ${candidates.length}] [RENEWALS ${renewals}] [HEIGHT ${pin.height}] [TOOK ${this.now() - startedMs} MS]`
    );
    return {
      kind: 'recorded',
      day,
      admitted: admitted.length,
      rosterAccounts: roster.accounts,
      accounts: accounts.length
    };
  }

  /**
   * The candidates the fix of `at` listed: those authorized by its lease
   * time, and those authorized since whose account is on the recorded day
   * just before it, a renewal of a validator already on the roster. With
   * that day not in the account tables (`recorded` older or null), the
   * day's wallets as the job recorded them before those tables stand in,
   * each as its address account: so the first run after the switch keeps
   * the renewals of address accounts. With the day in neither, every late
   * candidate is left off.
   *
   * A renewal overwrites the earlier authorization time, so an account
   * whose lease ran out in the day before the fix and that renewed after it
   * can't be told apart and is kept too: one extra day for an account on
   * the rosters before and after. A renewal doesn't move its first day.
   */
  private async listedCandidates(
    candidates: RosterCandidate[],
    at: RosterFixAt,
    recorded: number | null
  ): Promise<{ listed: RosterCandidate[]; renewals: number }> {
    const late = candidates.filter((it) => !listedAtFix(it, at));
    if (!late.length) {
      return { listed: candidates, renewals: 0 };
    }
    const dayBefore = at.rosterDay - 1;
    const fromWallets = recorded !== dayBefore;
    const previous = fromWallets
      ? await this.db.findWalletAccountsOnDay(dayBefore)
      : await this.db.findAccountsOnDay(dayBefore);
    if (previous === null) {
      this.logger.info(
        `[${late.length} CANDIDATES AUTHORIZED AFTER THE FIX OF DAY ${at.rosterDay}] [DAY ${dayBefore} NOT RECORDED] [ALL LEFT OFF]`
      );
      return {
        listed: candidates.filter((it) => listedAtFix(it, at)),
        renewals: 0
      };
    }
    const isRenewal = (candidate: RosterCandidate) =>
      previous.has(candidate.account);
    const renewals = late.filter(isRenewal).length;
    this.logger.info(
      `[${late.length} CANDIDATES AUTHORIZED AFTER THE FIX OF DAY ${at.rosterDay}] [${renewals} RENEWALS OF DAY ${dayBefore} KEPT${fromWallets ? ', FROM THE WALLET TABLES' : ''}] [${late.length - renewals} LEFT OFF]`
    );
    return {
      listed: candidates.filter((it) => listedAtFix(it, at) || isRenewal(it)),
      renewals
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

  /**
   * Every admitted account, an address account with its wallet and an
   * identity's own account with none, each with the day its keys were
   * named, read at the pinned height (`readNamedDays`). An admitted account
   * whose keys hold no NAMED one fails the run: no day is made up for it,
   * and nothing is recorded.
   */
  private async accountsOf(
    admitted: RosterCandidate[],
    rosterDay: number,
    pin: RosterPin
  ): Promise<RosterAccount[]> {
    const walletByAccount = new Map<string, string | null>();
    let ownAccounts = 0;
    for (const candidate of admitted) {
      const wallet = walletOfAccount(candidate.account, candidate.flags);
      if (wallet === null) {
        ownAccounts++;
      }
      walletByAccount.set(candidate.account, wallet);
    }
    if (ownAccounts) {
      this.logger.info(
        `[${ownAccounts} ADMITTED ACCOUNTS ARE AN IDENTITY'S OWN] [RECORDED WITH NO WALLET]`
      );
    }
    const namedDays = await this.reader.readNamedDays(
      Array.from(walletByAccount.keys()),
      pin
    );
    const accounts: RosterAccount[] = [];
    for (const [account, wallet] of Array.from(walletByAccount)) {
      const firstDay = namedDays.get(account);
      if (firstDay === null || firstDay === undefined) {
        this.logger.error(
          `[NO NAMED KEY] [ACCOUNT ${account}] [DAY ${rosterDay}] [HEIGHT ${pin.height}] [NOTHING RECORDED]`
        );
        throw new Error(
          `Admitted account ${account} has no NAMED key at height ${pin.height}: roster day ${rosterDay} not recorded`
        );
      }
      accounts.push({ account, wallet, firstDay });
    }
    return accounts;
  }
}

export const validatorRosterService = new ValidatorRosterService(
  new ValidatorRosterReader(chainGatewayClient),
  validatorAccountsDb
);
