import { LoopHealthObservation, reportLoopHealth } from '@/loop-health';

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * The delegations loop's health observations.
 *
 * A scheduled run reports `indexing` once, when all its steps have finished
 * (ENS discovery, the pending identities sync, the identity mirror when it
 * is on): complete, with the run's start as the watermark, because what the
 * sources held when the run started is indexed. It reports nothing when it
 * starts or fails. The monitor keeps the last finished run's report and
 * ages its watermark, so a loop that stops finishing its runs is seen as
 * behind whichever sandbox runs it, a new one included. Nothing here is
 * kept between runs.
 *
 * Maintenance (a requested reconsolidation, the re-keying of regrouped
 * wallets) reports `recalculation` only. It never reports `indexing`, so it
 * cannot make scheduled indexing look caught up or newly pending.
 */
export class DelegationsLoopHealth {
  private progressAt: number | undefined;
  private readonly startedAt = nowSeconds();

  private constructor(private readonly maintenance: boolean) {}

  static start(maintenance: boolean): DelegationsLoopHealth {
    const health = new DelegationsLoopHealth(maintenance);
    if (maintenance) health.recalculation(true);
    return health;
  }

  /** A maintenance stage was saved. */
  committedStage(): void {
    this.progressAt = nowSeconds();
    if (this.maintenance) this.recalculation(true);
  }

  completed(): void {
    this.progressAt = nowSeconds();
    if (this.maintenance) {
      this.recalculation(false);
      return;
    }
    reportLoopHealth({
      operation: 'indexing',
      pending: false,
      progressAt: this.progressAt,
      watermarkAt: this.startedAt,
      recovery: 'automatic'
    });
  }

  failed(): void {
    // Synchronous maintenance is not replayed by ordinary scheduled runs.
    if (this.maintenance) this.recalculation(true, 'unavailable');
  }

  private recalculation(
    pending: boolean,
    recovery: LoopHealthObservation['recovery'] = 'automatic'
  ): void {
    reportLoopHealth({
      operation: 'recalculation',
      pending,
      progressAt: this.progressAt,
      recovery
    });
  }
}
