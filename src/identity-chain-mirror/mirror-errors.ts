import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';

/** A thrown value's message. */
export function messageOf(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/**
 * A statement on a table the database doesn't have (ER_NO_SUCH_TABLE);
 * also matches a TypeORM QueryFailedError wrapping the driver error.
 */
export function isMissingTable(error: unknown): boolean {
  const candidates = [error, (error as { driverError?: unknown })?.driverError];
  return candidates.some(
    (candidate) =>
      (candidate as { code?: unknown } | null)?.code === 'ER_NO_SUCH_TABLE'
  );
}

/**
 * A read the port can't answer now, which the follower should try again
 * later: it counts as one attempt at that change, the person's later
 * changes wait, and everyone else's go on. Thrown when a wallet's identity
 * at the change's height is unknown, when the store's bytes don't match
 * their CID, and when an identity's profile id can't be settled yet.
 * Gateway outages throw their own errors.
 */
export class ChainReadRetryLater extends Error {
  readonly retryLater = true;

  /**
   * `gatewayError`: the gateway's answer this was made from (orRetryLater),
   * for a reader that handles the gateway not answering itself.
   */
  constructor(
    message: string,
    readonly reason: string,
    readonly gatewayError?: ChainGatewayError
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'ChainReadRetryLater';
  }
}

/** A write that hit a unique key, as the database said it. */
export interface DuplicateKey {
  readonly code: string;
  readonly message: string;
}

/**
 * The duplicate key a write hit (MySQL ER_DUP_ENTRY, errno 1062), whether
 * the driver's error or one wrapping it (driverError); null for any other
 * error.
 */
export function duplicateKeyOf(error: unknown): DuplicateKey | null {
  const wrapped = (error as { driverError?: unknown } | null)?.driverError;
  for (const it of [error, wrapped]) {
    if (!it || typeof it !== 'object') continue;
    const { code, errno, sqlMessage, message } = it as {
      code?: unknown;
      errno?: unknown;
      sqlMessage?: unknown;
      message?: unknown;
    };
    if (code === 'ER_DUP_ENTRY' || errno === 1062) {
      const text = typeof sqlMessage === 'string' ? sqlMessage : message;
      return {
        code: 'ER_DUP_ENTRY',
        message: typeof text === 'string' ? text : String(text ?? '')
      };
    }
  }
  return null;
}

/** The value and key a duplicate key message names. */
export interface DuplicateEntry {
  readonly value: string;
  readonly table: string;
  readonly index: string;
}

const DUPLICATE_ENTRY =
  /Duplicate entry '([\s\S]*)' for key '([^'.]+)\.([^']+)'/;

/**
 * The value, table and index of MySQL's "Duplicate entry 'v' for key
 * 'table.index'"; null for a message without the table (before MySQL
 * 8.0.19) or any other text.
 */
export function duplicateEntryOf(message: string): DuplicateEntry | null {
  const found = DUPLICATE_ENTRY.exec(message);
  return found ? { value: found[1], table: found[2], index: found[3] } : null;
}

/**
 * A gateway answer another node may give right: this node doesn't hold
 * the data (`not_held`), or its answer can't be read (`bad_answer`).
 */
export function isAnotherNodesToGive(error: unknown): boolean {
  return (
    error instanceof ChainGatewayError &&
    (error.code === 'not_held' || error.code === 'bad_answer')
  );
}

/**
 * `read()`, with an answer another node may give turned into
 * ChainReadRetryLater (the reason is the gateway's code).
 */
export async function orRetryLater<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isAnotherNodesToGive(error)) throw error;
    const gatewayError = error as ChainGatewayError;
    throw new ChainReadRetryLater(
      gatewayError.message,
      String(gatewayError.code),
      gatewayError
    );
  }
}
