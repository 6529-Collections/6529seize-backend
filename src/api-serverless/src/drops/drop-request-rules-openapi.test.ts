import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import {
  NewDropSchema,
  NewWaveDropSchema,
  UpdateDropSchema
} from '@/api/drops/drop.validator';

interface SchemaNode {
  readonly required?: readonly string[];
  readonly maximum?: number;
  readonly properties?: Record<string, SchemaNode>;
  readonly $ref?: string;
}

interface Operation {
  readonly operationId: string;
  readonly parameters?: readonly {
    readonly name: string;
    readonly in: string;
    readonly schema: SchemaNode;
  }[];
  readonly requestBody?: {
    readonly required?: boolean;
    readonly content: Record<string, { readonly schema: SchemaNode }>;
  };
}

interface Spec {
  readonly paths: Record<string, Record<string, Operation>>;
  readonly components: { readonly schemas: Record<string, SchemaNode> };
}

const spec = parse(
  readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
) as Spec;

function operation(operationId: string): Operation {
  for (const item of Object.values(spec.paths)) {
    for (const candidate of Object.values(item)) {
      if (candidate?.operationId === operationId) {
        return candidate;
      }
    }
  }
  throw new Error(`No operation ${operationId}`);
}

describe('drop request rules in the OpenAPI spec follow the code', () => {
  it('does not require referenced_nfts or signature, which Joi defaults', () => {
    const required =
      spec.components.schemas.ApiCreateWaveDropRequest.required ?? [];
    expect(required).not.toContain('referenced_nfts');
    expect(required).not.toContain('signature');
  });

  // The five operations that take this body validate it with these three
  // schemas: createDrop and createCompetitionEntryV3 with NewDropSchema,
  // updateDropById with UpdateDropSchema, createWave and createWaveHubV3
  // with NewWaveDropSchema.
  it.each([
    ['NewDropSchema', NewDropSchema, { wave_id: 'wave-1' }],
    ['UpdateDropSchema', UpdateDropSchema, {}],
    ['NewWaveDropSchema', NewWaveDropSchema, {}]
  ] as const)(
    '%s fills a missing referenced_nfts and signature',
    (_name, schema, extra) => {
      const { error, value } = schema.validate({
        ...extra,
        parts: [{ content: 'hello', media: [] }],
        mentioned_users: [],
        metadata: []
      });
      expect(error).toBeUndefined();
      expect(value.referenced_nfts).toEqual([]);
      expect(value.signature).toBeNull();
    }
  );

  it('documents no maximum for the latest drops limit', () => {
    const limit = operation('getLatestDrops').parameters?.find(
      (parameter) => parameter.name === 'limit' && parameter.in === 'query'
    );
    expect(limit?.schema.maximum).toBeUndefined();
  });

  it('makes the unreact body and its fields optional', () => {
    const body = operation('removeReactionFromDrop').requestBody;
    expect(body?.required).toBe(false);
    const ref = body?.content['application/json'].schema.$ref;
    expect(ref).toBe('#/components/schemas/ApiRemoveReactionFromDropRequest');
    expect(
      spec.components.schemas.ApiRemoveReactionFromDropRequest.required
    ).toBeUndefined();
    expect(
      spec.components.schemas.ApiAddReactionToDropRequest.required
    ).toEqual(['reaction']);
  });
});
