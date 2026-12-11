import type { ChainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import type { RosterCandidate } from './validator-roster.rule';

/** One state read of the gateway: its record's decoded fields. */
interface StateRecord {
  readonly key?: unknown;
  readonly valueFields?: Record<string, unknown> | null;
}

export type RosterGateway = Pick<ChainGatewayClient, 'getHead' | 'getState'>;

/** Where every read of one run is pinned. */
export interface RosterPin {
  readonly height: number;
  readonly network: string | undefined;
}

/** `RosterScan` (0x0C16): the candidate list and its weight scan. */
export interface RosterScan {
  readonly candidates: number;
  /** The newest day whose weight scan finished. */
  readonly finishedDay: number;
  /** The day being scanned; 0 when no scan runs. */
  readonly scanDay: number;
}

/** `Roster[D]` (0x0C17): the fixed roster of a day. */
export interface RosterRecord {
  readonly accounts: number;
}

/** One of an account's keys: `KeyAuth[keyId]` (0x0C13), as the job reads it. */
export interface KeyAuthRecord {
  /** 1 NAMED, 2 DROPPED, 3 BARRED. */
  readonly status: number;
  /** The day an authorization of the account named it, kept while named. */
  readonly changedDay: number;
}

/** `KeyAuth.status` of a key an applied authorization names. */
export const KEY_NAMED = 1;

const VALIDATOR_AUTH_FAMILY = '0x0c12';
const KEY_AUTH_FAMILY = '0x0c13';
const KEY_AUTH_AT_FAMILY = '0x0c14';
const ROSTER_SCAN_KEY = '0x0c16';
const CANDIDATE_AT_FAMILY = '0x0c15';
const ROSTER_FAMILY = '0x0c17';
const U32_MAX = 0xffffffff;
const U8_MAX = 0xff;
const WORD = /^0x[0-9a-fA-F]{64}$/;
/**
 * The most candidates a run reads: far above the few hundred listed today.
 * A larger count is taken as a bad answer, not read for the whole timeout.
 */
export const MAX_ROSTER_CANDIDATES = 10_000;

function u32Key(family: string, n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > U32_MAX) {
    throw new Error(`Not a u32 state key index: ${n}`);
  }
  return `${family}${n.toString(16).padStart(8, '0')}`;
}

export function candidateAtKey(index: number): string {
  return u32Key(CANDIDATE_AT_FAMILY, index);
}

export function rosterKey(day: number): string {
  return u32Key(ROSTER_FAMILY, day);
}

/** A 32-byte word's 64 hex digits, lowercase, for a state key. */
function wordHex(word: string): string {
  if (!WORD.test(word)) {
    throw new Error(`Not a 32-byte state key word: ${word}`);
  }
  return word.slice(2).toLowerCase();
}

export function validatorAuthKey(account: string): string {
  return `${VALIDATOR_AUTH_FAMILY}${wordHex(account)}`;
}

/** `KeyAuthAt[(account, i)]`: the account word, then `i` as a u8. */
export function keyAuthAtKey(account: string, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > U8_MAX) {
    throw new Error(`Not a u8 state key index: ${index}`);
  }
  return `${KEY_AUTH_AT_FAMILY}${wordHex(account)}${index.toString(16).padStart(2, '0')}`;
}

export function keyAuthKey(keyId: string): string {
  return `${KEY_AUTH_FAMILY}${wordHex(keyId)}`;
}

function field(
  fields: Record<string, unknown>,
  name: string,
  where: string
): unknown {
  if (!(name in fields)) {
    throw new Error(`${where}: no field ${name}`);
  }
  return fields[name];
}

/** A u32/u53 field, given as a number or a decimal string. */
function safeInt(
  fields: Record<string, unknown>,
  name: string,
  where: string
): number {
  const raw = field(fields, name, where);
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${where}: ${name} is not a whole number`);
  }
  return n;
}

/** A u64 field, given as a decimal string or a number. */
function u64(
  fields: Record<string, unknown>,
  name: string,
  where: string
): bigint {
  const raw = field(fields, name, where);
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  throw new Error(`${where}: ${name} is not a whole number`);
}

/** A 32-byte word field, as 0x-prefixed lowercase hex. */
function word(
  fields: Record<string, unknown>,
  name: string,
  where: string
): string {
  const raw = field(fields, name, where);
  if (typeof raw !== 'string' || !WORD.test(raw)) {
    throw new Error(`${where}: ${name} is not a 32-byte word`);
  }
  return raw.toLowerCase();
}

export function parseRosterScan(fields: Record<string, unknown>): RosterScan {
  const where = 'RosterScan';
  return {
    candidates: safeInt(fields, 'candidates', where),
    finishedDay: safeInt(fields, 'finishedDay', where),
    scanDay: safeInt(fields, 'scanDay', where)
  };
}

export function parseCandidate(
  index: number,
  fields: Record<string, unknown>
): RosterCandidate {
  const where = `CandidateAt[${index}]`;
  return {
    account: word(fields, 'account', where),
    weight: u64(fields, 'weight', where),
    keys: safeInt(fields, 'keys', where),
    flags: safeInt(fields, 'flags', where),
    authorizedMs: safeInt(fields, 'authorizedMs', where),
    lastVoteMs: safeInt(fields, 'lastVoteMs', where),
    excludedUntilDay: safeInt(fields, 'excludedUntilDay', where)
  };
}

export function parseRoster(
  day: number,
  fields: Record<string, unknown>
): RosterRecord {
  return { accounts: safeInt(fields, 'accounts', `Roster[${day}]`) };
}

/** `ValidatorAuth.listed`: how many KeyAuthAt entries the account has. */
export function parseListedKeys(
  account: string,
  fields: Record<string, unknown>
): number {
  return safeInt(fields, 'listed', `ValidatorAuth[${account}]`);
}

export function parseKeyAuthAt(
  account: string,
  index: number,
  fields: Record<string, unknown>
): string {
  return word(fields, 'keyId', `KeyAuthAt[${account}, ${index}]`);
}

export function parseKeyAuth(
  keyId: string,
  fields: Record<string, unknown>
): KeyAuthRecord {
  const where = `KeyAuth[${keyId}]`;
  return {
    status: safeInt(fields, 'status', where),
    changedDay: safeInt(fields, 'changedDay', where)
  };
}

/**
 * Reads the roster's records through the chain gateway's state reads, every
 * read of a run at one finalized height (`pin`). A height the gateway no
 * longer holds throws the client's `height_gone`: pin again and start over.
 */
export class ValidatorRosterReader {
  constructor(
    private readonly gateway: RosterGateway,
    private readonly concurrency = 8
  ) {}

  /** The latest finalized height, read afresh. */
  async pin(): Promise<RosterPin> {
    const head = await this.gateway.getHead(true);
    return { height: head.finalizedHeight, network: head.network ?? undefined };
  }

  async readScan(pin: RosterPin): Promise<RosterScan> {
    const fields = await this.readFields(ROSTER_SCAN_KEY, pin);
    // RosterScan reads as all zero when absent (`roster::scan`).
    return fields
      ? parseRosterScan(fields)
      : { candidates: 0, finishedDay: 0, scanDay: 0 };
  }

  async readRoster(day: number, pin: RosterPin): Promise<RosterRecord | null> {
    const fields = await this.readFields(rosterKey(day), pin);
    return fields ? parseRoster(day, fields) : null;
  }

  /** CandidateAt[0 … count − 1], `concurrency` reads at a time. */
  async readCandidates(
    count: number,
    pin: RosterPin
  ): Promise<RosterCandidate[]> {
    if (count > MAX_ROSTER_CANDIDATES) {
      throw new RangeError(
        `RosterScan lists ${count} candidates at height ${pin.height}, more than the ${MAX_ROSTER_CANDIDATES} a run reads`
      );
    }
    const out: RosterCandidate[] = new Array(count);
    await this.inTurns(count, async (index) => {
      const fields = await this.readFields(candidateAtKey(index), pin);
      if (!fields) {
        throw new Error(
          `CandidateAt[${index}] is absent in a list of ${count} at height ${pin.height}`
        );
      }
      out[index] = parseCandidate(index, fields);
    });
    return out;
  }

  /**
   * Each account's named day, `concurrency` accounts at a time: the
   * smallest `changedDay` among the keys its KeyAuthAt list holds with
   * status NAMED. For each such key that is the day an authorization of the
   * account named it; a renewal that names the same key keeps it, and so
   * does a key's move from a wallet to its identity. Null for an account
   * whose list holds no NAMED key. A listed record that is absent throws.
   */
  async readNamedDays(
    accounts: readonly string[],
    pin: RosterPin
  ): Promise<Map<string, number | null>> {
    const days: (number | null)[] = new Array(accounts.length);
    await this.inTurns(accounts.length, async (index) => {
      days[index] = await this.readNamedDay(accounts[index], pin);
    });
    return new Map(accounts.map((account, i) => [account, days[i]]));
  }

  /**
   * ValidatorAuth[account] for `listed`, then KeyAuthAt[(account, i)] and
   * KeyAuth[keyId] for each i below it, one read after another.
   */
  private async readNamedDay(
    account: string,
    pin: RosterPin
  ): Promise<number | null> {
    const auth = await this.readFields(validatorAuthKey(account), pin);
    if (!auth) {
      throw new Error(
        `ValidatorAuth[${account}] is absent at height ${pin.height}`
      );
    }
    const listed = parseListedKeys(account, auth);
    let namedDay: number | null = null;
    for (let i = 0; i < listed; i++) {
      const at = await this.readFields(keyAuthAtKey(account, i), pin);
      if (!at) {
        throw new Error(
          `KeyAuthAt[${account}, ${i}] is absent in a list of ${listed} at height ${pin.height}`
        );
      }
      const keyId = parseKeyAuthAt(account, i, at);
      const fields = await this.readFields(keyAuthKey(keyId), pin);
      if (!fields) {
        throw new Error(
          `KeyAuth[${keyId}] of ${account} is absent at height ${pin.height}`
        );
      }
      const key = parseKeyAuth(keyId, fields);
      if (key.status === KEY_NAMED) {
        namedDay =
          namedDay === null
            ? key.changedDay
            : Math.min(namedDay, key.changedDay);
      }
    }
    return namedDay;
  }

  /** Runs `read(0 … count − 1)`, at most `concurrency` at a time. */
  private async inTurns(
    count: number,
    read: (index: number) => Promise<void>
  ): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < count) {
        await read(next++);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.concurrency, count) }, worker)
    );
  }

  private async readFields(
    key: string,
    pin: RosterPin
  ): Promise<Record<string, unknown> | null> {
    const record = await this.gateway.getState<StateRecord>(key, {
      height: pin.height,
      network: pin.network
    });
    const fields = record?.valueFields;
    if (fields === null || fields === undefined) {
      return null;
    }
    if (typeof fields !== 'object' || Array.isArray(fields)) {
      throw new TypeError(`State ${key}: valueFields is not an object`);
    }
    return fields;
  }
}
