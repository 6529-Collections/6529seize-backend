import { LoopHealthObservation, reportLoopHealth } from '@/loop-health';

/**
 * The start (Unix seconds) of the last scheduled run in this sandbox whose
 * steps all finished: what the loop had indexed up to. A cold start has none.
 */
let lastIndexedAt: number | undefined;

/**
 * The delegations loop's health observations. A scheduled run reports
 * `indexing` pending when it starts and complete once its steps have
 * finished (ENS discovery, the pending identities sync, the identity mirror
 * when it is on), with the run's start as the watermark: what the sources
 * held when the run started is indexed. Maintenance (a requested
 * reconsolidation, the re-keying of regrouped wallets) reports
 * `recalculation` and leaves `indexing` to the next scheduled run.
 */
export class DelegationsLoopHealth {
  private progressAt: number | undefined;
  private readonly startedAt = Math.floor(Date.now() / 1000);

  private constructor(private readonly maintenance: boolean) {}

  static start(maintenance: boolean): DelegationsLoopHealth {
    const health = new DelegationsLoopHealth(maintenance);
    health.emit('indexing', true);
    if (maintenance) health.emit('recalculation', true);
    return health;
  }

  committedStage(): void {
    this.progressAt = Math.floor(Date.now() / 1000);
    this.emit('indexing', true);
    if (this.maintenance) this.emit('recalculation', true);
  }

  completed(): void {
    this.progressAt = Math.floor(Date.now() / 1000);
    if (this.maintenance) {
      this.emit('recalculation', false);
      // Completing maintenance does not establish scheduled indexing recovery.
      this.emit('indexing', true);
      return;
    }
    lastIndexedAt = this.startedAt;
    this.emit('indexing', false, this.startedAt);
  }

  failed(): void {
    // Synchronous maintenance is not replayed by ordinary scheduled runs.
    if (this.maintenance)
      this.emit('recalculation', true, undefined, 'unavailable');
  }

  /**
   * Recovery is automatic unless said otherwise: the next scheduled run
   * takes each step up again from its own saved position.
   */
  private emit(
    operation: LoopHealthObservation['operation'],
    pending: boolean,
    watermarkAt?: number,
    recovery: LoopHealthObservation['recovery'] = 'automatic'
  ): void {
    reportLoopHealth({
      operation,
      pending,
      progressAt: this.progressAt,
      ...(pending && lastIndexedAt ? { oldestPendingAt: lastIndexedAt } : {}),
      ...(watermarkAt ? { watermarkAt } : {}),
      recovery
    });
  }
}
