import { NextFunction, Request, Response } from 'express';
import { IDENTITY_SOURCE_HEADER } from '@/api/api-constants';
import {
  ApiRequestCaller,
  apiRouteLabel,
  recordApiRequest,
  writesApiRequestRecords
} from '@/api/api-request-metrics';
import { getIp, getWafCountry } from '@/api/policies/policies';
import { isCmsAgentRequest } from '@/api/profile-cms/profile-cms-agent.http';
import { ids } from '@/ids';
import { Logger } from '@/logging';
import { loggerContext, LoggerContextValue } from '@/logger-context';
import {
  emptyRequestSqlTotals,
  formatRequestSqlTotals
} from '@/db/sql-operation-timing';
import { numbers } from '@/numbers';
import { Time, Timer } from '@/time';

const requestLogger = Logger.get('API_REQUEST');

export const REQUEST_ID_HEADER = 'X-Request-Id';

export interface RequestLogOptions {
  /**
   * Whether the request carries a valid access token, whether or not its
   * route requires one. Asked once per request, after the response has
   * closed, and only where the request record is written.
   */
  readonly isAuthenticated: (request: Request) => boolean;
}

type ApiGatewayRequest = Request & {
  readonly apiGateway?: {
    readonly context?: { readonly awsRequestId?: string } | null;
  } | null;
};

/**
 * The Lambda request id when running behind API Gateway (it also appears in
 * the Lambda's own START/END log lines), otherwise a fresh short id. It is a
 * random server-side value and carries no user identifier.
 */
export function resolveRequestId(request: Request): string {
  return (
    (request as ApiGatewayRequest).apiGateway?.context?.awsRequestId ||
    ids.uniqueShortId()
  );
}

function isPrivateArchiveRequest(path: string): boolean {
  return (
    path.startsWith('/api/artwork-documentation') || isCmsAgentRequest(path)
  );
}

/**
 * Paths whose query strings are never written to the request log: private
 * archive and CMS agent routes, and the telemetry collector (`/api/e`).
 */
function shouldLogPathOnly(path: string): boolean {
  return (
    isPrivateArchiveRequest(path) ||
    path === '/api/e' ||
    path.startsWith('/api/e/')
  );
}

function getSlowRequestThreshold() {
  const slowRequestThresholdEnv = numbers.parseIntOrNull(
    process.env.SLOW_API_REQUEST_THRESHOLD
  );
  return slowRequestThresholdEnv
    ? Time.millis(slowRequestThresholdEnv)
    : Time.seconds(1);
}

/**
 * The caller's network data for the request record: the source address the
 * rate limiter uses (`getIp`: API Gateway's source IP or the socket peer,
 * never X-Forwarded-For), the User-Agent, Origin and Referer headers, and
 * the country the WAF adds (`getWafCountry`). The record cleans, redacts and
 * caps each value.
 */
export function requestCallerOf(request: Request): ApiRequestCaller {
  return {
    ip: getIp(request),
    userAgent: request.headers['user-agent'],
    origin: request.headers.origin,
    referer: request.headers.referer,
    country: getWafCountry(request) ?? undefined
  };
}

/**
 * Writes the request record (see api-request-metrics). Reads the request id
 * and SQL totals from the request's own logger context, never its JWT
 * subject: the record carries no wallet or account identifier, only the
 * caller's network data. Never throws: a failure here must not reach the
 * response or the Lambda.
 */
function writeRequestRecord(
  request: Request,
  response: Response,
  {
    method,
    path,
    timer,
    context,
    isAuthenticated
  }: {
    readonly method: string;
    readonly path: string;
    readonly timer: Timer;
    readonly context: LoggerContextValue;
    readonly isAuthenticated: RequestLogOptions['isAuthenticated'];
  }
) {
  try {
    const took = timer.getTotalTimePassed();
    const slow = took.gt(getSlowRequestThreshold());
    const { statusCode } = response;
    recordApiRequest({
      route: apiRouteLabel({
        route: request.route,
        method,
        status: statusCode
      }),
      latencyMs: took.toMillis(),
      method,
      path,
      status: statusCode,
      authenticated: isAuthenticated(request),
      slow,
      sql: context.sql ?? emptyRequestSqlTotals(),
      requestId: context.requestId,
      timings: slow ? timer.getReport() : undefined,
      caller: requestCallerOf(request)
    });
  } catch {
    // The record never changes or delays the response.
  }
}

/**
 * Gives every request an id, returns it as `X-Request-Id` on every response
 * and runs the request inside a logger context, so every server log line for
 * the request carries the same id. A user-sent diagnostics bundle can then be
 * matched to server logs without adding a wallet or account identifier to
 * the logs.
 *
 * When the response closes, the request is logged: on Lambda as one
 * structured request record (api-request-metrics), which also holds the
 * caller's network data, elsewhere as the `API_REQUEST` text line.
 */
export function requestLogMiddleware({ isAuthenticated }: RequestLogOptions) {
  return (request: Request, response: Response, next: NextFunction) => {
    const requestId = resolveRequestId(request);
    response.setHeader(REQUEST_ID_HEADER, requestId);
    if (isPrivateArchiveRequest(request.path)) {
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('X-Robots-Tag', 'noindex, nofollow');
      response.setHeader('X-Content-Type-Options', 'nosniff');
    }
    const context: LoggerContextValue = {
      requestId,
      sql: emptyRequestSqlTotals()
    };
    loggerContext.run(context, () => {
      const { method } = request;
      const url = shouldLogPathOnly(request.path)
        ? request.path
        : request.originalUrl;
      const uqKey = `${method} ${url}`;
      const timer = new Timer(uqKey);
      (request as any).timer = timer;
      response.on('close', () => {
        if (writesApiRequestRecords()) {
          writeRequestRecord(request, response, {
            method,
            path: url,
            timer,
            context,
            isAuthenticated
          });
          return;
        }
        const { statusCode } = response;
        const tookMs = timer.getTotalTimePassed().toMillis();
        // Pool wait vs. execution of this request's SQL. Statements on a
        // transaction's connection add execution time but no pool wait.
        const sql = context.sql
          ? ` ${formatRequestSqlTotals(context.sql)}`
          : '';
        if (timer.getTotalTimePassed().gt(getSlowRequestThreshold())) {
          requestLogger.warn(
            `[METHOD ${method}] [PATH ${url}] [RESPONSE_STATUS ${statusCode}] [TOOK_MS ${tookMs}]${sql} [${timer.getReport()}]`
          );
        } else {
          requestLogger.info(
            `[METHOD ${method}] [PATH ${url}] [RESPONSE_STATUS ${statusCode}] [TOOK_MS ${tookMs}]${sql}`
          );
        }
      });
      next();
    });
  };
}

/**
 * `X-6529-Identity-Source: mirror` on a response that used an identity
 * lookup answered from the identity mirror's tables because the chain
 * gateway couldn't answer (ChainIdentityReads). Mounted right after
 * requestLogMiddleware, inside its logger context: it takes the request's
 * context here and reads it just before the headers go out (res.writeHead
 * wrapped, as the on-headers package does), when the lookups have run.
 */
export function identitySourceHeaderMiddleware() {
  return (_request: Request, response: Response, next: NextFunction) => {
    const context = loggerContext.get();
    if (context) {
      const writeHead = response.writeHead;
      response.writeHead = function (
        this: Response,
        ...args: Parameters<Response['writeHead']>
      ) {
        if (context.identitySource === 'mirror' && !this.headersSent) {
          this.setHeader(IDENTITY_SOURCE_HEADER, 'mirror');
        }
        if (context.waveDisplay && !this.headersSent && this.statusCode < 400) {
          if (!this.hasHeader('X-6529-Display')) {
            this.setHeader('X-6529-Display', context.waveDisplay);
          }
          this.append('Access-Control-Expose-Headers', 'X-6529-Display');
          if (
            context.voteStamp &&
            context.waveDisplay === 'completed' &&
            this.getHeader('X-6529-Display') === 'completed' &&
            this.statusCode === 200
          ) {
            this.setHeader('X-6529-Vote-Stamp', context.voteStamp);
            this.append('Access-Control-Expose-Headers', 'X-6529-Vote-Stamp');
          }
          if (this.hasHeader('X-6529-Leaderboard-Order')) {
            this.append(
              'Access-Control-Expose-Headers',
              'X-6529-Leaderboard-Order'
            );
          }
        }
        return writeHead.apply(this, args);
      } as Response['writeHead'];
    }
    next();
  };
}
