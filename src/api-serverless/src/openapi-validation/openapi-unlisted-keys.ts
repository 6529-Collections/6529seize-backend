// Lists the keys of a response body that the spec does not list. Log-only:
// it reads a parsed copy of the body, changes nothing and returns key paths,
// never values. The generator bundles this file into the validators'
// `runtime.js`, so it must not import anything.
//
// A key shape says which keys the spec lists at each place in the body:
//
// - `0`: nothing to check there (a scalar, a free object, an untyped value);
// - a string: the named shape in the table (`t`), so recursive components
//   are written once;
// - `{ p, f, i }`: `p` maps each listed property to its shape, `f: 1` marks a
//   free object (additionalProperties true or a schema, or no properties),
//   whose keys are not checked, and `i` is the shape of array items.

export type OpenApiKeyShape =
  | 0
  | string
  | {
      readonly p?: Readonly<Record<string, OpenApiKeyShape>>;
      readonly f?: 1;
      readonly i?: OpenApiKeyShape;
    };

/** One response's key shape (`s`) and its named shapes (`t`). */
export interface OpenApiKeyShapes {
  readonly s: OpenApiKeyShape;
  readonly t: Readonly<Record<string, OpenApiKeyShape>>;
}

/** At most this many paths are returned per response. */
export const MAX_UNLISTED_KEY_PATHS = 10;
/**
 * Keys that are sent, deliberately not documented, and never reported, on
 * any object. `produced_xtdh` and `granted_xtdh` (on `ApiProfileMin` and
 * `ApiIdentity`): a maintainer asked on 10 December 2026 to keep xTDH out of
 * the spec while it is retired. Remove them here when the code stops sending
 * them.
 */
export const KNOWN_UNLISTED_KEYS: ReadonlySet<string> = new Set([
  'produced_xtdh',
  'granted_xtdh'
]);
/** A path `unlistedKeys` returns: identifiers, `*` and `<key>` only. */
export const UNLISTED_KEY_PATH = /^(?:\/(?:[A-Za-z_]\w{0,63}|\*|<key>))+$/;
/** Keys that do not look like this are data, and are written as `<key>`. */
const IDENTIFIER = /^[A-Za-z_]\w{0,63}$/;
const ARRAY_ITEM = '*';
const OTHER_KEY = '<key>';

interface Walk {
  readonly table: OpenApiKeyShapes['t'];
  readonly found: Set<string>;
  /** Segments from the root to the current value. */
  readonly path: string[];
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function keySegment(key: string): string {
  return IDENTIFIER.test(key) ? key : OTHER_KEY;
}

function isFull(walk: Walk): boolean {
  return walk.found.size >= MAX_UNLISTED_KEY_PATHS;
}

function resolve(
  walk: Walk,
  shape: OpenApiKeyShape | undefined
): Exclude<OpenApiKeyShape, string> {
  if (typeof shape !== 'string') return shape ?? 0;
  const named = hasOwn(walk.table, shape) ? walk.table[shape] : 0;
  return typeof named === 'string' ? 0 : named;
}

function report(walk: Walk, key: string): void {
  walk.found.add(`/${[...walk.path, keySegment(key)].join('/')}`);
}

function walkItems(
  walk: Walk,
  items: OpenApiKeyShape,
  value: ReadonlyArray<unknown>
): void {
  walk.path.push(ARRAY_ITEM);
  for (const item of value) {
    walkValue(walk, items, item);
    if (isFull(walk)) break;
  }
  walk.path.pop();
}

function walkObject(
  walk: Walk,
  properties: Readonly<Record<string, OpenApiKeyShape>>,
  free: boolean,
  value: Readonly<Record<string, unknown>>
): void {
  for (const key of Object.keys(value)) {
    if (!hasOwn(properties, key)) {
      if (!free && !KNOWN_UNLISTED_KEYS.has(key)) report(walk, key);
    } else if (properties[key] !== 0) {
      walk.path.push(keySegment(key));
      walkValue(walk, properties[key], value[key]);
      walk.path.pop();
    }
    if (isFull(walk)) return;
  }
}

function walkValue(walk: Walk, shape: OpenApiKeyShape, value: unknown): void {
  const resolved = resolve(walk, shape);
  if (resolved === 0 || typeof value !== 'object' || value === null) return;
  if (Array.isArray(value)) {
    if (resolved.i !== undefined) walkItems(walk, resolved.i, value);
  } else if (resolved.p !== undefined) {
    walkObject(
      walk,
      resolved.p,
      resolved.f === 1,
      value as Readonly<Record<string, unknown>>
    );
  }
}

/**
 * The paths of keys in `value` that its shape does not list, as
 * `/data/*\/new_field`: `*` for array items, `<key>` for a key that is not an
 * identifier. Unlisted keys are not walked into. At most
 * MAX_UNLISTED_KEY_PATHS distinct paths.
 */
export function unlistedKeys(
  shapes: OpenApiKeyShapes,
  value: unknown
): string[] {
  const walk: Walk = { table: shapes.t, found: new Set(), path: [] };
  walkValue(walk, shapes.s, value);
  return Array.from(walk.found);
}
