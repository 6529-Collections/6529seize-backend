import { Logger } from '@/logging';
import { waitForRedisReady } from '@/redis';

const logger = Logger.get('ELIGIBILITY_REDIS_RETRY');

/**
 * How long a read waits for the client to reconnect before its one retry.
 * After a frozen Lambda thawed onto a connection Redis had dropped, the
 * client reconnected within 15-25 ms.
 */
export const ELIGIBILITY_REDIS_RECONNECT_WAIT_MS = 500;

/** Why a command never got an answer: the connection, not the command. */
export type DroppedConnection =
  | 'socket_closed'
  | 'offline'
  | 'connection_reset';

/**
 * A command that failed only because the connection was gone: the socket
 * closed under it, the client was still reconnecting (an offline client
 * rejects without sending), or the peer reset the connection. A reply error,
 * a timeout or a client closed on purpose is not one.
 */
export function droppedConnection(error: unknown): DroppedConnection | null {
  if (!(error instanceof Error)) return null;
  // node-redis does not name its errors; match the class as redis-recovery does.
  const kind = error.constructor.name;
  if (kind === 'SocketClosedUnexpectedlyError') return 'socket_closed';
  if (kind === 'ClientOfflineError') return 'offline';
  const code = (error as { code?: unknown }).code;
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'connection_reset';
  return null;
}

function logRetry(
  outcome: 'recovered' | 'failed',
  read: string,
  dropped: DroppedConnection,
  reconnected: boolean
): void {
  logger.warn(
    `[ELIGIBILITY_REDIS_RETRY] ${JSON.stringify({ outcome, read, dropped, reconnected })}`
  );
}

/**
 * Runs a read-only eligibility Redis command, and once more when it failed
 * only because the connection was dropped and the client reconnected within
 * the wait. Any other failure, or a second one, reaches the caller unchanged,
 * which fails closed as before. Only for commands that are safe to repeat.
 */
export async function readEligibilityRedis<T>(
  read: string,
  command: () => Promise<T>
): Promise<T> {
  try {
    return await command();
  } catch (error) {
    const dropped = droppedConnection(error);
    if (!dropped) throw error;
    const reconnected = await waitForRedisReady(
      ELIGIBILITY_REDIS_RECONNECT_WAIT_MS
    );
    if (!reconnected) {
      logRetry('failed', read, dropped, false);
      throw error;
    }
    try {
      const value = await command();
      logRetry('recovered', read, dropped, true);
      return value;
    } catch (retryError) {
      logRetry('failed', read, dropped, true);
      throw retryError;
    }
  }
}
