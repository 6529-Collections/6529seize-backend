import {
  generateOpenApiRouteFiles,
  OpenApiDocument
} from './generate-openapi-routes';

// Extension A: a generated route sends the operation's one documented 2xx.
// Every content shape a 200 accepts is tried with a 201, and every one is
// refused for a 204.

const components = {
  schemas: {
    ApiThing: {
      type: 'object',
      properties: { id: { type: 'integer' } }
    },
    ApiThingCount: { type: 'integer' }
  }
};

const json = (schema: unknown) => ({
  content: { 'application/json': { schema } }
});

const CONTENT = {
  model: json({ $ref: '#/components/schemas/ApiThing' }),
  modelArray: json({
    type: 'array',
    items: { $ref: '#/components/schemas/ApiThing' }
  }),
  inlinePrimitive: json({ type: 'string' }),
  inlinePrimitiveArray: json({ type: 'array', items: { type: 'integer' } }),
  namedPrimitive: json({ $ref: '#/components/schemas/ApiThingCount' }),
  inlineEmptyObject: json({ type: 'object', additionalProperties: false }),
  csv: { content: { 'text/csv': { schema: { type: 'string' } } } },
  jsonWithoutSchema: { content: { 'application/json': {} } }
};

function documentWith(
  method: 'get' | 'post' | 'delete',
  responses: Record<string, unknown>
): OpenApiDocument {
  return {
    components,
    paths: {
      '/things': {
        [method]: {
          operationId: 'thingOperation',
          security: [],
          'x-6529-router': {
            enabled: true,
            auth: 'none',
            handler: {
              import: '@/api/things/things.handlers',
              name: 'handleThingOperation'
            }
          },
          responses
        }
      }
    }
  } as OpenApiDocument;
}

function getFile(document: OpenApiDocument, relativePath: string): string {
  const file = generateOpenApiRouteFiles(document).find(
    (candidate) => candidate.relativePath === relativePath
  );
  if (!file) {
    throw new Error(`Generated file ${relativePath} not found`);
  }
  return file.content;
}

const routeCall = (statusArg: string) =>
  `await runOpenApiOperation(req, res, () => handleThingOperation(req)${statusArg});`;

describe('generated routes: documented success status', () => {
  it.each<[string, '201' | '202', keyof typeof CONTENT, string]>([
    ['a model', '201', 'model', 'ApiThing'],
    ['an array of models', '202', 'modelArray', 'ApiThing[]'],
    ['an inline primitive', '201', 'inlinePrimitive', 'string'],
    [
      'an inline array of primitives',
      '201',
      'inlinePrimitiveArray',
      'number[]'
    ],
    ['a named primitive', '202', 'namedPrimitive', 'number'],
    [
      'an inline empty object',
      '202',
      'inlineEmptyObject',
      'Record<string, never>'
    ]
  ])(
    'sends %s with a documented %s',
    (_name, status, content, typeExpression) => {
      const document = documentWith('post', {
        [status]: CONTENT[content],
        '400': {}
      });

      expect(getFile(document, 'operations.ts')).toContain(
        `export type ThingOperationResponse = ${typeExpression};`
      );
      expect(getFile(document, 'openapi-generated.routes.ts')).toContain(
        routeCall(`, ${status}`)
      );
    }
  );

  it('sends a documented 204 without content and without a body', () => {
    for (const noContent of [{}, { content: {} }]) {
      const document = documentWith('delete', {
        '204': noContent,
        '404': {}
      });

      expect(getFile(document, 'operations.ts')).toContain(
        'export type ThingOperationResponse = void;'
      );
      expect(getFile(document, 'openapi-generated.routes.ts')).toContain(
        routeCall(', 204')
      );
    }
  });

  it.each(Object.keys(CONTENT) as (keyof typeof CONTENT)[])(
    'refuses a 204 with content: %s',
    (content) => {
      expect(() =>
        getFile(
          documentWith('delete', { '204': CONTENT[content] }),
          'operations.ts'
        )
      ).toThrow('thingOperation: a 204 response has no content');
    }
  );

  it('generates a 200 route exactly as before, with no status argument', () => {
    const document = documentWith('get', { '200': CONTENT.model });

    expect(getFile(document, 'openapi-generated.routes.ts')).toContain(
      routeCall('')
    );
  });

  it('refuses text/csv with any status but 200', () => {
    for (const status of ['201', '202']) {
      expect(() =>
        getFile(
          documentWith('post', { [status]: CONTENT.csv }),
          'operations.ts'
        )
      ).toThrow(
        `thingOperation: a text/csv response must be a 200, not a ${status}`
      );
    }
  });

  it('refuses a 201 whose content the generator cannot type', () => {
    for (const response of [{}, CONTENT.jsonWithoutSchema]) {
      expect(() =>
        getFile(documentWith('post', { '201': response }), 'operations.ts')
      ).toThrow('thingOperation: expected a 201 application/json $ref');
    }
  });

  it('keeps a 200 route as before when another 2xx is documented next to it', () => {
    // The handler sets the other status itself, as uploadIdentityContentDocument does.
    for (const other of ['201', '202', '204']) {
      const document = documentWith('post', {
        '200': CONTENT.model,
        [other]: CONTENT.model
      });

      expect(getFile(document, 'operations.ts')).toContain(
        'export type ThingOperationResponse = ApiThing;'
      );
      expect(getFile(document, 'openapi-generated.routes.ts')).toContain(
        routeCall('')
      );
    }
  });

  it('refuses several documented 2xx responses without a 200, or none', () => {
    const refusal = (found: string) =>
      `thingOperation: expected a documented 200, or else exactly one documented 2xx response, found ${found}`;
    expect(() =>
      getFile(
        documentWith('post', { '201': CONTENT.model, '202': CONTENT.model }),
        'operations.ts'
      )
    ).toThrow(refusal('201, 202'));
    expect(() =>
      getFile(documentWith('post', { '400': {} }), 'operations.ts')
    ).toThrow(refusal('none'));
    expect(() =>
      getFile(documentWith('post', { '2XX': CONTENT.model }), 'operations.ts')
    ).toThrow(refusal('none'));
  });

  it.each(['203', '205', '206'])('refuses a %s success response', (status) => {
    expect(() =>
      getFile(
        documentWith('post', { [status]: CONTENT.model }),
        'operations.ts'
      )
    ).toThrow(
      `thingOperation: a ${status} success response is not supported; use 200, 201, 202 or 204`
    );
  });
});
