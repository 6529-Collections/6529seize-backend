import { createHash, timingSafeEqual } from 'node:crypto';
import {
  GetSecretValueCommand,
  SecretsManagerClient
} from '@aws-sdk/client-secrets-manager';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { APIGatewayEvent } from 'aws-lambda';
import { clientFamilyOf } from '@/api/auth/client-family';
import { Logger } from '@/logging';
import { metricEnvironment } from '@/metric-environment';

/**
 * Origin verification for WebSocket handshakes.
 *
 * The public WebSocket hostname is served by a CloudFront distribution: its
 * web ACL applies the edge rules (sanctions blocks) and its TLS offers hybrid
 * post-quantum key exchange. The API's execute-api endpoint has to stay
 * enabled for the @connections calls, so a client could open a socket there
 * directly and skip both. The distribution adds a secret header to every
 * origin request, and `$connect` compares it with the values in a Secrets
 * Manager secret (in the function's own region):
 *
 *   {"mode": "report", "header": "<value>", "also_accept": ["<value>"]}
 *
 * - `mode`: `off` (no check), `report` (count and log, allow everything) or
 *   `enforce` (refuse a handshake without an accepted value).
 * - `header`: the value the distribution sends.
 * - `also_accept`: further accepted values, used while the value rotates.
 *
 * No secret means `off`, so this code changes nothing until the secret
 * exists. A container reads the secret again at most every five minutes;
 * once it holds a policy, it rereads in the background and decides each
 * handshake with the policy it holds. When a read fails, the container
 * keeps the policy it last read, and a container that never read one lets
 * handshakes through and logs an error. A deleted secret stays unreadable
 * through its recovery window, so containers keep their last policy: roll
 * back by changing `mode`, not by deleting the secret. Values are compared
 * as SHA-256 digests and are never logged.
 */

/** Header name the distribution sends (lowercase; matched case-insensitively). */
export const WS_ORIGIN_VERIFY_HEADER = 'x-6529-origin-verify';
/** Secret read when WS_ORIGIN_VERIFY_SECRET_ID is not set. */
export const WS_ORIGIN_VERIFY_DEFAULT_SECRET_ID = 'ws-origin-verify';
/** Shortest value accepted; a shorter one makes the secret invalid. */
export const WS_ORIGIN_VERIFY_MIN_VALUE_LENGTH = 32;

const REFRESH_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const MAX_HEADER_VALUES = 8;
const CLOUDFRONT_REQUEST_ID_HEADER = 'x-amz-cf-id';

export type WsOriginMode = 'off' | 'report' | 'enforce';
export type WsOriginOutcome = 'verified' | 'missing' | 'mismatch';
export type WsOriginPath = 'cloudfront' | 'direct';
export type WsOriginDecision = 'allow' | 'refuse';

export interface WsOriginPolicy {
  readonly mode: WsOriginMode;
  /** SHA-256 digests of the accepted values. */
  readonly digests: readonly Buffer[];
}

export type WsOriginSecretRead =
  | { readonly kind: 'found'; readonly text: string }
  | { readonly kind: 'absent' };

export interface WsOriginCheckRecord {
  /** `unknown` when no policy could be read yet. */
  readonly mode: Exclude<WsOriginMode, 'off'> | 'unknown';
  /** `unchecked` when no policy could be read yet. */
  readonly outcome: WsOriginOutcome | 'unchecked';
  readonly path: WsOriginPath;
}

export interface WsOriginVerifierDeps {
  /** Secret to read, or null when verification is not configured. */
  readonly secretId: () => string | null;
  readonly readSecret: (secretId: string) => Promise<WsOriginSecretRead>;
  readonly now: () => number;
  readonly record: (record: WsOriginCheckRecord) => void;
  readonly logger: Pick<Logger, 'info' | 'error'>;
}

type HandshakeEvent = Pick<
  APIGatewayEvent,
  'headers' | 'multiValueHeaders' | 'requestContext'
>;

const OFF: WsOriginPolicy = { mode: 'off', digests: [] };
const MODES: readonly WsOriginMode[] = ['off', 'report', 'enforce'];

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function isAcceptableValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= WS_ORIGIN_VERIFY_MIN_VALUE_LENGTH
  );
}

function alsoAcceptedValues(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  return values.every(isAcceptableValue) ? values : null;
}

/**
 * The policy in a secret's text, or null when the text is not a valid
 * policy. The text is never quoted in a message: it holds the values.
 */
export function parseWsOriginPolicy(text: string): WsOriginPolicy | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const mode = Reflect.get(parsed, 'mode') as unknown;
  if (!MODES.includes(mode as WsOriginMode)) return null;
  if (mode === 'off') return OFF;
  const header = Reflect.get(parsed, 'header') as unknown;
  const also = alsoAcceptedValues(Reflect.get(parsed, 'also_accept'));
  if (!isAcceptableValue(header) || also === null) return null;
  return {
    mode: mode as WsOriginMode,
    digests: [header, ...also].map(digest)
  };
}

function headerValues(event: HandshakeEvent, name: string): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(event.multiValueHeaders ?? {})) {
    if (key.toLowerCase() === name && Array.isArray(value)) {
      values.push(...value.filter((v): v is string => typeof v === 'string'));
    }
  }
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === name && typeof value === 'string') {
      values.push(value);
    }
  }
  return values;
}

/** Whether the handshake carries one of the policy's accepted values. */
export function wsOriginOutcome(
  event: HandshakeEvent,
  digests: readonly Buffer[]
): WsOriginOutcome {
  const values = headerValues(event, WS_ORIGIN_VERIFY_HEADER).slice(
    0,
    MAX_HEADER_VALUES
  );
  if (!values.length) return 'missing';
  const matches = values.some((value) => {
    const candidate = digest(value);
    return digests.some((accepted) => timingSafeEqual(candidate, accepted));
  });
  return matches ? 'verified' : 'mismatch';
}

/**
 * `cloudfront` when the handshake carries CloudFront's request id. A client
 * can send that header too, so this is a diagnostic label for logs and
 * metrics only, never a reason to allow a handshake.
 */
export function wsOriginPath(event: HandshakeEvent): WsOriginPath {
  return headerValues(event, CLOUDFRONT_REQUEST_ID_HEADER).length
    ? 'cloudfront'
    : 'direct';
}

function errorName(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error) {
    return String((error as { name?: unknown }).name ?? 'Error');
  }
  return 'Error';
}

export class WsOriginVerifier {
  private policy: WsOriginPolicy | null = null;
  private policyState: string | null = null;
  private nextReadAt = 0;
  private reading: Promise<void> | null = null;

  constructor(private readonly deps: WsOriginVerifierDeps) {}

  /** Decides a `$connect` handshake. Never throws. */
  async check(event: HandshakeEvent): Promise<WsOriginDecision> {
    const policy = await this.currentPolicy();
    if (policy?.mode === 'off') return 'allow';
    const path = wsOriginPath(event);
    if (!policy) {
      this.deps.record({ mode: 'unknown', outcome: 'unchecked', path });
      return 'allow';
    }
    const mode = policy.mode === 'enforce' ? 'enforce' : 'report';
    const outcome = wsOriginOutcome(event, policy.digests);
    this.deps.record({ mode, outcome, path });
    if (outcome === 'verified') return 'allow';
    const decision: WsOriginDecision = mode === 'enforce' ? 'refuse' : 'allow';
    const client = clientFamilyOf(headerValues(event, 'user-agent')[0] ?? null);
    this.deps.logger.info(
      `[WS_ORIGIN] ${outcome} origin header on $connect (${path}, client ${client}); ${
        decision === 'refuse' ? 'refused' : 'allowed'
      } in ${mode} mode. Connection ${
        event.requestContext?.connectionId ?? 'n/a'
      }, request ${event.requestContext?.requestId ?? 'n/a'}`
    );
    return decision;
  }

  private async currentPolicy(): Promise<WsOriginPolicy | null> {
    const secretId = this.deps.secretId();
    if (!secretId) return OFF;
    if (this.deps.now() >= this.nextReadAt) {
      this.reading ??= this.read(secretId).finally(() => {
        this.reading = null;
      });
      // With a policy in hand the reread runs in the background, so a slow
      // Secrets Manager call never holds a handshake.
      if (!this.policy) await this.reading;
    }
    return this.policy;
  }

  private async read(secretId: string): Promise<void> {
    let read: WsOriginSecretRead;
    try {
      read = await this.deps.readSecret(secretId);
    } catch (error) {
      this.problem(`could not be read (${errorName(error)})`);
      return;
    }
    if (read.kind === 'absent') {
      this.use(OFF, 'off (no secret)');
      return;
    }
    const policy = parseWsOriginPolicy(read.text);
    if (!policy) {
      this.problem('is not a valid policy');
      return;
    }
    const count = policy.digests.length;
    this.use(
      policy,
      policy.mode === 'off'
        ? 'off'
        : `${policy.mode} (${count} accepted value${count === 1 ? '' : 's'})`
    );
  }

  private use(policy: WsOriginPolicy, state: string): void {
    this.policy = policy;
    this.nextReadAt = this.deps.now() + REFRESH_MS;
    if (state !== this.policyState) {
      this.policyState = state;
      this.deps.logger.info(`[WS_ORIGIN] Policy: ${state}`);
    }
  }

  private problem(what: string): void {
    this.nextReadAt = this.deps.now() + RETRY_MS;
    this.deps.logger.error(
      `[WS_ORIGIN] The origin verification secret ${what}; ${
        this.policy
          ? 'keeping the policy read before'
          : 'handshakes stay unchecked until it can be read'
      }`
    );
  }
}

/**
 * WS_ORIGIN_VERIFY_SECRET_ID when set (empty turns verification off), else
 * the default secret inside Lambda and nothing outside it.
 */
export function wsOriginSecretId(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const configured = env.WS_ORIGIN_VERIFY_SECRET_ID;
  if (configured !== undefined) return configured.trim() || null;
  return env.AWS_LAMBDA_FUNCTION_NAME
    ? WS_ORIGIN_VERIFY_DEFAULT_SECRET_ID
    : null;
}

let secretsClient: SecretsManagerClient | null = null;

function defaultSecretsClient(): SecretsManagerClient {
  secretsClient ??= new SecretsManagerClient({
    region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION,
    maxAttempts: 2,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 2_000,
      socketTimeout: 2_000
    })
  });
  return secretsClient;
}

/**
 * The secret's current text. Only a secret that does not exist is `absent`;
 * every other failure, such as a secret scheduled for deletion or a denied
 * read, is thrown, so the verifier keeps the policy it holds.
 */
export async function readOriginSecret(
  secretId: string,
  client: Pick<SecretsManagerClient, 'send'> = defaultSecretsClient()
): Promise<WsOriginSecretRead> {
  try {
    const answer = await client.send(
      new GetSecretValueCommand({ SecretId: secretId })
    );
    if (typeof answer.SecretString !== 'string') {
      throw new TypeError('The secret has no text value');
    }
    return { kind: 'found', text: answer.SecretString };
  } catch (error) {
    if (errorName(error) === 'ResourceNotFoundException') {
      return { kind: 'absent' };
    }
    throw error;
  }
}

/** One EMF record in `6529/WebSocketConnections` per checked handshake. */
function recordOriginCheck(record: WsOriginCheckRecord): void {
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME) return;
  try {
    process.stdout.write(
      `${JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: '6529/WebSocketConnections',
              Dimensions: [['Environment', 'Mode', 'Outcome', 'Path']],
              Metrics: [{ Name: 'OriginChecks', Unit: 'Count' }]
            }
          ]
        },
        Environment: metricEnvironment(),
        Mode: record.mode,
        Outcome: record.outcome,
        Path: record.path,
        OriginChecks: 1
      })}\n`
    );
  } catch {
    /* Telemetry must not affect connection handling. */
  }
}

export const wsOriginVerifier = new WsOriginVerifier({
  secretId: () => wsOriginSecretId(),
  readSecret: (secretId) => readOriginSecret(secretId),
  now: () => Date.now(),
  record: recordOriginCheck,
  logger: Logger.get('WS_ORIGIN')
});
