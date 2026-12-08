import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { renderOpenApiValidatorFiles } from './generate-openapi-routes';
import {
  assertKnownFormats,
  convertOpenApiSchema,
  generateOpenApiValidationFiles,
  type ValidatedOperationSource
} from './generate-openapi-validators';
import type { OpenApiValidateFunction } from '@/api/openapi-validation/openapi-validation.types';
import { openApiOperationContracts } from '@/api/generated/routes/openapi-operation-contracts';

/** Evaluates generated standalone validator code in this package's scope. */
export function loadGeneratedModule(
  code: string
): Record<string, OpenApiValidateFunction> {
  const module = { exports: {} as Record<string, OpenApiValidateFunction> };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    require
  );
  return module.exports;
}

const document = {
  components: {
    schemas: {
      ApiThing: {
        type: 'object',
        required: ['id', 'created_at'],
        description: 'ignored',
        'x-internal': true,
        properties: {
          id: { type: 'integer', format: 'int64', example: 1 },
          created_at: { type: 'string', format: 'date-time' },
          state: {
            type: 'string',
            enum: ['A', 'B'],
            nullable: true
          },
          parent: {
            $ref: '#/components/schemas/ApiThing',
            nullable: true,
            description: 'sibling ignored'
          }
        }
      },
      ApiThingBody: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', minLength: 1 } }
      }
    }
  }
};

function operation(
  overrides: Partial<ValidatedOperationSource> = {}
): ValidatedOperationSource {
  return {
    operationId: 'updateThing',
    method: 'post',
    openApiPath: '/things/{id}',
    responseMode: 'json',
    operation: {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
        {
          name: 'tags',
          in: 'query',
          explode: false,
          schema: { type: 'array', items: { type: 'string' } }
        },
        { name: 'If-Match', in: 'header', schema: { type: 'string' } }
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ApiThingBody' }
          }
        }
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ApiThing' }
            }
          }
        },
        '400': {},
        '4XX': {}
      }
    },
    ...overrides
  };
}

function file(
  files: { relativePath: string; content: string }[],
  name: string
) {
  const found = files.find((candidate) => candidate.relativePath === name);
  if (!found) throw new Error(`missing ${name}`);
  return found.content;
}

describe('convertOpenApiSchema', () => {
  it('admits null for a nullable typed schema, enum included', () => {
    expect(
      convertOpenApiSchema({ type: 'string', enum: ['A'], nullable: true }, '#')
    ).toEqual({ type: ['string', 'null'], enum: ['A', null] });
  });

  it('wraps a nullable $ref and ignores its other siblings', () => {
    expect(
      convertOpenApiSchema(
        { $ref: '#/components/schemas/X', nullable: true, description: 'd' },
        '#'
      )
    ).toEqual({
      anyOf: [{ $ref: 'spec#/definitions/X' }, { type: 'null' }]
    });
    expect(
      convertOpenApiSchema(
        { $ref: '#/components/schemas/X', maxLength: 3 },
        '#'
      )
    ).toEqual({ $ref: 'spec#/definitions/X' });
  });

  it('wraps a nullable schema without a type', () => {
    expect(
      convertOpenApiSchema(
        { allOf: [{ $ref: '#/components/schemas/X' }], nullable: true },
        '#'
      )
    ).toEqual({
      anyOf: [{ allOf: [{ $ref: 'spec#/definitions/X' }] }, { type: 'null' }]
    });
  });

  it('drops annotations, extensions and discriminator', () => {
    expect(
      convertOpenApiSchema(
        {
          oneOf: [{ type: 'string' }],
          discriminator: { propertyName: 'kind', mapping: {} },
          title: 't',
          example: 'e',
          readOnly: true,
          'x-thing': 1
        },
        '#'
      )
    ).toEqual({ oneOf: [{ type: 'string' }] });
  });

  it('collects property names and keeps property names that look like keywords', () => {
    const names = new Set<string>();
    expect(
      convertOpenApiSchema(
        { type: 'object', properties: { example: { type: 'string' } } },
        '#',
        names
      )
    ).toEqual({ type: 'object', properties: { example: { type: 'string' } } });
    expect(Array.from(names)).toEqual(['example']);
  });

  it.each([
    [{ type: ['string', 'null'] }, 'type must be a single string'],
    [{ type: 'string', patternProperties: {} }, 'unsupported keyword'],
    [{ $ref: '#/definitions/X' }, 'unsupported $ref'],
    [{ nullable: 'yes' }, 'nullable must be a boolean']
  ])('fails generation on %j', (schema, message) => {
    expect(() => convertOpenApiSchema(schema, '#/x')).toThrow(message);
  });
});

describe('convertOpenApiSchema bounds', () => {
  it('converts OpenAPI 3.0 boolean exclusive bounds to draft-07 numbers', () => {
    expect(
      convertOpenApiSchema(
        {
          type: 'number',
          minimum: 0,
          exclusiveMinimum: true,
          maximum: 5,
          exclusiveMaximum: false
        },
        '#'
      )
    ).toEqual({ type: 'number', exclusiveMinimum: 0, maximum: 5 });
    expect(
      convertOpenApiSchema({ type: 'number', exclusiveMaximum: 3 }, '#')
    ).toEqual({ type: 'number', exclusiveMaximum: 3 });
  });

  it('fails on an exclusive flag without its bound', () => {
    expect(() =>
      convertOpenApiSchema({ type: 'number', exclusiveMinimum: true }, '#/x')
    ).toThrow('exclusiveMinimum: true needs a minimum at #/x/exclusiveMinimum');
  });
});

describe('assertKnownFormats', () => {
  it('fails on unknown formats with their location', () => {
    expect(() =>
      assertKnownFormats({
        components: {
          schemas: {
            A: { properties: { n: { type: 'integer', format: 'int65' } } }
          }
        }
      })
    ).toThrow('int65 at #/components/schemas/A/properties/n/format');
  });

  it('accepts OpenAPI formats and ignores examples and extensions', () => {
    expect(() =>
      assertKnownFormats({
        a: { format: 'int32' },
        b: { format: 'int64' },
        c: { format: 'double' },
        d: { format: 'binary' },
        e: { format: 'date-time' },
        f: { format: 'uuid' },
        g: { example: { format: 'nonsense' } },
        'x-other': { format: 'nonsense' },
        properties: { format: { type: 'string' } }
      })
    ).not.toThrow();
  });
});

describe('generateOpenApiValidationFiles', () => {
  const files = generateOpenApiValidationFiles(document, [
    operation(),
    operation({
      operationId: 'downloadThing',
      method: 'get',
      openApiPath: '/things/{id}/download',
      responseMode: 'raw',
      operation: {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
        ],
        responses: {
          '200': { content: { 'text/csv': { schema: { type: 'string' } } } }
        }
      }
    })
  ]);
  const request = loadGeneratedModule(
    file(files, 'openapi-request-validators.js')
  );
  const response = loadGeneratedModule(
    file(files, 'openapi-response-validators.js')
  );
  const contracts = file(files, 'openapi-operation-contracts.ts');

  it('emits request validators that stop at the first error', () => {
    expect(Object.keys(request).sort((a, b) => a.localeCompare(b))).toEqual([
      'b_updateThing',
      'p_downloadThing',
      'p_updateThing'
    ]);
    expect(request.p_updateThing({ path: { id: 1 }, query: {} })).toBe(true);
    expect(request.p_updateThing({ path: { id: 'x' }, query: {} })).toBe(false);
    expect(request.b_updateThing({})).toBe(false);
    expect(request.b_updateThing({ name: 1, other: 2 })).toBe(false);
    expect(request.b_updateThing.errors).toHaveLength(1);
  });

  it('emits response validators that report every error, raw responses excluded', () => {
    expect(Object.keys(response)).toEqual(['r_updateThing']);
    const valid = {
      id: 1,
      created_at: '2026-12-08T10:00:00.000Z',
      state: null,
      parent: { id: 2, created_at: '2026-12-08T10:00:00.000Z' }
    };
    expect(response.r_updateThing(valid)).toBe(true);
    expect(
      response.r_updateThing({ id: 1.5, created_at: 'yesterday', state: 'C' })
    ).toBe(false);
    // id fails both type and int64; created_at its format; state the enum.
    expect(
      response.r_updateThing.errors
        ?.map((error) => `${error.instancePath} ${error.keyword}`)
        .sort((a, b) => a.localeCompare(b))
    ).toEqual(['/created_at format', '/id format', '/id type', '/state enum']);
  });

  it('records status codes and the parameter coercion plan', () => {
    expect(contracts).toContain(
      `"updateThing": ${JSON.stringify({
        method: 'POST',
        route: '/things/{id}',
        statusCodes: ['200', '400', '4XX'],
        params: [
          { name: 'id', in: 'path', type: 'integer' },
          {
            name: 'tags',
            in: 'query',
            type: 'array',
            items: 'string',
            explode: false
          }
        ],
        validatesParams: true,
        body: { required: true },
        validatesResponse: true
      })}`
    );
    expect(contracts).toContain('"validatesResponse":false');
    expect(contracts).toContain('  "created_at",');
  });

  it('resolves #/components/parameters refs and fails on other parameter refs', () => {
    const withParameters = {
      components: {
        ...document.components,
        parameters: {
          Page: { name: 'page', in: 'query', schema: { type: 'integer' } }
        }
      }
    };
    const source = (ref: string) =>
      operation({
        operationId: 'listThings',
        method: 'get',
        openApiPath: '/things',
        operation: { parameters: [{ $ref: ref }], responses: { '200': {} } }
      });
    const built = generateOpenApiValidationFiles(withParameters, [
      source('#/components/parameters/Page')
    ]);
    const params = loadGeneratedModule(
      file(built, 'openapi-request-validators.js')
    ).p_listThings;
    expect(params({ path: {}, query: { page: 2 } })).toBe(true);
    expect(params({ path: {}, query: { page: 'x' } })).toBe(false);
    expect(file(built, 'openapi-operation-contracts.ts')).toContain(
      '"params":[{"name":"page","in":"query","type":"integer"}]'
    );
    expect(() =>
      generateOpenApiValidationFiles(withParameters, [
        source('#/components/parameters/Missing')
      ])
    ).toThrow('does not resolve to a parameter');
    expect(() =>
      generateOpenApiValidationFiles(withParameters, [
        source('other.yaml#/Page')
      ])
    ).toThrow('unsupported parameter $ref');
  });

  it('fails generation on an unknown format anywhere in the spec', () => {
    expect(() =>
      generateOpenApiValidationFiles(
        {
          components: {
            schemas: { Unused: { type: 'integer', format: 'int62' } }
          }
        },
        []
      )
    ).toThrow('unknown formats: int62');
  });
});

describe('committed generated routes', () => {
  const generatedDirectory = path.join(__dirname, 'src/generated/routes');
  const routes = fs.readFileSync(
    path.join(generatedDirectory, 'openapi-generated.routes.ts'),
    'utf8'
  );
  const contracts = Object.entries(openApiOperationContracts);
  // The validator modules are not committed; build them from the spec.
  const [request, response] = renderOpenApiValidatorFiles(
    yaml.load(
      fs.readFileSync(path.join(__dirname, 'openapi.yaml'), 'utf8')
    ) as Parameters<typeof renderOpenApiValidatorFiles>[0]
  ).map((file) => loadGeneratedModule(file.content));

  it('has a contract for every generated route', () => {
    const routeCount = routes.match(/^router\.\w+\(/gm)?.length ?? 0;
    expect(routeCount).toBeGreaterThan(0);
    expect(contracts).toHaveLength(routeCount);
  });

  it('has request and response validators for every operation', () => {
    for (const [operationId, contract] of contracts) {
      expect([operationId, typeof request[`p_${operationId}`]]).toEqual([
        operationId,
        contract.validatesParams ? 'function' : 'undefined'
      ]);
      expect([operationId, typeof request[`b_${operationId}`]]).toEqual([
        operationId,
        contract.body ? 'function' : 'undefined'
      ]);
      expect([operationId, typeof response[`r_${operationId}`]]).toEqual([
        operationId,
        contract.validatesResponse ? 'function' : 'undefined'
      ]);
    }
    expect(contracts.filter(([, c]) => c.validatesResponse).length).toBe(
      routes.match(/runOpenApiOperation\(req, res/g)?.length
    );
  });

  it('puts the contract middleware first on every route, before auth and cache', () => {
    const blocks = routes.split(/^router\./m).slice(1);
    expect(blocks).toHaveLength(contracts.length);
    for (const block of blocks) {
      const lines = block.split('\n');
      expect(lines[2]).toMatch(/^ {2}openApiOperation\('\w+'\),$/);
      const operationId = /openApiOperation\('(\w+)'\)/.exec(lines[2])![1];
      expect(openApiOperationContracts[operationId]).toBeDefined();
    }
  });
});
