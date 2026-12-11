import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import {
  ChainIdResolver,
  ChainKind,
  chainIdResolver
} from '@/chain-ids/chain-id.resolver';

/** At most one warning per process in this many milliseconds. */
export const CHAIN_ID_OUTPUT_WARNING_INTERVAL_MS = 30_000;

/**
 * A request context whose chain id outputs must be exact. The waves export
 * sets it: it writes chain ids into a durable file that the chain imports, so
 * a failed lookup must fail the export instead of writing null.
 */
export interface ChainIdOutputContext extends RequestContext {
  readonly strictChainIdOutputs?: boolean;
}

/**
 * Chain id lookups for API responses. `chain_id` is an extra field on nearly
 * every read, so a failed lookup gives `chain_id: null` (an empty map) and a
 * throttled warning instead of failing the read. Under a strict context
 * (`strictChainIdOutputs`) it throws as the resolver does.
 *
 * Inputs keep using the resolver directly: a write must fail when its lookup
 * fails.
 */
export class ChainIdOutputs {
  private readonly logger = Logger.get(this.constructor.name);
  private lastWarningAt: number | null = null;
  private failuresSinceWarning = 0;

  /**
   * Without a resolver it reads the shared `chainIdResolver` at each lookup,
   * not when the module loads, so an import cycle that reaches this module
   * from the resolver can never leave it holding `undefined`.
   */
  constructor(
    private readonly resolver?: Pick<ChainIdResolver, 'toChainIds'>,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** Same contract as `ChainIdResolver.toChainIds`, lenient on failure. */
  async toChainIds(
    kind: ChainKind,
    siteIds: string[],
    ctx: RequestContext
  ): Promise<Map<string, string>> {
    try {
      return await (this.resolver ?? chainIdResolver).toChainIds(
        kind,
        siteIds,
        ctx
      );
    } catch (error) {
      if ((ctx as ChainIdOutputContext).strictChainIdOutputs) throw error;
      this.warn(kind, siteIds.length, error);
      return new Map();
    }
  }

  private warn(kind: ChainKind, count: number, error: unknown) {
    this.failuresSinceWarning++;
    const now = this.now();
    if (
      this.lastWarningAt !== null &&
      now - this.lastWarningAt < CHAIN_ID_OUTPUT_WARNING_INTERVAL_MS
    ) {
      return;
    }
    this.logger.warn(
      `[CHAIN ID LOOKUP FAILED FOR ${count} ${kind.toUpperCase()} IDS] [ANSWERING WITH chain_id NULL] [${this.failuresSinceWarning} FAILED LOOKUPS SINCE THE LAST WARNING] ${String(error)}`
    );
    this.lastWarningAt = now;
    this.failuresSinceWarning = 0;
  }
}

export const chainIdOutputs = new ChainIdOutputs();

/**
 * 6529.io id -> chain id for a response. A failed lookup gives an empty map,
 * so the objects get `chain_id: null`, unless the context is strict.
 */
export function toChainIdsForOutput(
  kind: ChainKind,
  siteIds: string[],
  ctx: RequestContext
): Promise<Map<string, string>> {
  return chainIdOutputs.toChainIds(kind, siteIds, ctx);
}
