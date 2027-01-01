import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  OPENAPI_VALIDATORS_MANIFEST,
  openOpenApiValidators
} from '@/api/openapi-validation/openapi-validator-files';
import type { OpenApiOperationContract } from '@/api/openapi-validation/openapi-validation.types';

function contract(
  overrides: Partial<OpenApiOperationContract> = {}
): OpenApiOperationContract {
  return {
    method: 'GET',
    route: '/things/{id}',
    statusCodes: ['200'],
    params: [],
    validatesParams: true,
    validatesResponse: true,
    ...overrides
  };
}

const contracts = {
  getThing: contract(),
  putThing: contract({ method: 'PUT', body: { required: true } }),
  getThingCsv: contract({ validatesResponse: false })
};

const manifest = {
  operations: {
    getThing: { request: ['p'], response: ['k', 'r'] },
    putThing: { request: ['b', 'p'], response: ['k', 'r'] },
    getThingCsv: { request: ['p'], response: [] }
  }
};

const validate = () => true;
const listKeys = () => [];

describe('openOpenApiValidators', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-validators-'));
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  function writeManifest(content: unknown): void {
    fs.writeFileSync(
      path.join(directory, OPENAPI_VALIDATORS_MANIFEST),
      JSON.stringify(content)
    );
  }

  it('counts the validators and loads a module only when asked', () => {
    writeManifest(manifest);
    const requireModule = jest.fn((file: string) =>
      file.endsWith('.request.js')
        ? { p: validate, b: validate }
        : { r: validate, k: listKeys }
    );
    const validators = openOpenApiValidators(
      directory,
      contracts,
      requireModule
    );
    // `k` is not counted as a validator.
    expect(validators.requestValidators).toBe(4);
    expect(validators.responseValidators).toBe(2);
    expect(requireModule).not.toHaveBeenCalled();
    expect(validators.load('request', 'putThing')).toEqual({
      p: validate,
      b: validate
    });
    expect(requireModule.mock.calls).toEqual([
      [path.join(directory, 'putThing.request.js')]
    ]);
  });

  it('fails when the directory or its manifest is missing', () => {
    expect(() => openOpenApiValidators(directory, contracts)).toThrow(
      expect.objectContaining({ code: 'ENOENT' })
    );
    expect(() =>
      openOpenApiValidators(path.join(directory, 'missing'), contracts)
    ).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    writeManifest({});
    expect(() => openOpenApiValidators(directory, contracts)).toThrow(
      'manifest has no operations'
    );
  });

  it.each([
    ['an operation missing', { getThing: manifest.operations.getThing }],
    [
      'an operation it does not know',
      { ...manifest.operations, other: { request: [], response: [] } }
    ],
    [
      'a validator the contract does not have',
      {
        ...manifest.operations,
        getThingCsv: { request: ['p'], response: ['r'] }
      }
    ],
    [
      'a validator missing',
      {
        ...manifest.operations,
        putThing: { request: ['p'], response: ['k', 'r'] }
      }
    ],
    [
      'a response module without k',
      { ...manifest.operations, getThing: { request: ['p'], response: ['r'] } }
    ]
  ])('fails when the manifest has %s', (_case, operations) => {
    writeManifest({ operations });
    expect(() => openOpenApiValidators(directory, contracts)).toThrow(
      'do not match the operation contracts'
    );
  });

  it('fails on an operationId that is not an identifier', () => {
    writeManifest({
      operations: {
        ...manifest.operations,
        '../getThing': { request: ['p'], response: ['k', 'r'] }
      }
    });
    expect(() =>
      openOpenApiValidators(directory, {
        ...contracts,
        '../getThing': contract()
      })
    ).toThrow('invalid operationId');
  });

  it('refuses modules the contracts do not have, and incomplete modules', () => {
    writeManifest(manifest);
    const requireModule = jest.fn(() => ({ p: validate }));
    const validators = openOpenApiValidators(
      directory,
      contracts,
      requireModule
    );
    expect(() => validators.load('response', 'getThingCsv')).toThrow(
      'no response module'
    );
    expect(() => validators.load('request', 'unknown')).toThrow(
      'no request module'
    );
    expect(() => validators.load('request', '../getThing')).toThrow(
      'no request module'
    );
    expect(() => validators.load('request', 'putThing')).toThrow(
      'incomplete request module'
    );
    expect(requireModule).toHaveBeenCalledTimes(1);
  });

  it('refuses a response module whose k is not a function', () => {
    writeManifest(manifest);
    const validators = openOpenApiValidators(directory, contracts, () => ({
      r: validate,
      k: 'not a function'
    }));
    expect(() => validators.load('response', 'getThing')).toThrow(
      'incomplete response module'
    );
  });
});
