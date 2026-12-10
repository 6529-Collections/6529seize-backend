import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

/**
 * Every response object that represents a 6529 chain object (a wave,
 * identity, group, drop, competition entry or competition) carries its
 * chain id as `chain_id`. This test finds such schemas in openapi.yaml by
 * their name and fields, so a new one fails CI until it has the field or is
 * listed below with a reason.
 */

type Schema = {
  readonly $ref?: string;
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly nullable?: boolean;
  readonly pattern?: string;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly allOf?: readonly Schema[];
};

type Schemas = Readonly<Record<string, Schema>>;

type ChainObjectKind =
  | 'identity'
  | 'drop'
  | 'entry'
  | 'wave'
  | 'group'
  | 'competition';

const CHAIN_ID_PATTERN = '^0x[0-9a-f]{64}$';

const spec = parse(
  readFileSync(resolve(__dirname, 'openapi.yaml'), 'utf8')
) as { components: { schemas: Schemas } };

/**
 * Chain-object schemas without `chain_id`, each with the reason. A drop's
 * `chain_id` is its competition entry's, so drop schemas count as entries.
 */
const EXCLUDED: Readonly<Record<string, string>> = {
  ApiLightDrop:
    'A lean scroll index of a wave: ids, the author as a handle and the first part. Clients load the drop itself for anything else.',
  ApiDropId: 'A drop id and its serial number: a reference, not the drop.',
  ApiMentionedWaveV2:
    'A wave mention in a drop: the wave id and how the text names it, like ApiDropMentionedUser for identities.',
  ApiGlobalRepCategoryWaveRef:
    'A link to a wave in a rep category listing: a reference, not the wave.',
  ApiMemeCollaboratorProfile:
    'An artist credit on a meme submission: `display` is the credit name the collaborator chose and `id` refers to the identity.',
  ApiNextgenCollectionToken:
    'A NextGen token: `id` is the token id and `handle` is its owner.',
  ApiOgMetadataDrop:
    'Open Graph data for a link preview card, not an API object of the drop.',
  ApiOgMetadataWave:
    'Open Graph data for a link preview card, not an API object of the wave.',
  ApiOgMetadataProfile:
    'Open Graph data for a link preview card, not an API object of the identity.'
};

/**
 * Chain-object schemas that other open changes give `chain_id`. Remove each
 * entry once its change is on main, or move it to EXCLUDED with a reason.
 */
const PENDING: Readonly<Record<string, string>> = {
  ApiIdentity: 'Stage 2B (identity outputs)',
  ApiIdentityOverview: 'Stage 2B (identity outputs)',
  ApiProfileMin: 'Stage 2B (identity outputs)',
  ApiCommunityMemberMinimal: 'Stage 2B (identity outputs)',
  ApiDropResolvedIdentityProfile: 'Stage 2B (identity outputs)',
  ApiDropResolvedIdentityProfileV2: 'Stage 2B (identity outputs)',
  ApiWaveMentionSearchResult: 'Stage 2B (identity outputs)',
  ApiWaveSearchAuthor: 'Stage 2B (identity outputs)',
  ApiBlockedProfile: 'Stage 2B (identity outputs) decides',
  ApiContentModerationProfileListItem: 'Stage 2B (identity outputs) decides',
  ApiMentionAliasMember: 'Stage 2B (identity outputs) decides',
  ApiNextgenTraitSet: 'Stage 2B (identity outputs) decides',
  ApiRatingWithProfileInfoAndLevel: 'Stage 2B (identity outputs) decides',
  ApiWave:
    'Stage 2C (wave and group outputs) makes its existing chain_id required',
  ApiWaveMin: 'Stage 2C (wave and group outputs)',
  ApiWaveOverview: 'Stage 2C (wave and group outputs)',
  ApiWaveV3: 'Stage 2C (wave and group outputs)',
  ApiGroup: 'Stage 2C (wave and group outputs)',
  ApiGroupFull: 'Stage 2C (wave and group outputs)',
  ApiGroupDetails: 'Stage 2C (wave and group outputs)'
};

function refName(ref: string): string {
  return ref.slice(ref.lastIndexOf('/') + 1);
}

/** A schema's properties and required names, its allOf parts included. */
function flatten(
  schema: Schema,
  schemas: Schemas,
  seen: ReadonlySet<string> = new Set()
): { properties: Record<string, Schema>; required: Set<string> } {
  const properties: Record<string, Schema> = {};
  const required = new Set<string>();
  for (const part of schema.allOf ?? []) {
    const name = part.$ref ? refName(part.$ref) : null;
    if (name && seen.has(name)) continue;
    const resolved = name ? schemas[name] : part;
    if (!resolved) continue;
    const inner = flatten(
      resolved,
      schemas,
      name ? new Set(Array.from(seen).concat(name)) : seen
    );
    Object.assign(properties, inner.properties);
    inner.required.forEach((it) => required.add(it));
  }
  Object.assign(properties, schema.properties ?? {});
  (schema.required ?? []).forEach((it) => required.add(it));
  return { properties, required };
}

/** The chain object a schema looks like, by its name and fields. */
function chainObjectKindOf(
  name: string,
  fields: readonly string[]
): ChainObjectKind | null {
  const has = (...names: string[]) => names.every((it) => fields.includes(it));
  if (name.endsWith('Request')) return null;
  if (has('handle') && (has('id') || has('profile_id'))) return 'identity';
  if (name.includes('Drop') && has('id', 'serial_no')) return 'drop';
  if (name.includes('Entry') && has('drop_id')) return 'entry';
  // A wave's child (a curation, a log row) has a wave_id of its own.
  if (name.includes('Wave') && has('id', 'name') && !has('wave_id')) {
    return 'wave';
  }
  if (name.includes('Group') && has('id', 'name')) return 'group';
  if (name.includes('Competition') && has('id', 'wave_id', 'lifecycle')) {
    return 'competition';
  }
  return null;
}

type ChainObjectSchema = {
  readonly name: string;
  readonly kind: ChainObjectKind;
  readonly chainId: Schema | null;
  readonly chainIdRequired: boolean;
};

function chainObjectSchemas(schemas: Schemas): ChainObjectSchema[] {
  return Object.entries(schemas).flatMap(([name, schema]) => {
    if (schema.enum || (schema.type && schema.type !== 'object')) return [];
    const { properties, required } = flatten(schema, schemas);
    const kind = chainObjectKindOf(name, Object.keys(properties));
    if (!kind) return [];
    return [
      {
        name,
        kind,
        chainId: properties.chain_id ?? null,
        chainIdRequired: required.has('chain_id')
      }
    ];
  });
}

/** Chain-object schemas that have no `chain_id` and no listed reason. */
function uncovered(schemas: Schemas): string[] {
  return chainObjectSchemas(schemas)
    .filter((it) => !it.chainId && !EXCLUDED[it.name] && !PENDING[it.name])
    .map((it) => `${it.name} (${it.kind})`);
}

describe('chain_id on chain object responses (openapi.yaml)', () => {
  const schemas = spec.components.schemas;
  const found = chainObjectSchemas(schemas);
  const foundByName = new Map(found.map((it) => [it.name, it]));

  it('finds the known chain object schemas', () => {
    expect(foundByName.get('ApiDrop')?.kind).toBe('drop');
    expect(foundByName.get('ApiDropV2')?.kind).toBe('drop');
    expect(foundByName.get('ApiCurationDrop')?.kind).toBe('drop');
    expect(foundByName.get('ApiCompetitionEntry')?.kind).toBe('entry');
    expect(foundByName.get('ApiCompetitionLeaderboardEntry')?.kind).toBe(
      'entry'
    );
    expect(foundByName.get('ApiWave')?.kind).toBe('wave');
    expect(foundByName.get('ApiProfileMin')?.kind).toBe('identity');
    expect(foundByName.get('ApiGroupFull')?.kind).toBe('group');
    expect(foundByName.get('ApiCompetition')?.kind).toBe('competition');
  });

  it('leaves out references and child objects', () => {
    for (const name of [
      'ApiDropCompetitionEntryReference',
      'ApiWaveCuration',
      'ApiWaveLog',
      'ApiCompetitionEntryVote',
      'ApiCreateDropRequest'
    ]) {
      expect(foundByName.has(name)).toBe(false);
    }
  });

  it('gives every chain object schema chain_id, or a listed reason', () => {
    expect(uncovered(schemas)).toEqual([]);
  });

  it('makes chain_id a required, nullable, lowercase chain id', () => {
    const wrong = found
      .filter((it) => it.chainId && !PENDING[it.name])
      .filter(
        (it) =>
          !it.chainIdRequired ||
          it.chainId?.type !== 'string' ||
          it.chainId?.nullable !== true ||
          it.chainId?.pattern !== CHAIN_ID_PATTERN
      )
      .map((it) => it.name);
    expect(wrong).toEqual([]);
  });

  it('lists only chain object schemas, and excludes none that has the field', () => {
    const stale = [
      ...Object.keys(EXCLUDED).filter((name) => {
        const it = foundByName.get(name);
        return !it || it.chainId;
      }),
      ...Object.keys(PENDING).filter((name) => !foundByName.has(name))
    ];
    expect(stale).toEqual([]);
  });

  it('fails when a chain object schema loses chain_id', () => {
    const { chain_id: _chainId, ...withoutChainId } =
      schemas.ApiDropV2.properties ?? {};
    const broken: Schemas = {
      ...schemas,
      ApiDropV2: {
        ...schemas.ApiDropV2,
        required: (schemas.ApiDropV2.required ?? []).filter(
          (it) => it !== 'chain_id'
        ),
        properties: withoutChainId
      }
    };
    expect(uncovered(broken)).toEqual(['ApiDropV2 (drop)']);
  });
});
