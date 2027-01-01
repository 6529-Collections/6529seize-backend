import { NextFunction, Request, Response } from 'express';
import {
  chainIdResolver,
  ChainIdResolver,
  ChainKind
} from '@/chain-ids/chain-id.resolver';
import {
  chainIdOf,
  nativeCompetitionId
} from '@/waves-chain-mirror/waves-chain-mirror.ids';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import { Timer } from '@/time';
import {
  CHAIN_ID_INPUT_RULES,
  ChainIdInputKind,
  ChainIdInputRule
} from '@/api/chain-ids/chain-id-inputs.rules';

type Resolver = Pick<ChainIdResolver, 'toSiteIds' | 'competitionEntryIds'>;

const logger = Logger.get('CHAIN_ID_INPUTS');

/** Methods that only read: no freeze check runs on them. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Each kind but `entry` is one `toSiteIds` call; a drop id is an entry's. */
const RESOLVER_KIND: Record<Exclude<ChainIdInputKind, 'entry'>, ChainKind> = {
  wave: 'wave',
  identity: 'identity',
  drop: 'entry',
  group: 'group',
  competition: 'competition'
};

/** One step of a body field path: a property, or each item of an array. */
interface BodyStep {
  readonly name: string;
  readonly each: boolean;
}

export interface CompiledChainIdInputRule {
  readonly rule: ChainIdInputRule;
  /** Lowercase literals, `*`, or `{kind}`. */
  readonly segments: readonly string[];
  /** Whether the pattern ends in `/**`. */
  readonly rest: boolean;
}

const SLOT = /^\{([a-z]+)\}$/;

/** The kind of a `{kind}` pattern segment; null for a literal or `*`. */
export function slotKindOf(segment: string): ChainIdInputKind | null {
  const match = SLOT.exec(segment);
  return match ? (match[1] as ChainIdInputKind) : null;
}

/** A path's segments, without the leading `/` and a trailing one. */
export function pathSegmentsOf(path: string): string[] {
  const segments = path.split('/').slice(1);
  if (segments[segments.length - 1] === '') segments.pop();
  return segments;
}

export function compileChainIdInputRule(
  rule: ChainIdInputRule
): CompiledChainIdInputRule {
  const segments = pathSegmentsOf(rule.path);
  const rest = segments[segments.length - 1] === '**';
  if (rest) segments.pop();
  return {
    rule,
    segments: segments.map((it) =>
      it === '*' || SLOT.test(it) ? it : it.toLowerCase()
    ),
    rest
  };
}

/**
 * Whether a rule's path matches. With `template`, `segments` are an
 * `openapi.yaml` path's, and a `{param}` there matches any pattern segment.
 */
export function chainIdInputRuleMatches(
  { segments: pattern, rest }: CompiledChainIdInputRule,
  segments: readonly string[],
  template = false
): boolean {
  if (
    rest ? segments.length < pattern.length : segments.length !== pattern.length
  ) {
    return false;
  }
  return pattern.every((expected, i) => {
    const actual = segments[i];
    if (!actual) return false;
    if (expected === '*' || SLOT.test(expected)) return true;
    if (template && actual.startsWith('{')) return true;
    return expected === actual.toLowerCase();
  });
}

function bodySteps(field: string): BodyStep[] {
  return field
    .split('.')
    .map((part) =>
      part.endsWith('[]')
        ? { name: part.slice(0, -2), each: true }
        : { name: part, each: false }
    );
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Visit = (value: string) => string;

/** Rewrites the strings at a body field path in place. */
function visitBody(node: unknown, steps: readonly BodyStep[], visit: Visit) {
  if (!isRecord(node) || !steps.length) return;
  const [{ name, each }, ...rest] = steps;
  if (!hasOwn(node, name)) return;
  const value = node[name];
  if (each) {
    if (!Array.isArray(value)) return;
    value.forEach((item, i) => {
      if (rest.length) visitBody(item, rest, visit);
      else if (typeof item === 'string') {
        const next = visit(item);
        if (next !== item) value[i] = next;
      }
    });
  } else if (rest.length) {
    visitBody(value, rest, visit);
  } else if (typeof value === 'string') {
    const next = visit(value);
    if (next !== value) node[name] = next;
  }
}

/** A query value: one id, a comma-separated list, or a repeated parameter. */
function visitQueryValue(value: unknown, visit: Visit): unknown {
  const list = (text: string) =>
    text.includes(',') ? text.split(',').map(visit).join(',') : visit(text);
  if (typeof value === 'string') return list(value);
  if (Array.isArray(value)) {
    return value.map((it) => (typeof it === 'string' ? list(it) : it));
  }
  return value;
}

function sameQueryValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((it, i) => it === b[i]);
  }
  return a === b;
}

/** What the matching rules take, merged. */
interface RequestSlots {
  readonly path: Map<number, ChainIdInputKind>;
  readonly query: Map<string, ChainIdInputKind>;
  readonly body: Map<string, ChainIdInputKind>;
}

function slotsOf(
  rules: readonly CompiledChainIdInputRule[],
  segments: readonly string[]
): RequestSlots | null {
  const slots: RequestSlots = {
    path: new Map(),
    query: new Map(),
    body: new Map()
  };
  let matched = false;
  for (const compiled of rules) {
    if (!chainIdInputRuleMatches(compiled, segments)) continue;
    matched = true;
    compiled.segments.forEach((segment, i) => {
      const kind = slotKindOf(segment);
      if (kind) slots.path.set(i, kind);
    });
    for (const [name, kind] of Object.entries(compiled.rule.query ?? {})) {
      slots.query.set(name, kind);
    }
    for (const [field, kind] of Object.entries(compiled.rule.body ?? {})) {
      slots.body.set(field, kind);
    }
  }
  return matched ? slots : null;
}

/** Calls `visit(kind, value)` on every value in a slot, keeping its result. */
function visitRequest(
  req: Request,
  rawPath: string[],
  slots: RequestSlots,
  visit: (kind: ChainIdInputKind, value: string) => string
) {
  for (const [i, kind] of Array.from(slots.path)) {
    const segment = rawPath[i + 1];
    if (segment) rawPath[i + 1] = visit(kind, segment);
  }
  const query = req.query as Record<string, unknown> | undefined;
  if (query) {
    for (const [name, kind] of Array.from(slots.query)) {
      if (!hasOwn(query, name)) continue;
      const value = query[name];
      const next = visitQueryValue(value, (it) => visit(kind, it));
      if (!sameQueryValue(next, value)) query[name] = next;
    }
  }
  for (const [field, kind] of Array.from(slots.body)) {
    visitBody(req.body, bodySteps(field), (it) => visit(kind, it));
  }
}

/** The chain ids in the request's slots, by kind. */
function collectChainIds(
  req: Request,
  rawPath: string[],
  slots: RequestSlots
): Map<ChainIdInputKind, Set<string>> {
  const found = new Map<ChainIdInputKind, Set<string>>();
  visitRequest(req, [...rawPath], slots, (kind, value) => {
    const id = chainIdOf(value);
    if (id) {
      const ids = found.get(kind) ?? new Set<string>();
      ids.add(id);
      found.set(kind, ids);
    }
    return value;
  });
  return found;
}

type Translations = Map<ChainIdInputKind, Map<string, string>>;

/**
 * 6529.io's ids of the chain ids found, by kind: one query per kind, then
 * one for the competition entries, which need the competition's id.
 * A competition chain id the tables don't know is a decision made on the
 * chain, stored under its UUIDv5.
 */
async function translationsOf(
  found: Map<ChainIdInputKind, Set<string>>,
  competitionSegment: string | null,
  resolver: Resolver,
  ctx: RequestContext
): Promise<Translations> {
  const translations: Translations = new Map();
  await Promise.all(
    Array.from(found)
      .filter(([kind]) => kind !== 'entry')
      .map(async ([kind, ids]) => {
        const chainIds = Array.from(ids);
        const siteIds = await resolver.toSiteIds(
          RESOLVER_KIND[kind as Exclude<ChainIdInputKind, 'entry'>],
          chainIds,
          ctx
        );
        if (kind === 'competition') {
          for (const id of chainIds) {
            if (!siteIds.has(id)) siteIds.set(id, nativeCompetitionId(id));
          }
        }
        translations.set(kind, siteIds);
      })
  );
  const entryIds = found.get('entry');
  if (entryIds?.size && competitionSegment) {
    const competitionId =
      translations
        .get('competition')
        ?.get(chainIdOf(competitionSegment) ?? '') ?? competitionSegment;
    translations.set(
      'entry',
      await resolver.competitionEntryIds(
        competitionId,
        Array.from(entryIds),
        ctx
      )
    );
  }
  return translations;
}

/**
 * What a read can still use when the lookup fails: a decision made on the
 * chain is stored under the UUIDv5 of its chain id, which needs no lookup.
 * Every other chain id stays as sent.
 */
function translationsWithoutLookup(
  found: Map<ChainIdInputKind, Set<string>>
): Translations {
  const translations: Translations = new Map();
  const competitionIds = found.get('competition');
  if (competitionIds?.size) {
    translations.set(
      'competition',
      new Map(
        Array.from(competitionIds, (id): [string, string] => [
          id,
          nativeCompetitionId(id)
        ])
      )
    );
  }
  return translations;
}

function competitionSegmentOf(
  rawPath: readonly string[],
  slots: RequestSlots
): string | null {
  for (const [i, kind] of Array.from(slots.path)) {
    if (kind === 'competition') return rawPath[i + 1] ?? null;
  }
  return null;
}

/**
 * Lets the API take a chain object's chain id (`0x` + 64 hex digits)
 * wherever it takes that object's 6529.io id: waves, identities, drops and
 * entries, groups and competitions, in the path, the query and the JSON
 * body (`CHAIN_ID_INPUT_RULES`). Each chain id the tables know is replaced
 * with the 6529.io id before the routes and the freeze middleware read the
 * request, so they work on 6529.io ids only; an identity's becomes its
 * profile id. A chain id the tables don't know stays as it is: a wave, drop
 * or group made on the chain is stored under its chain id. Anything that
 * isn't a chain id (a 0x-40 wallet, a UUID, a handle) is never touched.
 *
 * It rewrites `req.url` (the path), `req.query` (Express parsed it already)
 * and `req.body` in place, and leaves `req.originalUrl` as sent. A signed
 * request is checked after this, against 6529.io ids: clients sign those.
 *
 * When the lookup fails, a write fails with the error, so a chain id can't
 * slip past the freeze checks. A read goes on with the ids as sent, which
 * still finds an object made on the chain, except that a competition's
 * chain id becomes the UUIDv5 a decision made on the chain is stored under.
 *
 * Mount it on the API router before the freeze middleware.
 */
export function chainIdInputs(
  resolver: Resolver = chainIdResolver,
  rules: readonly ChainIdInputRule[] = CHAIN_ID_INPUT_RULES
) {
  const compiled = rules.map(compileChainIdInputRule);
  return async (req: Request, _res: Response, next: NextFunction) => {
    const queryAt = req.url.indexOf('?');
    const pathPart = queryAt === -1 ? req.url : req.url.slice(0, queryAt);
    const rawPath = pathPart.split('/');
    const slots = slotsOf(compiled, pathSegmentsOf(pathPart));
    if (!slots) {
      next();
      return;
    }
    const found = collectChainIds(req, rawPath, slots);
    if (!found.size) {
      next();
      return;
    }
    const timer = Timer.getFromRequest(req);
    timer?.start('chainIdInputs');
    let translations: Translations;
    try {
      translations = await translationsOf(
        found,
        competitionSegmentOf(rawPath, slots),
        resolver,
        { timer }
      );
    } catch (error) {
      if (!READ_METHODS.has(req.method)) {
        next(error);
        return;
      }
      logger.warn(
        `[LOOKUP FAILED] [READING WITHOUT THE LOOKUP] ${String(error)}`
      );
      translations = translationsWithoutLookup(found);
    } finally {
      timer?.stop('chainIdInputs');
    }
    visitRequest(req, rawPath, slots, (kind, value) => {
      const id = chainIdOf(value);
      return (id && translations.get(kind)?.get(id)) || value;
    });
    req.url = rawPath.join('/') + req.url.slice(pathPart.length);
    next();
  };
}
