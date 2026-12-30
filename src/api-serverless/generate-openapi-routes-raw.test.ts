import {
  generateOpenApiRouteFiles,
  OpenApiDocument,
  renderOpenApiValidatorFiles
} from './generate-openapi-routes';

const SCHEMAS = {
  ApiThing: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'integer' } }
  }
};

const JSON_THING = {
  'application/json': { schema: { $ref: '#/components/schemas/ApiThing' } }
};
const JSON_THINGS = {
  'application/json': {
    schema: {
      type: 'array',
      items: { $ref: '#/components/schemas/ApiThing' }
    }
  }
};
const CSV = { 'text/csv': { schema: { type: 'string', format: 'binary' } } };

function documentWith(
  responses: Record<string, unknown>,
  router: Record<string, unknown> = { responseMode: 'raw' },
  method: 'get' | 'post' = 'get'
): OpenApiDocument {
  return {
    paths: {
      '/things': {
        [method]: {
          operationId: 'thingReport',
          security: [],
          'x-6529-router': {
            enabled: true,
            auth: 'none',
            handler: {
              import: '@/api/things/things.handlers',
              name: 'handleThingReport'
            },
            ...router
          },
          responses
        }
      }
    },
    components: { schemas: SCHEMAS }
  } as OpenApiDocument;
}

function file(document: OpenApiDocument, relativePath: string): string {
  const found = generateOpenApiRouteFiles(document).find(
    (candidate) => candidate.relativePath === relativePath
  );
  if (!found) throw new Error(`Generated file ${relativePath} not found`);
  return found.content;
}

function responseValidators(document: OpenApiDocument): string[] {
  const manifest = renderOpenApiValidatorFiles(document).find((candidate) =>
    candidate.relativePath.endsWith('manifest.json')
  );
  if (!manifest) throw new Error('manifest.json not generated');
  return JSON.parse(manifest.content).operations.thingReport.response;
}

const RAW_ROUTE = [
  'router.get(',
  "  '/things',",
  "  openApiOperation('thingReport'),",
  '  async (',
  '    req: ThingReportRequest,',
  '    res: Response<ThingReportResponse>',
  '  ) => {',
  '    await runOpenApiRawOperation(req, res, () =>',
  '      handleThingReport(req, res)',
  '    );',
  '  }',
  ');'
].join('\n');

describe('x-6529-router.responseMode: raw', () => {
  it('types a JSON-or-CSV 200 as the model or a string and hands the handler res', () => {
    const document = documentWith({
      '200': { content: { ...JSON_THINGS, ...CSV } },
      '404': {}
    });

    const operations = file(document, 'operations.ts');
    expect(operations).toContain(
      'export type ThingReportResponse = ApiThing[] | string;'
    );
    expect(operations).toContain(
      "import { ApiThing } from '@/api/generated/models/ApiThing';"
    );
    expect(operations).toContain(
      'export type ThingReportRequest = Request<\n  ThingReportPathParams,\n  ThingReportResponse,\n  never,'
    );
    expect(operations).not.toContain('ApiResponse');
    const routes = file(document, 'openapi-generated.routes.ts');
    expect(routes).toContain(RAW_ROUTE);
    expect(routes).toContain(
      "import { openApiOperation, runOpenApiRawOperation } from '@/api/openapi-validation/openapi-route-validation';"
    );
    expect(routes).not.toContain('runOpenApiOperation,');
  });

  it('types a JSON-only 200 as its model', () => {
    const document = documentWith({ '200': { content: JSON_THING } });

    expect(file(document, 'operations.ts')).toContain(
      'export type ThingReportResponse = ApiThing;'
    );
    expect(file(document, 'openapi-generated.routes.ts')).toContain(RAW_ROUTE);
  });

  it('types a documented 201 and a 204 without a status of its own', () => {
    expect(
      file(
        documentWith(
          { '201': { content: JSON_THING }, '400': {} },
          undefined,
          'post'
        ),
        'operations.ts'
      )
    ).toContain('export type ThingReportResponse = ApiThing;');
    const noContent = documentWith({ '204': {}, '400': {} }, undefined, 'post');
    expect(file(noContent, 'operations.ts')).toContain(
      'export type ThingReportResponse = void;'
    );
    expect(file(noContent, 'openapi-generated.routes.ts')).toContain(
      '    await runOpenApiRawOperation(req, res, () =>\n      handleThingReport(req, res)\n    );'
    );
  });

  it('generates a CSV-only 200 exactly as the CSV routes generate today', () => {
    const responses = { '200': { content: CSV }, '404': {} };
    const declared = documentWith(responses);
    const undeclared = documentWith(responses, {});

    for (const relativePath of [
      'operations.ts',
      'openapi-generated.routes.ts'
    ]) {
      expect(file(declared, relativePath)).toEqual(
        file(undeclared, relativePath)
      );
    }
    expect(file(declared, 'operations.ts')).toContain(
      'export type ThingReportResponse = string;'
    );
  });

  it('leaves an undeclared JSON-and-CSV operation a JSON route', () => {
    const document = documentWith(
      { '200': { content: { ...JSON_THINGS, ...CSV } } },
      {}
    );

    expect(file(document, 'openapi-generated.routes.ts')).toContain(
      'await runOpenApiOperation(req, res, () => handleThingReport(req));'
    );
    expect(file(document, 'operations.ts')).toContain(
      'export type ThingReportResponse = ApiThing[];'
    );
  });

  it('validates the JSON body of a declared raw route, and of no other raw route', () => {
    // `r` checks the body; `k` lists keys the spec does not list (log-only).
    expect(
      responseValidators(
        documentWith({ '200': { content: { ...JSON_THINGS, ...CSV } } })
      )
    ).toEqual(['k', 'r']);
    expect(
      responseValidators(
        documentWith(
          { '201': { content: JSON_THING }, '400': {} },
          undefined,
          'post'
        )
      )
    ).toEqual(['k', 'r']);
    expect(
      responseValidators(documentWith({ '204': {} }, undefined, 'post'))
    ).toEqual([]);
    expect(
      responseValidators(documentWith({ '200': { content: CSV } }))
    ).toEqual([]);
    expect(
      responseValidators(documentWith({ '200': { content: CSV } }, {}))
    ).toEqual([]);
  });

  it.each([
    ['json', 'unsupported responseMode "json", the only one is raw'],
    ['stream', 'unsupported responseMode "stream", the only one is raw'],
    [true, 'unsupported responseMode true, the only one is raw']
  ])('refuses responseMode %p', (responseMode, message) => {
    expect(() =>
      file(
        documentWith({ '200': { content: JSON_THING } }, { responseMode }),
        'operations.ts'
      )
    ).toThrow(`thingReport: ${message}`);
  });

  it('refuses a raw operation without exactly one documented 2xx', () => {
    expect(() => file(documentWith({ '400': {} }), 'operations.ts')).toThrow(
      'thingReport: a raw response needs exactly one documented 2xx, found none'
    );
    expect(() =>
      file(
        documentWith({
          '200': { content: JSON_THING },
          '201': { content: JSON_THING }
        }),
        'operations.ts'
      )
    ).toThrow(
      'thingReport: a raw response needs exactly one documented 2xx, found 200, 201'
    );
  });

  it('refuses a raw success response without content, or a 204 with content', () => {
    expect(() => file(documentWith({ '200': {} }), 'operations.ts')).toThrow(
      'thingReport: the 200 response documents no content'
    );
    expect(() =>
      file(documentWith({ '204': { content: JSON_THING } }), 'operations.ts')
    ).toThrow('thingReport: a 204 response has no content');
  });

  it('refuses a raw text body that is not a string', () => {
    expect(() =>
      file(
        documentWith({
          '200': { content: { 'text/csv': { schema: { type: 'object' } } } }
        }),
        'operations.ts'
      )
    ).toThrow('thingReport: a raw text/csv response needs schema type: string');
  });

  it('refuses a raw JSON body the generator cannot type', () => {
    expect(() =>
      file(
        documentWith({
          '200': {
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    { $ref: '#/components/schemas/ApiThing' },
                    { type: 'string' }
                  ]
                }
              }
            }
          }
        }),
        'operations.ts'
      )
    ).toThrow('Cannot generate route for thingReport: expected a 200');
  });
});
