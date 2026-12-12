/**
 * The 6529 Network's roster rule as 6529.io reproduces it, ported from the
 * validator (`admits_at`, crates/chain-exec/src/consensus/roster.rs, and
 * `FixAt`, release/0.31.10). A candidate is on the roster of day D when it
 * names keys, has weight, its lease runs at the fix's lease time and it is
 * not excluded from day D. Not reproduced: the seat cap (`maxRosterKeys`),
 * one seat per consolidation cluster and the slices; the job compares its
 * count with the chain's `Roster[D].accounts` instead.
 */

export const DAY_MS = 86_400_000;

/** The rule values the roster fix reads (chain-tx `Rules`, release/0.31.10). */
export interface RosterRuleValues {
  /** How far into day D − 1 the fix of day D runs (22:00 UTC). */
  readonly rosterFixMs: number;
  readonly slotMs: number;
  /** How long a lease runs after `max(authorizedMs, lastVoteMs)`. */
  readonly leaseMs: number;
}

export const ROSTER_RULE_VALUES: RosterRuleValues = {
  rosterFixMs: 79_200_000,
  slotMs: 30_000,
  leaseMs: 7 * DAY_MS
};

/** One `CandidateAt` entry, as the fix reads it. */
export interface RosterCandidate {
  /** 32-byte account word, 0x-prefixed lowercase hex. */
  readonly account: string;
  readonly weight: bigint;
  readonly keys: number;
  readonly flags: number;
  readonly authorizedMs: number;
  readonly lastVoteMs: number;
  readonly excludedUntilDay: number;
}

/** `CandidateAt::ADDRESS`: the account is a wallet's own. */
export const CANDIDATE_ADDRESS_FLAG = 1;

/** When the fix judges: its lease time and the roster day it makes. */
export interface RosterFixAt {
  readonly leaseAtMs: number;
  readonly leaseMs: number;
  readonly rosterDay: number;
}

/** The UTC day number (days since 1970-01-01) of a time. */
export function utcDayOf(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

/** 00:00 UTC of a day number, in milliseconds. */
export function dayStartMs(day: number): number {
  return day * DAY_MS;
}

/**
 * The fix of `rosterDay` as the job judges it. The fix runs at the first
 * epoch of day D − 1 that starts at or after `rosterFixMs`; its lease time is
 * the slot time of the block before the one that runs it (`FixAt`). With a
 * block in the slot before 22:00 that is 21:59:30. A gap there makes the
 * chain's lease time earlier, so a lease ending inside the gap stays on the
 * chain's roster and not on this one; the count check reports it.
 */
export function rosterFixAt(
  rosterDay: number,
  rules: RosterRuleValues = ROSTER_RULE_VALUES
): RosterFixAt {
  return {
    leaseAtMs: dayStartMs(rosterDay - 1) + rules.rosterFixMs - rules.slotMs,
    leaseMs: rules.leaseMs,
    rosterDay
  };
}

/** `lease_ended`: `max(authorizedMs, lastVoteMs) + leaseMs` at or before. */
export function leaseEnded(
  authorizedMs: number,
  lastVoteMs: number,
  leaseAtMs: number,
  leaseMs: number
): boolean {
  return Math.max(authorizedMs, lastVoteMs) + leaseMs <= leaseAtMs;
}

/**
 * `admits_at`: whether the fix at `at` takes the candidate. Listed is given:
 * every `CandidateAt` entry is a listed account.
 */
export function admitsAt(candidate: RosterCandidate, at: RosterFixAt): boolean {
  return (
    candidate.keys > 0 &&
    candidate.weight > BigInt(0) &&
    !leaseEnded(
      candidate.authorizedMs,
      candidate.lastVoteMs,
      at.leaseAtMs,
      at.leaseMs
    ) &&
    candidate.excludedUntilDay < at.rosterDay
  );
}

/**
 * Whether the candidate was listed when the fix ran: authorized at or
 * before its lease time. A later authorization is one the fix never saw (a
 * new candidate, or a renewal this job can't tell from one), so the job
 * leaves it off that day's roster and the count check reports a renewal.
 */
export function listedAtFix(
  candidate: RosterCandidate,
  at: RosterFixAt
): boolean {
  return candidate.authorizedMs <= at.leaseAtMs;
}

const ADDRESS_ACCOUNT = /^0x0{24}([0-9a-f]{40})$/;

/**
 * The wallet an address account is: 12 zero bytes, then the address. Null
 * for an identity's own account, which names no single wallet.
 */
export function walletOfAccount(account: string, flags: number): string | null {
  if ((flags & CANDIDATE_ADDRESS_FLAG) === 0) {
    return null;
  }
  const match = ADDRESS_ACCOUNT.exec(account.toLowerCase());
  return match ? `0x${match[1]}` : null;
}

const WALLET = /^0x[0-9a-f]{40}$/;

/** A wallet's address account: 12 zero bytes, then the address, lowercase. */
export function accountOfWallet(wallet: string): string {
  const lower = wallet.toLowerCase();
  if (!WALLET.test(lower)) {
    throw new Error(`Not a wallet address: ${wallet}`);
  }
  return `0x${'0'.repeat(24)}${lower.slice(2)}`;
}
