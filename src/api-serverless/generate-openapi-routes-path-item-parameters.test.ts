import {
  generateOpenApiRouteFiles,
  OpenApiDocument,
  renderOpenApiValidatorFiles
} from './generate-openapi-routes';

const OK = {
  '200': {
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/ApiThing' } }
    }
  }
};

function router(name: string) {
  return {
    enabled: true,
    auth: 'none' as const,
    handler: { import: '@/api/things/things.handlers', name }
  };
}

const document = {
  components: {
    schemas: {
      ApiThing: { type: 'object', properties: { ok: { type: 'boolean' } } }
    },
    parameters: {
      PageParam: { name: 'page', in: 'query', schema: { type: 'integer' } }
    }
  },
  paths: {
    '/things/{thing_id}/tags/{tag}': {
      parameters: [
        {
          name: 'thing_id',
          in: 'path',
          required: true,
          schema: { type: 'string' }
        },
        { name: 'tag', in: 'path', required: true, schema: { type: 'string' } },
        { $ref: '#/components/parameters/PageParam' }
      ],
      put: {
        operationId: 'putThingTag',
        security: [],
        'x-6529-router': router('handlePutThingTag'),
        parameters: [
          {
            name: 'tag',
            in: 'path',
            required: true,
            schema: { type: 'integer' }
          }
        ],
        responses: OK
      },
      delete: {
        operationId: 'deleteThingTag',
        security: [],
        'x-6529-router': router('handleDeleteThingTag'),
        responses: OK
      }
    },
    '/things': {
      get: {
        operationId: 'getThings',
        security: [],
        'x-6529-router': router('handleGetThings'),
        responses: OK
      }
    }
  }
} as OpenApiDocument;

function operationsFile(): string {
  const found = generateOpenApiRouteFiles(document).find(
    (candidate) => candidate.relativePath === 'operations.ts'
  );
  if (!found) throw new Error('operations.ts not generated');
  return found.content;
}

function requestValidators(operationId: string): string[] {
  const manifest = renderOpenApiValidatorFiles(document).find((candidate) =>
    candidate.relativePath.endsWith('manifest.json')
  );
  if (!manifest) throw new Error('manifest.json not generated');
  return JSON.parse(manifest.content).operations[operationId]?.request ?? [];
}

function typeBlock(source: string, name: string): string {
  const start = source.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`${name} not generated as an interface`);
  return source.substring(start, source.indexOf('}', start) + 1);
}

describe('path item parameters', () => {
  it('applies them to every operation of the path', () => {
    const operations = operationsFile();
    const deletePath = typeBlock(operations, 'DeleteThingTagPathParams');
    expect(deletePath).toContain('"thing_id": string;');
    expect(deletePath).toContain('"tag": string;');
    expect(typeBlock(operations, 'DeleteThingTagQuery')).toContain(
      '"page"?: number;'
    );
    expect(requestValidators('deleteThingTag')).toContain('p');
  });

  it("lets an operation's own parameter replace the path item's", () => {
    const putPath = typeBlock(operationsFile(), 'PutThingTagPathParams');
    expect(putPath).toContain('"thing_id": string;');
    expect(putPath).toContain('"tag": number;');
    expect(putPath).not.toContain('"tag": string;');
  });

  it('leaves operations of other paths as they are', () => {
    expect(operationsFile()).toContain(
      'export type GetThingsPathParams = Record<string, never>;'
    );
    expect(requestValidators('getThings')).not.toContain('p');
  });
});
