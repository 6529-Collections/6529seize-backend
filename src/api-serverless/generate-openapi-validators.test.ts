import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { renderOpenApiValidatorFiles } from './generate-openapi-routes';
import fc from 'fast-check';
import {
  assertKnownFormats,
  codeStringLiteral,
  convertOpenApiSchema,
  generateOpenApiValidationFiles,
  type ValidatedOperationSource
} from './generate-openapi-validators';
import type {
  OpenApiUnlistedKeysFunction,
  OpenApiValidateFunction
} from '@/api/openapi-validation/openapi-validation.types';
import { openOpenApiValidators } from '@/api/openapi-validation/openapi-validator-files';
import { openApiOperationContracts } from '@/api/generated/routes/openapi-operation-contracts';

/** Evaluates a generated module; `./runtime` is the only require it may make. */
function loadGeneratedModule(
  code: string,
  runtime?: unknown
): Record<string, OpenApiValidateFunction> {
  const module = { exports: {} as Record<string, OpenApiValidateFunction> };
  const requireRuntime = (id: string) => {
    if (id !== './runtime') throw new Error(`unexpected require ${id}`);
    return runtime;
  };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    requireRuntime
  );
  return module.exports;
}

/** Loads `openapi-validators/<name>` from generated files, with its runtime. */
function loadValidatorModule(
  files: { relativePath: string; content: string }[],
  name: string
): Record<string, OpenApiValidateFunction> {
  return loadGeneratedModule(
    file(files, `openapi-validators/${name}`),
    loadGeneratedModule(file(files, 'openapi-validators/runtime.js'))
  );
}

function sortedKeys(object: object): string[] {
  return Object.keys(object).sort((a, b) => a.localeCompare(b));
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
  const request = loadValidatorModule(files, 'updateThing.request.js');
  const response = loadValidatorModule(files, 'updateThing.response.js');
  const contracts = file(files, 'openapi-operation-contracts.ts');

  it('emits one module per operation and kind, a runtime and a manifest', () => {
    expect(
      files
        .map((candidate) => candidate.relativePath)
        .sort((a, b) => a.localeCompare(b))
    ).toEqual([
      'openapi-operation-contracts.ts',
      'openapi-validators/downloadThing.request.js',
      'openapi-validators/manifest.json',
      'openapi-validators/runtime.js',
      'openapi-validators/updateThing.request.js',
      'openapi-validators/updateThing.response.js'
    ]);
    expect(JSON.parse(file(files, 'openapi-validators/manifest.json'))).toEqual(
      {
        operations: {
          downloadThing: { request: ['p'], response: [] },
          updateThing: { request: ['b', 'p'], response: ['k', 'r'] }
        }
      }
    );
    expect(
      sortedKeys(loadValidatorModule(files, 'downloadThing.request.js'))
    ).toEqual(['p']);
    const requires = files
      .filter((candidate) =>
        /\.(request|response)\.js$/.test(candidate.relativePath)
      )
      .flatMap(
        (candidate) => candidate.content.match(/\brequire\([^)]*\)/g) ?? []
      );
    expect(new Set(requires)).toEqual(new Set(['require("./runtime")']));
  });

  it('emits request validators that stop at the first error', () => {
    expect(sortedKeys(request)).toEqual(['b', 'p']);
    expect(request.p({ path: { id: 1 }, query: {} })).toBe(true);
    expect(request.p({ path: { id: 'x' }, query: {} })).toBe(false);
    expect(request.b({})).toBe(false);
    expect(request.b({ name: 1, other: 2 })).toBe(false);
    expect(request.b.errors).toHaveLength(1);
  });

  it('emits response validators that report every error, raw responses excluded', () => {
    expect(sortedKeys(response)).toEqual(['k', 'r']);
    const valid = {
      id: 1,
      created_at: '2026-12-08T10:00:00.000Z',
      state: null,
      parent: { id: 2, created_at: '2026-12-08T10:00:00.000Z' }
    };
    expect(response.r(valid)).toBe(true);
    expect(response.r({ id: 1.5, created_at: 'yesterday', state: 'C' })).toBe(
      false
    );
    // id fails both type and int64; created_at its format; state the enum.
    expect(
      response.r.errors
        ?.map((error) => `${error.instancePath} ${error.keyword}`)
        .sort((a, b) => a.localeCompare(b))
    ).toEqual(['/created_at format', '/id format', '/id type', '/state enum']);
  });

  it('emits k, which lists the response keys the spec does not list', () => {
    const listKeys = response.k as unknown as OpenApiUnlistedKeysFunction;
    // ApiThing refers to itself through a nullable parent.
    expect(
      listKeys({
        id: 1,
        created_at: '2026-12-08T10:00:00.000Z',
        parent: { id: 2, created_at: 'x', extra: { deep: 1 } },
        other: 'value-not-for-logs',
        'not-an-identifier': 1
      })
    ).toEqual(['/parent/extra', '/other', '/<key>']);
    expect(listKeys({ id: 1, created_at: 'x' })).toEqual([]);
    expect(listKeys('not an object')).toEqual([]);
    const content = file(files, 'openapi-validators/updateThing.response.js');
    expect(content.match(/\brequire\([^)]*\)/g)).toEqual(
      expect.arrayContaining(['require("./runtime")'])
    );
    expect(content).toContain('"s":"ApiThing"');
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
    const params = loadValidatorModule(built, 'listThings.request.js').p;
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

/** Whether the operation documents a 2xx with an `application/json` body. */
function documentsJsonSuccess(
  spec: Parameters<typeof renderOpenApiValidatorFiles>[0],
  route: string,
  method: string
): boolean {
  const operation = (
    spec.paths as Record<
      string,
      Record<
        string,
        { responses?: Record<string, { content?: Record<string, unknown> }> }
      >
    >
  )[route]?.[method.toLowerCase()];
  return Object.entries(operation?.responses ?? {}).some(
    ([status, response]) =>
      /^2\d\d$/.test(status) && !!response.content?.['application/json']
  );
}

describe('committed generated routes', () => {
  const generatedDirectory = path.join(__dirname, 'src/generated/routes');
  const routes = fs.readFileSync(
    path.join(generatedDirectory, 'openapi-generated.routes.ts'),
    'utf8'
  );
  const contracts = Object.entries(openApiOperationContracts);
  const spec = yaml.load(
    fs.readFileSync(path.join(__dirname, 'openapi.yaml'), 'utf8')
  ) as Parameters<typeof renderOpenApiValidatorFiles>[0];
  // The validator directory is not committed; build it from the spec, write
  // it out and open it the way the API does.
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'openapi-validators-')
  );
  for (const generated of renderOpenApiValidatorFiles(spec)) {
    const target = path.join(
      directory,
      path.relative('openapi-validators', generated.relativePath)
    );
    fs.writeFileSync(target, generated.content);
  }
  const validators = openOpenApiValidators(
    directory,
    openApiOperationContracts
  );

  afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

  it('has a contract for every generated route', () => {
    const routeCount = routes.match(/^router\.\w+\(/gm)?.length ?? 0;
    expect(routeCount).toBeGreaterThan(0);
    expect(contracts).toHaveLength(routeCount);
  });

  it('has request and response modules that load for every operation', () => {
    for (const [operationId, contract] of contracts) {
      const request =
        contract.validatesParams || contract.body
          ? validators.load('request', operationId)
          : {};
      const response = contract.validatesResponse
        ? validators.load('response', operationId)
        : {};
      expect([operationId, sortedKeys(request), sortedKeys(response)]).toEqual([
        operationId,
        [contract.body && 'b', contract.validatesParams && 'p'].filter(Boolean),
        contract.validatesResponse ? ['k', 'r'] : []
      ]);
    }
    // A route that returns its result checks it, except a 204 that has no
    // body to check. A raw route checks it only when its one 2xx documents a
    // JSON body, so the CSV routes do not.
    const rawOperationIds = routes
      .split(/\n(?=router\.\w+\()/)
      .filter((route) => route.includes('runOpenApiRawOperation('))
      .map((route) => /openApiOperation\('([^']+)'\)/.exec(route)?.[1] ?? '');
    expect(rawOperationIds.length).toBeGreaterThan(0);
    for (const operationId of rawOperationIds) {
      const contract = openApiOperationContracts[operationId];
      expect([operationId, contract.validatesResponse]).toEqual([
        operationId,
        documentsJsonSuccess(spec, contract.route, contract.method)
      ]);
    }
    const noContentOperationIds = routes
      .split(/\n(?=router\.\w+\()/)
      .filter((route) =>
        /runOpenApiOperation\(req, res, .*, 204\);/.test(route)
      )
      .map((route) => /openApiOperation\('([^']+)'\)/.exec(route)?.[1] ?? '');
    for (const operationId of noContentOperationIds) {
      expect([
        operationId,
        contracts.find(([id]) => id === operationId)
      ]).toEqual([
        operationId,
        [operationId, expect.objectContaining({ validatesResponse: false })]
      ]);
    }
    expect(contracts.filter(([, c]) => c.validatesResponse).length).toBe(
      (routes.match(/runOpenApiOperation\(req, res/g)?.length ?? 0) -
        noContentOperationIds.length +
        rawOperationIds.filter(
          (operationId) =>
            openApiOperationContracts[operationId].validatesResponse
        ).length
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

describe('codeStringLiteral', () => {
  const tricky = fc
    .array(
      fc.constantFrom(
        '<',
        '>',
        '/',
        '\u2028',
        '\u2029',
        '"',
        '\\',
        '\n',
        'a',
        'é'
      )
    )
    .map((parts) => parts.join(''));

  it('reads back as the same string and holds no character unsafe in code', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), tricky), (value) => {
        const literal = codeStringLiteral(value);
        expect(JSON.parse(literal)).toBe(value);
        expect(literal).not.toMatch(/[<>/\u2028\u2029]/);
      })
    );
  });
});
