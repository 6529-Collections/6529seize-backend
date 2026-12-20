import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  CHAIN_ID_INPUT_RULES,
  ChainIdInputKind,
  ChainIdInputRule
} from '@/api/chain-ids/chain-id-inputs.rules';
import {
  chainIdInputRuleMatches,
  compileChainIdInputRule,
  CompiledChainIdInputRule,
  pathSegmentsOf,
  slotKindOf
} from '@/api/chain-ids/chain-id-inputs.middleware';

/**
 * Coverage of `CHAIN_ID_INPUT_RULES` over `openapi.yaml`: every place an
 * operation takes the id of a wave, identity, drop or entry, group or
 * competition (by the heuristic below, the one in
 * plans/chain-ids-in-api.classify.js plus the names it missed) must be in a
 * rule, or excluded below with the reason. A new endpoint that takes such an
 * id fails here until it is covered.
 *
 * It also checks the rules the other way: no rule names a slot the spec
 * doesn't have (a typo there would silently never apply), and no two rules
 * give one slot different kinds.
 */

type Kind = ChainIdInputKind;
type SlotIn = 'path' | 'query' | 'body';

interface Parameter {
  readonly name: string;
  readonly in: string;
  readonly $ref?: string;
}
interface Schema {
  readonly $ref?: string;
  readonly allOf?: Schema[];
  readonly oneOf?: Schema[];
  readonly anyOf?: Schema[];
  readonly items?: Schema;
  readonly properties?: Record<string, Schema>;
}
interface Operation {
  readonly parameters?: Parameter[];
  readonly requestBody?: { content?: Record<string, { schema?: Schema }> };
}
interface Spec {
  readonly paths: Record<
    string,
    Record<string, Operation> & { parameters?: Parameter[] }
  >;
  readonly components: {
    readonly schemas: Record<string, Schema>;
    readonly parameters?: Record<string, Parameter>;
  };
}

/** One place an operation takes an id: `GET /drops query wave_id`. */
interface Slot {
  readonly operation: string;
  readonly specPath: string;
  readonly in: SlotIn;
  readonly name: string;
  readonly kind: Kind;
}

const slotKey = (slot: Pick<Slot, 'operation' | 'in' | 'name'>) =>
  `${slot.operation} ${slot.in} ${slot.name}`;

/**
 * Slots the heuristic finds that are not chain object ids, or that the
 * middleware must not rewrite: `METHOD /path in name`.
 */
const EXCLUDED: readonly { readonly key: string; readonly reason: string }[] = [
  ...['link', 'lookup', 'withdraw'].flatMap((action) => [
    {
      key: `POST /wave-peer/public-associations/${action} body wave_id`,
      reason: 'Exact epoch-bound digest of the selected site Wave.'
    },
    {
      key: `POST /wave-peer/public-associations/${action} body profile_id`,
      reason: 'Exact session profile UUID bound into the consent receipt.'
    }
  ]),
  {
    key: 'GET /identities query handle',
    reason: 'Text a handle contains (a search), not an identity key.'
  },
  {
    key: 'GET /v2/waves/mention-search query handle',
    reason: 'A handle prefix to search for (\\w{3,15}), not an identity key.'
  },
  {
    key: 'GET /v2/waves/{waveId}/mention-search query handle',
    reason: 'A handle prefix to search for (\\w{3,15}), not an identity key.'
  },
  {
    key: 'GET /v2/waves/{waveId}/search-authors query handle',
    reason: 'A handle prefix to search for (\\w{0,15}), not an identity key.'
  },
  {
    key: 'GET /content-moderation/checks query subject_id',
    reason:
      "An opaque subject id matched exactly; its kind depends on subject_type, and a REP category's is the check id."
  }
];

// The heuristic: plans/chain-ids-in-api.classify.js, plus the names marked
// "added", which it missed.
const PATH_KIND: Record<string, Kind> = {
  wave_id: 'wave',
  waveId: 'wave',
  wave: 'wave',
  identity: 'identity',
  identityKey: 'identity',
  identity_key: 'identity',
  raterIdentity: 'identity',
  handle: 'identity',
  profile_id: 'identity',
  dropId: 'drop',
  drop_id: 'drop',
  drop: 'drop',
  group: 'group',
  group_id: 'group',
  competition_id: 'competition',
  entry_id: 'entry'
};
const QUERY_KIND: Record<string, Kind> = {
  wave_id: 'wave',
  group_id: 'group',
  visibility_group_id: 'group',
  drop_id: 'drop',
  drop_ids: 'drop',
  parent_drop_id: 'drop',
  ids: 'drop', // added: GET /drops, GET /v2/drops
  entry_id: 'entry',
  entry_ids: 'entry',
  identity: 'identity',
  author: 'identity',
  author_id: 'identity',
  author_identity: 'identity',
  handle: 'identity',
  profile_id: 'identity',
  rater: 'identity',
  profile: 'identity',
  target: 'identity',
  rater_representative: 'identity',
  subject_id: 'identity',
  booster: 'identity', // added
  from_identity: 'identity', // added
  submitter: 'identity' // added
};
/** `{id}` names a different resource depending on the path prefix. */
const ID_PREFIX: readonly [RegExp, Kind][] = [
  [/^\/(v2\/|v3\/)?waves\/\{id\}/, 'wave'],
  [/^\/og-metadata\/waves\/\{id\}/, 'wave'],
  [/^\/(v2\/)?drops\/\{id\}/, 'drop'],
  [/^\/groups\/\{id\}/, 'group'],
  [/^\/identities\/\{id\}/, 'identity']
];
/** E2EE (MLS) groups are not chain groups. */
const notChain = (kind: Kind, specPath: string) =>
  kind === 'group' && specPath.startsWith('/e2ee');

const BODY_FIELD =
  /(^|\.)(wave_id|wave_ids|parent_wave_id|previous_wave_ids|group_id|[a-z_]+_group_id|drop_id|drop_ids|source_drop_id|profile_id|profile_ids|[a-z_]+_profile_id|member_profile_ids|collaborator_ids|creditor_id|target_id|user_identity|entry_id|entry_ids|competition_id)$/;

/** The kind of a body field the heuristic finds; the plain one is a name. */
function bodyFieldKind(field: string): Kind {
  const name = field.split('.').pop() ?? field;
  if (/wave/.test(name)) return 'wave';
  if (/group/.test(name)) return 'group';
  if (/drop/.test(name)) return 'drop';
  if (/entry/.test(name)) return 'entry';
  if (/competition/.test(name)) return 'competition';
  return 'identity';
}

const refName = (ref: string) => ref.split('/').pop() ?? ref;

const MAX_DEPTH = 8;

/**
 * Every field path of a body schema. A schema used by several fields is
 * expanded under each; `stack` stops one that refers to itself.
 */
function bodyFields(
  spec: Spec,
  schema: Schema | undefined,
  at: string,
  out: Set<string>,
  stack: readonly string[]
) {
  if (!schema) return;
  if (schema.$ref) {
    const name = refName(schema.$ref);
    if (stack.includes(name)) return;
    bodyFields(spec, spec.components.schemas[name], at, out, [...stack, name]);
    return;
  }
  for (const part of [
    ...(schema.allOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.anyOf ?? [])
  ]) {
    bodyFields(spec, part, at, out, stack);
  }
  if (schema.items) bodyFields(spec, schema.items, `${at}[]`, out, stack);
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    const field = at ? `${at}.${key}` : key;
    out.add(field);
    if (field.split('.').length < MAX_DEPTH) {
      bodyFields(spec, value, field, out, stack);
    }
  }
}

interface SpecOperation {
  readonly operation: string;
  readonly specPath: string;
  readonly segments: readonly string[];
  readonly params: readonly Parameter[];
  readonly bodyFields: ReadonlySet<string>;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function readSpec(): Spec {
  return yaml.load(
    readFileSync(path.join(__dirname, '..', '..', 'openapi.yaml'), 'utf8')
  ) as Spec;
}

function operationsOf(spec: Spec): SpecOperation[] {
  const parameter = (p: Parameter) =>
    p.$ref ? spec.components.parameters?.[refName(p.$ref)] : p;
  return Object.entries(spec.paths).flatMap(([specPath, item]) =>
    METHODS.filter((method) => item[method]).map((method) => {
      const op = item[method];
      const fields = new Set<string>();
      if (op.requestBody && !specPath.startsWith('/e2ee')) {
        const content = op.requestBody.content ?? {};
        const schema = (
          content['application/json'] ?? Object.values(content)[0]
        )?.schema;
        bodyFields(spec, schema, '', fields, []);
      }
      return {
        operation: `${method.toUpperCase()} ${specPath}`,
        specPath,
        segments: pathSegmentsOf(specPath),
        params: [...(item.parameters ?? []), ...(op.parameters ?? [])]
          .map(parameter)
          .filter((p): p is Parameter => !!p),
        bodyFields: fields
      };
    })
  );
}

/** The slots the heuristic finds in one operation. */
function heuristicSlots(op: SpecOperation): Slot[] {
  const slots: Slot[] = [];
  const add = (slotIn: SlotIn, name: string, kind: Kind | undefined) => {
    if (kind && !notChain(kind, op.specPath)) {
      slots.push({
        operation: op.operation,
        specPath: op.specPath,
        in: slotIn,
        name,
        kind
      });
    }
  };
  for (const p of op.params) {
    if (p.in === 'path') {
      const kind =
        p.name === 'id'
          ? ID_PREFIX.find(([re]) => re.test(op.specPath))?.[1]
          : PATH_KIND[p.name];
      add('path', p.name, kind);
    } else if (p.in === 'query') {
      add('query', p.name, QUERY_KIND[p.name]);
    }
  }
  for (const field of Array.from(op.bodyFields)) {
    if (BODY_FIELD.test(field)) add('body', field, bodyFieldKind(field));
  }
  return slots;
}

const stripEach = (field: string) =>
  field.endsWith('[]') ? field.slice(0, -2) : field;

/** The kinds the rules give each slot of one operation. */
function ruleSlots(
  op: SpecOperation,
  rules: readonly CompiledChainIdInputRule[]
): Map<string, Set<Kind>> {
  const slots = new Map<string, Set<Kind>>();
  const add = (slotIn: SlotIn, name: string, kind: Kind) => {
    const key = slotKey({ operation: op.operation, in: slotIn, name });
    slots.set(key, (slots.get(key) ?? new Set()).add(kind));
  };
  for (const compiled of rules) {
    if (!chainIdInputRuleMatches(compiled, op.segments, true)) continue;
    compiled.segments.forEach((segment, i) => {
      const kind = slotKindOf(segment);
      const param = /^\{(.+)\}$/.exec(op.segments[i])?.[1];
      if (kind && param) add('path', param, kind);
    });
    for (const [name, kind] of Object.entries(compiled.rule.query ?? {})) {
      add('query', name, kind);
    }
    for (const [field, kind] of Object.entries(compiled.rule.body ?? {})) {
      add('body', stripEach(field), kind);
    }
  }
  return slots;
}

/**
 * Whether a rule sets one of the operation's path parameters to a literal,
 * so that it applies to some values only: the kind of
 * /identity-subscriptions/incoming/{target_type}/{target_id} follows
 * target_type.
 */
function pinsParameter(
  rule: CompiledChainIdInputRule,
  op: SpecOperation
): boolean {
  return rule.segments.some(
    (segment, i) =>
      segment !== '*' &&
      !slotKindOf(segment) &&
      !!op.segments[i]?.startsWith('{')
  );
}

describe('CHAIN_ID_INPUT_RULES coverage of openapi.yaml', () => {
  const operations = operationsOf(readSpec());
  const compile = (rules: readonly ChainIdInputRule[]) =>
    rules.map(compileChainIdInputRule);
  const compiled = compile(CHAIN_ID_INPUT_RULES);
  const excluded = new Map(EXCLUDED.map((it) => [it.key, it.reason]));
  const found = operations.flatMap(heuristicSlots);

  function uncovered(rules: readonly CompiledChainIdInputRule[]): string[] {
    const byOperation = new Map(
      operations.map((op) => [op.operation, ruleSlots(op, rules)])
    );
    return found
      .filter((slot) => !excluded.has(slotKey(slot)))
      .filter(
        (slot) =>
          !byOperation.get(slot.operation)?.get(slotKey(slot))?.has(slot.kind)
      )
      .map((slot) => `${slotKey(slot)} (${slot.kind})`);
  }

  it('finds the slots it is meant to guard', () => {
    // The checklist of 2026-12-10 had 252 parameter slots and 38 bodies.
    expect(found.length).toBeGreaterThan(300);
  });

  it('covers every id slot, or excludes it with a reason', () => {
    expect(uncovered(compiled)).toEqual([]);
  });

  it('fails when a rule is removed', () => {
    for (const removed of [0, 20, CHAIN_ID_INPUT_RULES.length - 1]) {
      const rules = CHAIN_ID_INPUT_RULES.filter((_, i) => i !== removed);
      expect(uncovered(compile(rules)).length).toBeGreaterThan(0);
    }
  });

  it('gives each slot one kind, the one the heuristic gives it', () => {
    const kinds = new Map(found.map((slot) => [slotKey(slot), slot.kind]));
    const conflicts = operations.flatMap((op) =>
      Array.from(
        ruleSlots(
          op,
          compiled.filter((rule) => !pinsParameter(rule, op))
        )
      )
        .filter(
          ([key, ruleKinds]) =>
            ruleKinds.size > 1 ||
            (kinds.has(key) && !ruleKinds.has(kinds.get(key)!))
        )
        .map(([key, ruleKinds]) => `${key}: ${Array.from(ruleKinds)}`)
    );
    expect(conflicts).toEqual([]);
  });

  it('names only slots the spec has', () => {
    const dead = compiled.flatMap((rule) => {
      const matching = operations.filter((op) =>
        chainIdInputRuleMatches(rule, op.segments, true)
      );
      const hasParam = (slotIn: SlotIn, name: string) =>
        matching.some((op) =>
          op.params.some((p) => p.in === slotIn && p.name === name)
        );
      const misses: string[] = [];
      if (!matching.length) misses.push(`${rule.rule.path}: no operation`);
      rule.segments.forEach((segment, i) => {
        if (
          slotKindOf(segment) &&
          !matching.some((op) => op.segments[i]?.startsWith('{'))
        ) {
          misses.push(`${rule.rule.path}: no path parameter at ${segment}`);
        }
      });
      for (const name of Object.keys(rule.rule.query ?? {})) {
        if (!hasParam('query', name)) {
          misses.push(`${rule.rule.path}: no query ${name}`);
        }
      }
      for (const field of Object.keys(rule.rule.body ?? {})) {
        if (!matching.some((op) => op.bodyFields.has(stripEach(field)))) {
          misses.push(`${rule.rule.path}: no body field ${field}`);
        }
      }
      return misses;
    });
    expect(dead).toEqual([]);
  });

  it('excludes only slots the heuristic finds', () => {
    const keys = new Set(found.map(slotKey));
    expect(EXCLUDED.filter((it) => !keys.has(it.key))).toEqual([]);
  });
});
