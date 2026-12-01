import { createHash } from 'node:crypto';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import { OutgoingHttpHeaders } from 'http';
import { Logger } from '../../logging';
import { redisGet, redisSetJson } from '../../redis';
import { Time } from '../../time';
import { CACHE_TIME_MS } from './api-constants';
import { cacheKey } from './api-helpers';

const logger = Logger.get('REQUEST_CACHE');

const REQUEST_CACHE_MARKER = '__requestCache';

export interface CachedResponsePayload {
  [REQUEST_CACHE_MARKER]: true;
  statusCode: number;
  headers: Record<string, string | number | string[]>;
  body: string;
}

export interface RequestCacheOptions {
  ttl?: Time;
  /** The cache key; null skips the cache (no read, no store) for the request. */
  key?: (req: Request) => string | null;
  methods?: string[];
  shouldCacheResponse?: (req: Request, res: Response) => boolean;
  authDependent?: boolean;
}

const DEFAULT_TTL = Time.millis(CACHE_TIME_MS);
const AUTH_CACHE_KEY_SEPARATOR = '__AUTH__';
const ANONYMOUS_CACHE_KEY = 'anonymous';

type CacheRequestHandler = RequestHandler<any, any, any, any, any>;

export function cacheRequest(
  options?: RequestCacheOptions
): CacheRequestHandler {
  const ttl = options?.ttl ?? DEFAULT_TTL;
  const allowedMethods = options?.methods?.map((method) =>
    method.toUpperCase()
  ) ?? ['GET'];
  return async (
    req: Request<any, any, any, any, any>,
    res: Response<any, any>,
    next: NextFunction
  ) => {
    if (!allowedMethods.includes(req.method.toUpperCase())) {
      return next();
    }

    // A custom key that returns null opts the request out of the cache; it
    // never falls back to the raw URL key.
    const baseKey = options?.key ? options.key(req) : cacheKey(req);
    if (!baseKey) {
      return next();
    }
    const key = options?.authDependent
      ? withAuthCacheDependency(baseKey, req)
      : baseKey;

    try {
      const cached = await redisGet<CachedResponsePayload>(key);
      if (isReplayableCacheEntry(cached)) {
        applyCachedHeaders(res, cached.headers);
        res.setHeader('X-Cache', 'HIT');
        res.status(cached.statusCode);
        const body = Buffer.from(cached.body, 'base64');
        // res.send compares the stored ETag with the request's conditional
        // headers and answers 304 itself when they match.
        res.send(body);
        return;
      }
      if (cached) {
        logger.warn('Ignoring cache entry with unexpected shape', {
          path: req.originalUrl
        });
      }
    } catch (error) {
      logger.warn('Failed to read request cache entry', error);
    }

    const maxBodyBytes = getMaxCachedBodyBytes();
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let bodyTooLarge = false;
    const originalWrite = res.write;
    const originalEnd = res.end;

    const keepChunk = (chunk: Buffer) => {
      if (bodyTooLarge) {
        return;
      }
      capturedBytes += chunk.byteLength;
      if (capturedBytes > maxBodyBytes) {
        bodyTooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    };

    const captureChunk = (chunk?: any, encodingArg?: any) => {
      if (chunk === undefined || chunk === null) {
        return;
      }
      const encoding =
        typeof encodingArg === 'string'
          ? (encodingArg as BufferEncoding)
          : undefined;
      if (Buffer.isBuffer(chunk)) {
        keepChunk(chunk);
        return;
      }
      if (chunk instanceof Uint8Array) {
        keepChunk(Buffer.from(chunk));
        return;
      }
      if (typeof chunk === 'string') {
        keepChunk(Buffer.from(chunk, encoding));
      }
    };

    (res as any).write = function patchedWrite(
      ...writeArgs: Parameters<typeof res.write>
    ) {
      const [chunk, encoding] = writeArgs;
      captureChunk(chunk, encoding);
      return originalWrite.apply(res, writeArgs as any);
    };

    (res as any).end = function patchedEnd(
      ...endArgs: Parameters<typeof res.end>
    ) {
      const [chunk, encoding] = endArgs;
      captureChunk(chunk, encoding);
      return originalEnd.apply(res, endArgs as any);
    };

    const restoreOriginalStreamMethods = () => {
      (res as any).write = originalWrite;
      (res as any).end = originalEnd;
    };

    res.on('finish', async () => {
      restoreOriginalStreamMethods();
      const shouldCache =
        res.statusCode !== 304 &&
        (options?.shouldCacheResponse?.(req, res) ??
          isDefaultCacheableStatus(res.statusCode));
      if (!shouldCache) {
        return;
      }
      if (bodyTooLarge) {
        logger.info('Skipping request cache store for an oversized body', {
          path: req.path,
          bytes: capturedBytes
        });
        return;
      }
      try {
        const bufferedBody = Buffer.concat(
          chunks.map(
            (c) => new Uint8Array(c.buffer, c.byteOffset, c.byteLength)
          )
        );
        const headers = sanitizeHeaders(res.getHeaders());
        const payload: CachedResponsePayload = {
          [REQUEST_CACHE_MARKER]: true,
          statusCode: res.statusCode,
          headers,
          body: bufferedBody.toString('base64')
        };
        await redisSetJson(key, payload, ttl);
      } catch (error) {
        logger.warn('Failed to store request cache entry', error);
      }
    });

    res.on('close', restoreOriginalStreamMethods);

    res.setHeader('X-Cache', 'MISS');
    next();
  };
}

export function isRequestCacheEntry(
  value: unknown
): value is CachedResponsePayload {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate[REQUEST_CACHE_MARKER] !== true) {
    return false;
  }
  return (
    typeof candidate.statusCode === 'number' &&
    typeof candidate.body === 'string' &&
    candidate.headers !== null &&
    typeof candidate.headers === 'object'
  );
}

// Per-response headers that must never be stored or replayed: the request
// id belongs to the request being answered, not to the one that filled the
// cache (it would point at another request's server logs).
const PER_RESPONSE_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'x-request-id'
]);

function applyCachedHeaders(
  res: Response,
  headers: Record<string, string | number | string[]>
) {
  Object.entries(headers).forEach(([header, value]) => {
    const headerName = header.toLowerCase();
    if (headerName === 'content-length' || headerName === 'x-request-id') {
      return;
    }
    res.setHeader(header, value as any);
  });
}

function sanitizeHeaders(
  headers: OutgoingHttpHeaders
): Record<string, string | number | string[]> {
  return Object.entries(headers).reduce<
    Record<string, string | number | string[]>
  >((accumulator, [header, value]) => {
    if (value === undefined) {
      return accumulator;
    }
    if (PER_RESPONSE_HEADERS.has(header.toLowerCase())) {
      return accumulator;
    }
    accumulator[header] = value as string | number | string[];
    return accumulator;
  }, {});
}

function withAuthCacheDependency(baseKey: string, req: Request): string {
  const user = req.user as
    | { wallet?: string; role?: string | null }
    | undefined;
  // Authentication must run first: rejected credentials share the anonymous
  // entry, while verified wallets and proxy roles define the response viewer.
  const authKeyPart = user?.wallet
    ? createHash('sha256')
        .update(JSON.stringify([user.wallet.toLowerCase(), user.role ?? null]))
        .digest('hex')
    : ANONYMOUS_CACHE_KEY;
  return `${baseKey}${AUTH_CACHE_KEY_SEPARATOR}${authKeyPart}`;
}

/**
 * Only full 200 responses are stored by default. A 304 carries no body (it
 * answers one caller's conditional request) and other 2xx codes are not
 * shareable representations.
 */
function isDefaultCacheableStatus(statusCode: number) {
  return statusCode === 200;
}

/** Entries written before 304s stopped being stored are treated as a miss. */
function isReplayableCacheEntry(
  value: unknown
): value is CachedResponsePayload {
  return isRequestCacheEntry(value) && value.statusCode !== 304;
}

export const DEFAULT_MAX_CACHED_BODY_BYTES = 1024 * 1024;

/** `REQUEST_CACHE_MAX_BODY_BYTES` overrides the 1 MiB default. */
function getMaxCachedBodyBytes(): number {
  const configured = Number(process.env.REQUEST_CACHE_MAX_BODY_BYTES);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_CACHED_BODY_BYTES;
}
