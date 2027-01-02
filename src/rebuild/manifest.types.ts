/**
 * The rebuild check's registry: every MySQL table belongs to exactly one area's
 * manifest, and each INDEX table is rebuilt from the allowed sources only.
 * See docs/rebuild-check.md.
 */

/** How the rebuild check treats a table or view. */
export type TableClass =
  /** Dropped, then rebuilt from the allowed sources. */
  | 'INDEX'
  /** Kept: sessions, queues, cursors, locks; recovers by itself. */
  | 'EPHEMERAL'
  /** Kept: a cache of a third-party provider. */
  | 'PROVIDER'
  /** Not data: made by the schema build. */
  | 'SCHEMA'
  /** A view the schema build makes. */
  | 'VIEW'
  /** A name code still knows, with no table in a fresh schema. */
  | 'RETIRED'
  /** Kept and reported as not covered, for the reason in its `why`. */
  | 'EXEMPT';

/** The only places a rebuilder may read from. */
export type RebuildSource =
  | 'gateway'
  | 'relays'
  | 'ethereum'
  | 'files'
  | 'repo';

export interface TableEntry {
  readonly class: TableClass;
  /** Required for every class except INDEX. */
  readonly why?: string;
  /**
   * `runtime`: made at runtime and named nowhere in code (for example by
   * TypeORM). `planned`: a later branch adds it; until that code is here
   * the check accepts the entry, and a final run fails while it is missing.
   */
  readonly origin?: 'runtime' | 'planned';
  /**
   * Columns a table diff leaves out, each with its reason. With `where`
   * (an SQL condition on the table's columns, as a plan's), only on the
   * rows it matches: the run reads it on each side, and a row it matches
   * on one side only is compared there, so it shows as changed. A scoped
   * column needs a row key without it (see rowKey), and its condition
   * can't name the column itself.
   */
  readonly volatileColumns?: readonly {
    readonly column: string;
    readonly reason: string;
    readonly where?: string;
  }[];
  /**
   * INDEX only: the columns that key a row in the table diff, in place of
   * the primary key, for a table whose primary key holds a volatile column
   * (an auto-increment number a rebuild gives anew). The schema must have
   * a UNIQUE index on exactly these columns, all NOT NULL, and none of them
   * may be volatile or exempt. Planned rows, column plans and owned columns
   * find their rows by it too.
   */
  readonly rowKey?: readonly string[];
  /**
   * INDEX only: columns no step rebuilds, each with why: named clock or
   * random columns a step can't reproduce, each until a dated follow-up
   * derives it from block times. The row comparison leaves them out like
   * volatile ones, and the report lists each with its reason. A column
   * can't be both exempt and owned by a column owner.
   */
  readonly exemptColumns?: readonly {
    readonly column: string;
    readonly reason: string;
  }[];
  /**
   * INDEX only, for a table whose readers take only its one newest row by
   * `column` (a checkpoint each run writes): the row diff compares only
   * the rows holding the column's largest value (MAX, as MySQL compares
   * it), which must match in every non-volatile column, and leaves the
   * older ones out. One newest row for the whole table: a table read as
   * the newest row per key can't use it. The column must be NOT NULL.
   */
  readonly checkpoint?: {
    readonly column: string;
    readonly reason: string;
  };
  /**
   * EXEMPT only: the last day of the exemption, YYYY-MM-DD. The report
   * lists the table with its day and notes it as overdue once the run's
   * day is past it; a final run fails on any EXEMPT table with one,
   * whatever the day, so an exemption with an end is never final.
   */
  readonly until?: string;
}

/**
 * Whether `until` (an EXEMPT table's or a plan's last day) is a real
 * calendar day written YYYY-MM-DD.
 */
export function validUntil(until: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return false;
  const day = new Date(`${until}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(until);
}

export interface ReasonedPath {
  readonly path: string;
  readonly reason: string;
}

/** A module export called with a {@link RebuildContext}, or a command. */
export type StepRun =
  | {
      /** Repo-relative path without extension, for example `src/teamLoop/team-rebuild`. */
      readonly module: string;
      readonly exportName: string;
    }
  | { readonly command: readonly string[] };

/** A seed step or a rebuilder. */
export interface RebuildStep {
  /** Unique across all manifests, for example `identity.mirror`. */
  readonly id: string;
  readonly run: StepRun;
  /**
   * Tables the step writes. A rebuilder may write only its area's INDEX
   * tables, and may write only its partition of a table it shares.
   */
  readonly writes: readonly WrittenTable[];
  /** Tables the step reads besides those it writes. */
  readonly reads?: readonly string[];
  /** Step ids that must finish first. */
  readonly after?: readonly string[];
  /**
   * Step ids that must wait for this one: the mirror of `after`, so an
   * area can order its step ahead of another area's without editing that
   * area's manifest.
   */
  readonly before?: readonly string[];
  readonly sources: readonly RebuildSource[];
  readonly timeoutMinutes: number;
  /**
   * `planned`: a later branch adds the step's module. Until that code is
   * here, runs skip the step and note it, and a final run fails.
   */
  readonly origin?: 'planned';
  /**
   * Tables the step needs in the run's schema, each with its reason (a
   * table another branch creates). While one is missing, runs skip the
   * step as planned and name the table and the reason; a final run fails.
   */
  readonly needs?: readonly NeededTable[];
  /**
   * Steps this step needs to have run before it in the same run, each with
   * its reason. The step waits on each (as with `after`), and is skipped as
   * planned when one doesn't run in the run (src/rebuild/run/step-needs.ts).
   */
  readonly needsSteps?: readonly NeededStep[];
  /**
   * Seeds only: run after every seed without it, in the usual order among
   * themselves. A chain indexer uses it to catch up on blocks other seeds
   * mined after it first ran.
   */
  readonly last?: boolean;
  /**
   * Rebuilders only: rows of a table the step writes that only a later
   * change rebuilds. Seeded rows matching `where` may be missing from the
   * rebuild, or, with `columns`, come back with only those columns
   * changed; each one is named in the report, and a final run fails on
   * every plan. A row the rebuild adds, or changes outside a plan's
   * columns, still differs, whether or not it matches.
   */
  readonly plannedRows?: readonly PlannedRows[];
}

export interface PlannedRows {
  readonly table: string;
  /**
   * An SQL condition on the table's columns, such as a NOT EXISTS against
   * another table, evaluated on the seeded rows only.
   */
  readonly where: string;
  readonly reason: string;
  /**
   * The last day of the plan, YYYY-MM-DD. Once the run's day is past it,
   * the plan is noted as overdue on the headline and the status line.
   */
  readonly until: string;
  /** The later change that brings the source of these rows. */
  readonly change: string;
  /**
   * Only these columns of the matching rows: the rows must come back,
   * and may differ only in these columns; every other column of them is
   * compared. Without it, the matching rows may be missing.
   */
  readonly columns?: readonly string[];
}

/** A table a step writes: all of it, or a rebuilder's partition of it. */
export type WrittenTable = string | PartitionedWrite | ColumnsWrite;

/**
 * A column owner's write: only `columns` of the rows another step (the
 * table's row writer) writes. The owner runs after the row writer and may
 * only update its own columns on existing rows; the row writer may not
 * touch them.
 */
export interface ColumnsWrite {
  readonly table: string;
  readonly columns: readonly string[];
  readonly reason: string;
}

/**
 * A rebuilder's part of a table other rebuilders write too: the rows whose
 * `columns` hold one of the tuples in `values` (for example columns
 * family and type, values [['pv', 'follow']]). Every writer of such a
 * table declares a partition on the same columns, and no two share a
 * tuple.
 */
export interface PartitionedWrite {
  readonly table: string;
  readonly partition: {
    readonly columns: readonly string[];
    readonly values: readonly (readonly string[])[];
    readonly reason: string;
  };
}

/** A table a step needs in the run's schema, and why. */
export interface NeededTable {
  readonly table: string;
  readonly reason: string;
}

export interface NeededStep {
  /** The id of a step that must run before this one, in the same run. */
  readonly step: string;
  readonly reason: string;
}

export type ProbeCaller = 'anonymous' | { readonly wallet: string };

export interface Probe {
  /** Unique across all manifests. */
  readonly id: string;
  readonly method?: 'GET' | 'POST';
  /** Starts with `/`. `{name}` placeholders take each value in `each[name]`. */
  readonly path: string;
  readonly body?: unknown;
  readonly each?: Readonly<Record<string, readonly string[]>>;
  readonly as?: ProbeCaller;
  /** JSONPath-like paths left out of the comparison, each with its reason. */
  readonly ignore?: readonly ReasonedPath[];
  /** Arrays compared as sets, each with its reason. */
  readonly unordered?: readonly ReasonedPath[];
  /** Defaults to any 2xx. */
  readonly expectStatus?: number;
  /**
   * `planned`: the probe reads tables a later branch creates. Runs hold it
   * while any table in `needs` is missing from the fresh schema, and say
   * so; a final run fails on a held probe.
   */
  readonly origin?: 'planned';
  /** With `origin: 'planned'`: the tables the probe waits for. */
  readonly needs?: readonly string[];
}

export interface Waiver {
  /** A route such as `GET /api/profiles/{identity}`, or a table name. */
  readonly target: string;
  readonly reason: string;
}

/** An event as the relays serve it, with the grant it was published under. */
export interface RelayItem {
  readonly event: Readonly<Record<string, unknown>> & {
    readonly id: string;
    readonly wave: string;
  };
  readonly grant: Readonly<Record<string, unknown>>;
}

export type RelayCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * The area's own check of the relay events in some waves: a module export
 * `(item: RelayItem, flags) => RelayCheckResult` that runs what the backend
 * runs on them beyond the signed-event check the harness runs on every
 * event (the grant, whose key may sign). `flags` are the area's manifest
 * flags. It runs in a child under the source guard. A replayed relay
 * recording counts for a final run only when it has events and every one
 * passes both checks.
 */
export interface RelayCheck {
  /** Wave prefixes it covers, for example `dr/`. */
  readonly waves: readonly string[];
  readonly run: { readonly module: string; readonly exportName: string };
  /** `planned`: a later branch adds the module; until then it is skipped. */
  readonly origin?: 'planned';
}

/** A role a relay grants a reader's wallet. */
export type RelayRole = 'orderer' | 'site-reader';

/** A wallet the run's relays know as a reader, with a reason. */
export interface RelayReader {
  /** `0x` and 40 lowercase hex digits. */
  readonly wallet: string;
  readonly roles?: readonly RelayRole[];
  /** The wallet's principal (`0x` and 64 hex), for its own streams. */
  readonly principal?: string;
  /** Members-only waves of drops its principal may read; needs a principal. */
  readonly memberOf?: readonly string[];
  readonly reason: string;
}

/**
 * What the run's relays let a reader see of the area's waves, as the chain
 * and the relays' operator would: a wave of drops is members-only unless
 * declared open, and a wallet has no role unless declared.
 */
export interface RelayAccess {
  /** Waves of drops anyone may read. */
  readonly openWaves?: readonly string[];
  readonly readers?: readonly RelayReader[];
}

export interface AreaManifest {
  readonly area: string;
  /** Feature flags and settings the area's code needs for its new path. */
  readonly flags: Readonly<Record<string, string>>;
  readonly tables: Readonly<Record<string, TableEntry>>;
  readonly seeds: readonly RebuildStep[];
  readonly rebuilders: readonly RebuildStep[];
  readonly probes: readonly Probe[];
  /** Checks of the area's relay events, for replayed relay recordings. */
  readonly relayChecks?: readonly RelayCheck[];
  /** Who may read the area's waves on the run's relays. */
  readonly relayAccess?: RelayAccess;
  readonly waivers?: {
    readonly routes?: readonly Waiver[];
    readonly unprobedTables?: readonly Waiver[];
    /** Rebuilt tables a final run accepts with no rows after the seeds. */
    readonly unseededTables?: readonly Waiver[];
  };
}

/** What a module step receives. Base URLs are null when the run has no such source. */
export interface RebuildContext {
  readonly area: string;
  readonly stepId: string;
  readonly sources: Readonly<Record<RebuildSource, string | null>>;
  /**
   * For seeds, with a files source: a directory the seed may write files
   * into, each listed in the directory's own files.json (id to SHA-256);
   * the files source serves them. Null for rebuilders.
   */
  readonly seedFilesDir: string | null;
  readonly mark: {
    readonly name: 'head' | 'switch';
    readonly chainHeight: number | null;
    readonly ethBlock: number | null;
  };
  /** Whether this is a final run (`--final`), the full proof. */
  readonly final: boolean;
}

export type RebuildStepFunction = (ctx: RebuildContext) => Promise<void>;
