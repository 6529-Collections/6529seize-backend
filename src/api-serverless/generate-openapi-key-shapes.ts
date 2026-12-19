import type {
  OpenApiKeyShape,
  OpenApiKeyShapes
} from './src/openapi-validation/openapi-unlisted-keys';

// Builds the key shape of a response schema: which keys the spec lists at
// each place in the body, for `unlistedKeys` in the validators' runtime. It
// reads converted (draft-07) schemas, whose refs are `spec#/definitions/X`.
//
// - An object with `properties` lists them; `additionalProperties` true or a
//   schema makes it free (its keys are not checked). An object without
//   properties is free, unless its allOf/oneOf/anyOf list some.
// - An array has the shape of its `items`.
// - allOf, oneOf and anyOf are a union: a key is listed if any branch lists
//   it, same-named keys merge their shapes, and a free branch makes the
//   object free.
// - A `$ref` is resolved. Components are written once to a per-response
//   table, with only the ones that response reaches, so recursive components
//   end.

type JsonObject = Record<string, unknown>;

const DEFINITION_REF_PREFIX = 'spec#/definitions/';
const COMBINATORS = ['allOf', 'anyOf', 'oneOf'] as const;
/** Named shapes for unions; `~` cannot appear in a component name. */
const SYNTHETIC_NAME_PREFIX = '~';

/** A place in the spec: a component, or an inline schema. */
interface KeyNode {
  readonly id: string;
  readonly component?: string;
  readonly schema?: unknown;
}

/**
 * What a schema says about the objects (or arrays) it admits. `none`: it
 * admits none. `unspecified`: it says nothing (no type), which adds nothing to
 * a union and is not checked.
 */
type ObjectAspect =
  | 'none'
  | 'unspecified'
  | {
      readonly properties: ReadonlyMap<string, ReadonlyArray<KeyNode>>;
      readonly free: boolean;
    };

type ItemsAspect = 'none' | 'unspecified' | 'free' | ReadonlyArray<KeyNode>;

interface Aspects {
  readonly object: ObjectAspect;
  readonly items: ItemsAspect;
}

const UNSPECIFIED: Aspects = { object: 'unspecified', items: 'unspecified' };
/** What a schema with no constraints admits: any object, any array. */
const ANYTHING: Aspects = {
  object: { properties: new Map(), free: true },
  items: 'free'
};
/** Keywords that describe a value without constraining it. */
const ANNOTATIONS: ReadonlySet<string> = new Set([
  '$comment',
  'default',
  'deprecated',
  'description',
  'example',
  'examples',
  'readOnly',
  'title',
  'writeOnly'
]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function typesOf(schema: JsonObject): ReadonlyArray<unknown> | undefined {
  const type = schema.type;
  if (type === undefined) return undefined;
  return Array.isArray(type) ? type : [type];
}

function hasCombinator(schema: JsonObject): boolean {
  return COMBINATORS.some((keyword) => Array.isArray(schema[keyword]));
}

/** `{}`, or only annotations: the schema admits any value. */
function admitsAnything(schema: unknown): boolean {
  return (
    isObject(schema) && Object.keys(schema).every((key) => ANNOTATIONS.has(key))
  );
}

function isNullOnly(schema: unknown): boolean {
  return (
    isObject(schema) &&
    schema.type === 'null' &&
    Object.keys(schema).length === 1
  );
}

/**
 * The branches of a schema that is only one allOf/anyOf/oneOf, without its
 * `{ type: 'null' }` ones (they admit no keys), or undefined.
 */
function wrappedBranches(schema: JsonObject): unknown[] | undefined {
  const keywords = Object.keys(schema);
  if (keywords.length !== 1) return undefined;
  const branches = schema[keywords[0]];
  if (
    !(COMBINATORS as ReadonlyArray<string>).includes(keywords[0]) ||
    !Array.isArray(branches)
  ) {
    return undefined;
  }
  return branches.filter((branch) => !isNullOnly(branch));
}

function unionObject(a: ObjectAspect, b: ObjectAspect): ObjectAspect {
  if (typeof a !== 'object') {
    return typeof b === 'object' || b === 'unspecified' ? b : a;
  }
  if (typeof b !== 'object') return a;
  const properties = new Map(a.properties);
  b.properties.forEach((nodes, name) => {
    properties.set(name, [...(properties.get(name) ?? []), ...nodes]);
  });
  return { properties, free: a.free || b.free };
}

function unionItems(a: ItemsAspect, b: ItemsAspect): ItemsAspect {
  if (a === 'free' || b === 'free') return 'free';
  if (typeof a !== 'string') return typeof b === 'string' ? a : [...a, ...b];
  if (typeof b !== 'string') return b;
  return a === 'unspecified' ? a : b;
}

function union(a: Aspects, b: Aspects): Aspects {
  return {
    object: unionObject(a.object, b.object),
    items: unionItems(a.items, b.items)
  };
}

/** Writes one response's shapes, naming components and recursive unions. */
class KeyShapeEmitter {
  readonly table: Record<string, OpenApiKeyShape> = {};
  /** Emitted shape (or name) by node set. */
  private readonly emitted = new Map<string, OpenApiKeyShape>();
  /** Node sets being emitted; a name once one refers back to itself. */
  private readonly pending = new Map<string, { name?: string }>();
  private syntheticCount = 0;

  constructor(
    private readonly resolver: { aspectsOf(node: KeyNode): Aspects }
  ) {}

  /** The shape of the union of `nodes`. */
  emit(nodes: ReadonlyArray<KeyNode>): OpenApiKeyShape {
    const unique = Array.from(
      new Map(nodes.map((node) => [node.id, node])).values()
    ).sort((a, b) => compareIds(a.id, b.id));
    const key = unique.map((node) => node.id).join('|');
    const done = this.emitted.get(key);
    if (done !== undefined) return done;
    const pending = this.pending.get(key);
    if (pending) {
      pending.name ??= this.nameFor(unique);
      return pending.name;
    }
    const entry: { name?: string } = {};
    this.pending.set(key, entry);
    const shape = this.shapeOf(
      unique
        .map((node) => this.resolver.aspectsOf(node))
        .reduce<Aspects>((all, one) => union(all, one), {
          object: 'none',
          items: 'none'
        })
    );
    this.pending.delete(key);
    const component = unique.length === 1 && unique[0].component !== undefined;
    let result = shape;
    if (entry.name !== undefined || (component && shape !== 0)) {
      const name = entry.name ?? this.nameFor(unique);
      this.table[name] = shape;
      result = name;
    }
    this.emitted.set(key, result);
    return result;
  }

  private nameFor(nodes: ReadonlyArray<KeyNode>): string {
    const component = nodes.length === 1 ? nodes[0].component : undefined;
    return component ?? `${SYNTHETIC_NAME_PREFIX}${++this.syntheticCount}`;
  }

  private shapeOf(aspects: Aspects): OpenApiKeyShape {
    const items =
      typeof aspects.items === 'string' ? 0 : this.emit(aspects.items);
    const shape: {
      p?: Record<string, OpenApiKeyShape>;
      f?: 1;
      i?: OpenApiKeyShape;
    } = {};
    const object = aspects.object;
    if (typeof object === 'object') {
      const properties = Array.from(object.properties).map(
        ([name, nodes]): [string, OpenApiKeyShape] => [name, this.emit(nodes)]
      );
      // A free object's keys are not checked: only listed values to walk.
      const listed = object.free
        ? properties.filter(([, child]) => child !== 0)
        : properties;
      if (!object.free || listed.length) {
        shape.p = Object.fromEntries(listed);
      }
      if (object.free && listed.length) shape.f = 1;
    }
    if (items !== 0) shape.i = items;
    return Object.keys(shape).length ? shape : 0;
  }
}

function namesIn(shape: OpenApiKeyShape, names: string[]): string[] {
  if (typeof shape === 'string') {
    names.push(shape);
  } else if (shape !== 0) {
    Object.values(shape.p ?? {}).forEach((child) => namesIn(child, names));
    if (shape.i !== undefined) namesIn(shape.i, names);
  }
  return names;
}

/**
 * Fails generation when a shape names one the table does not hold: the
 * walker would read it as unchecked and quietly skip that subtree.
 */
export function assertNamesResolve(shapes: OpenApiKeyShapes): void {
  const all = [shapes.s, ...Object.values(shapes.t)];
  for (const name of all.flatMap((shape) => namesIn(shape, []))) {
    if (!Object.prototype.hasOwnProperty.call(shapes.t, name)) {
      throw new Error(`OpenAPI key shape: unresolved name ${name}`);
    }
  }
}

/** Shapes of one spec, shared by every response. */
export class OpenApiKeyShapeBuilder {
  private readonly inlineNodes = new WeakMap<object, KeyNode>();
  private readonly componentNodes = new Map<string, KeyNode>();
  private readonly aspects = new Map<string, Aspects>();
  private readonly resolving = new Set<string>();
  private inlineCount = 0;

  /** `definitions`: the converted component schemas, by name. */
  constructor(private readonly definitions: Readonly<JsonObject>) {}

  /** The key shape of one converted response schema. */
  build(schema: unknown): OpenApiKeyShapes {
    const emitter = new KeyShapeEmitter(this);
    const root = emitter.emit([this.node(schema)]);
    const shapes = { s: root, t: emitter.table };
    assertNamesResolve(shapes);
    return shapes;
  }

  /**
   * The node for a schema. A `$ref`, and a schema that only wraps one (a
   * nullable ref, `allOf: [ref]`), is its component's node, so recursive
   * components keep their name.
   */
  node(schema: unknown): KeyNode {
    const wrapped = isObject(schema) ? wrappedBranches(schema) : undefined;
    if (wrapped?.length === 1) {
      const inner = this.node(wrapped[0]);
      if (inner.component !== undefined) return inner;
    }
    const component = this.componentOf(schema);
    if (component !== undefined) {
      let node = this.componentNodes.get(component);
      if (!node) {
        node = { id: `#${component}`, component };
        this.componentNodes.set(component, node);
      }
      return node;
    }
    if (!isObject(schema)) {
      return { id: `=${JSON.stringify(schema) ?? 'undefined'}`, schema };
    }
    let node = this.inlineNodes.get(schema);
    if (!node) {
      node = { id: `@${++this.inlineCount}`, schema };
      this.inlineNodes.set(schema, node);
    }
    return node;
  }

  /** What a node says, with its combinators and refs resolved. */
  aspectsOf(node: KeyNode): Aspects {
    const known = this.aspects.get(node.id);
    if (known) return known;
    // A schema whose allOf/oneOf/anyOf leads back to itself says nothing more.
    if (this.resolving.has(node.id)) return UNSPECIFIED;
    this.resolving.add(node.id);
    try {
      const schema =
        node.component === undefined
          ? node.schema
          : this.definitions[node.component];
      const resolved = this.schemaAspects(schema);
      this.aspects.set(node.id, resolved);
      return resolved;
    } finally {
      this.resolving.delete(node.id);
    }
  }

  private componentOf(schema: unknown): string | undefined {
    if (!isObject(schema) || typeof schema.$ref !== 'string') return undefined;
    const ref = schema.$ref;
    if (!ref.startsWith(DEFINITION_REF_PREFIX)) {
      throw new Error(`OpenAPI key shape: unsupported $ref ${ref}`);
    }
    return ref.substring(DEFINITION_REF_PREFIX.length);
  }

  private schemaAspects(schema: unknown): Aspects {
    if (!isObject(schema)) return UNSPECIFIED;
    if (schema.$ref !== undefined) {
      return this.aspectsOf(this.node(schema));
    }
    const combined = hasCombinator(schema);
    let aspects: Aspects = {
      object: this.ownObject(schema, combined),
      items: this.ownItems(schema, combined)
    };
    for (const keyword of COMBINATORS) {
      const branches = schema[keyword];
      if (!Array.isArray(branches)) continue;
      for (const branch of branches) {
        aspects = union(aspects, this.branchAspects(keyword, branch));
      }
    }
    return aspects;
  }

  /**
   * An anyOf or oneOf branch with no constraints (`{}`, or annotations only)
   * admits any value, so it frees the object and its items. Under allOf such
   * a branch adds nothing. A branch with constraints but no type (such as
   * `{ required: [...] }`) adds nothing either way.
   */
  private branchAspects(
    keyword: (typeof COMBINATORS)[number],
    branch: unknown
  ): Aspects {
    if (keyword !== 'allOf' && admitsAnything(branch)) return ANYTHING;
    return this.aspectsOf(this.node(branch));
  }

  private ownObject(schema: JsonObject, combined: boolean): ObjectAspect {
    const types = typesOf(schema);
    const properties = isObject(schema.properties)
      ? schema.properties
      : undefined;
    const additional = schema.additionalProperties;
    const declaresObject =
      types?.includes('object') ||
      properties !== undefined ||
      additional !== undefined;
    if (!declaresObject) return types ? 'none' : 'unspecified';
    const free =
      additional === true ||
      isObject(additional) ||
      (properties === undefined && !combined);
    if (properties === undefined && !free) return 'unspecified';
    return {
      properties: new Map(
        Object.entries(properties ?? {}).map(([name, child]) => [
          name,
          [this.node(child)]
        ])
      ),
      free
    };
  }

  private ownItems(schema: JsonObject, combined: boolean): ItemsAspect {
    const types = typesOf(schema);
    const items = schema.items;
    if (isObject(items)) return [this.node(items)];
    // `items: true` or a tuple: elements are not checked.
    if (items !== undefined) return 'free';
    if (types?.includes('array')) return combined ? 'unspecified' : 'free';
    return types ? 'none' : 'unspecified';
  }
}
