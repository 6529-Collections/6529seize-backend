import { buildOpenApiValidation } from './generate-openapi-validators';

// Extension A: the response validator is compiled from the documented
// success response the route sends, not only from a 200.

const document = {
  components: {
    schemas: {
      ApiThing: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'integer' } }
      }
    }
  }
};

const thing = {
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/ApiThing' }
    }
  }
};

function evaluateModule(code: string, runtime?: unknown): any {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    () => runtime
  );
  return module.exports;
}

const source = (
  operationId: string,
  successStatus: string | undefined,
  responses: Record<string, unknown>
) => ({
  operationId,
  method: 'post',
  openApiPath: `/${operationId}`,
  responseMode: 'json' as const,
  successStatus,
  operation: { responses }
});

describe('buildOpenApiValidation: documented success status', () => {
  const build = buildOpenApiValidation(document, [
    source('createThing', '201', { '201': thing, '400': {} }),
    source('acceptThing', '202', { '202': thing }),
    source('deleteThing', '204', { '204': {}, '404': {} }),
    source('getThing', undefined, { '200': thing, '201': thing }),
    source('createOtherThing', undefined, { '201': thing, '400': {} })
  ]);
  const runtime = evaluateModule(build.runtimeCode);
  const responseValidator = (operationId: string) =>
    evaluateModule(build.modules[operationId]?.response ?? '', runtime).r;

  it('validates the body of a 201 or 202 against that response', () => {
    for (const operationId of ['createThing', 'acceptThing']) {
      const validate = responseValidator(operationId);
      expect(validate({ id: 1 })).toBe(true);
      expect(validate({ id: 'x' })).toBe(false);
    }
  });

  it('has no response validator for a 204', () => {
    expect(build.manifest.operations.deleteThing).toEqual({
      request: [],
      response: []
    });
  });

  it('finds the one documented 2xx when no success status is given', () => {
    expect(responseValidator('createOtherThing')({ id: 1 })).toBe(true);
    expect(responseValidator('createOtherThing')({ id: 'x' })).toBe(false);
  });

  it('uses the 200 when no success status is given and one is documented', () => {
    expect(build.manifest.operations.getThing).toEqual({
      request: [],
      response: ['k', 'r']
    });
    expect(responseValidator('getThing')({ id: 'x' })).toBe(false);
  });

  it('keeps every documented status in the contract', () => {
    expect(build.contracts.createThing.statusCodes).toEqual(['201', '400']);
    expect(build.contracts.deleteThing.statusCodes).toEqual(['204', '404']);
    expect(build.contracts.deleteThing.validatesResponse).toBe(false);
  });
});
