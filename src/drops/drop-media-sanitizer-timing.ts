import { performance } from 'node:perf_hooks';
import { UnprocessableResizeInput } from '@/media/resize-input';

/**
 * One sanitizer run passes these phases in this order (a run that stops early
 * passes only some of them). Each phase lasts until the next one starts.
 */
export const SANITIZER_PHASES = [
  'find',
  'claim',
  'ingest_fetch',
  'prepare',
  'previews',
  'publish',
  'describe',
  'temp_cleanup',
  'mark_ready',
  'ingest_delete',
  'notify',
  'handle_error'
] as const;

export type SanitizerPhase = (typeof SANITIZER_PHASES)[number];

/**
 * - `ready`: published and marked ready.
 * - `failed`: the run recorded the upload as failed.
 * - `retry`: the run threw, so SQS delivers the message again.
 * - `skipped`: nothing to process (already ready or failed, or another
 *   delivery owns the claim).
 */
export type SanitizerOutcome = 'ready' | 'failed' | 'retry' | 'skipped';

/** How the published original was produced. */
export type SanitizerStripMethod =
  | 'kept'
  | 'lossless'
  | 'reencoded'
  | 'png_isolated'
  | 'avif_to_webp';

export interface SanitizerRunFacts {
  declaredType: string;
  inputBytes: number;
  outputBytes: number;
  width: number;
  height: number;
  frames: number;
  strip: SanitizerStripMethod;
}

/** Records what a processing step learned about the image. */
export interface SanitizerRunObserver {
  note(facts: Partial<SanitizerRunFacts>): void;
}

export const SANITIZER_TIMING_EVENT = 'drop_media_sanitizer_timing';
const SANITIZER_TIMING_VERSION = 1;
const UNKNOWN = '-';

let runsInThisEnvironment = 0;

/**
 * Times one processed upload and renders it as one log line with a fixed
 * field order, so a single Logs Insights `parse` reads every field. Unknown
 * values are `-`. The line names no files and no user, only the upload id.
 */
export class DropMediaSanitizerRunTiming implements SanitizerRunObserver {
  private readonly startedAt: number;
  private readonly firstRun: boolean;
  private readonly durations = new Map<SanitizerPhase, number>();
  private readonly facts: Partial<SanitizerRunFacts> = {};
  private phase: SanitizerPhase | null = null;
  private reached: SanitizerPhase | null = null;
  private phaseStartedAt = 0;
  private finishedAt: number | null = null;
  private outcome: SanitizerOutcome = 'retry';
  private failedIn: SanitizerPhase | null = null;
  private errorKind: string | null = null;

  constructor(
    private readonly uploadId: string,
    private readonly receiveCount: number,
    private readonly now: () => number = () => performance.now()
  ) {
    this.startedAt = now();
    this.firstRun = runsInThisEnvironment === 0;
    runsInThisEnvironment += 1;
  }

  enter(phase: SanitizerPhase): void {
    const at = this.now();
    this.closePhase(at);
    this.phase = phase;
    this.reached = phase;
    this.phaseStartedAt = at;
  }

  note(facts: Partial<SanitizerRunFacts>): void {
    Object.assign(this.facts, facts);
  }

  /** Remembers the phase an error stopped; the first error wins. */
  recordError(error: unknown): void {
    if (this.failedIn !== null || this.errorKind !== null) return;
    this.failedIn = this.phase;
    this.errorKind = sanitizerErrorKind(error);
  }

  finish(outcome: SanitizerOutcome): void {
    const at = this.now();
    this.closePhase(at);
    this.phase = null;
    this.finishedAt = at;
    this.outcome = outcome;
  }

  toLogLine(): string {
    const totalMs = (this.finishedAt ?? this.now()) - this.startedAt;
    const frames = this.facts.frames;
    const fields: [string, string | number | boolean | undefined | null][] = [
      ['v', SANITIZER_TIMING_VERSION],
      ['upload', safeToken(this.uploadId)],
      ['outcome', this.outcome],
      ['reached', this.reached],
      ['failed_in', this.failedIn],
      ['error', this.errorKind],
      ['receive_count', this.receiveCount],
      ['first_run', this.firstRun],
      ['init', safeToken(process.env.AWS_LAMBDA_INITIALIZATION_TYPE)],
      ['declared_type', safeToken(this.facts.declaredType?.toLowerCase())],
      ['input_bytes', this.facts.inputBytes],
      ['output_bytes', this.facts.outputBytes],
      ['width', this.facts.width],
      ['height', this.facts.height],
      ['frames', frames],
      ['animated', frames === undefined ? undefined : frames > 1],
      ['strip', this.facts.strip],
      ['total_ms', Math.round(totalMs)],
      ...SANITIZER_PHASES.map((phase): [string, number | undefined] => [
        `${phase}_ms`,
        this.phaseMillis(phase)
      ])
    ];
    return `${SANITIZER_TIMING_EVENT} ${fields
      .map(([key, value]) => `${key}=${value ?? UNKNOWN}`)
      .join(' ')}`;
  }

  private phaseMillis(phase: SanitizerPhase): number | undefined {
    const millis = this.durations.get(phase);
    return millis === undefined ? undefined : Math.round(millis);
  }

  private closePhase(at: number): void {
    if (this.phase === null) return;
    this.durations.set(
      this.phase,
      (this.durations.get(this.phase) ?? 0) + (at - this.phaseStartedAt)
    );
  }
}

/**
 * A short, fixed vocabulary for why a run stopped. Error messages can carry
 * paths or provider text, so only class names and known codes are logged.
 */
export function sanitizerErrorKind(error: unknown): string {
  if (error instanceof UnprocessableResizeInput) return `input:${error.code}`;
  if (!(error instanceof Error)) return 'non_error';
  if (/^timeout: \d+% complete/.test(error.message)) return 'sharp_timeout';
  const pngPreviewCode = /^PNG_PREVIEW_[A-Z_]+/.exec(error.message)?.[0];
  if (pngPreviewCode) return pngPreviewCode.toLowerCase();
  return safeToken(error.name) ?? 'error';
}

/** Keep a value to one token of safe characters, so the line stays parseable. */
function safeToken(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  // The root TypeScript library predates String.prototype.replaceAll.
  const token = value.replace(/[^A-Za-z0-9_.:/+-]/g, '_').slice(0, 64);
  return token || undefined;
}
