import * as path from 'node:path';
import * as ts from 'typescript';
import {
  generateOpenApiRouteFiles,
  OpenApiDocument
} from './generate-openapi-routes';

// Type-checks a generated routes file against the real Express types, with
// small stand-ins for the repo modules it imports. The middleware stand-ins
// are typed like the real ones that clash with a typed route request:
// anonymousWaveResponseCache() takes a plain `Request`, and an inline header
// middleware has no types of its own.

const VIRTUAL = path.join(__dirname, '__virtual_routes__');

const STUBS: Record<string, string> = {
  '@/api/async.router': `import { Router } from 'express';
export declare function asyncRouter(): Router;`,
  '@/api/api-response': `export interface ErrorResponse { error: string }
export type ApiResponse<T> = T | ErrorResponse;`,
  '@/api/auth/auth': `import { RequestHandler } from 'express';
export declare function needsAuthenticatedUser(): RequestHandler<any, any, any, any>;
export declare function maybeAuthenticatedUser(): RequestHandler<any, any, any, any>;`,
  '@/api/request-cache': `import { RequestHandler } from 'express';
export declare function cacheRequest(options?: unknown): RequestHandler<any, any, any, any, any>;`,
  '@/time': `export declare class Time { static seconds(value: number): Time }`,
  '@/api/openapi-validation/openapi-route-validation': `import { Request, RequestHandler, Response } from 'express';
export declare function openApiOperation(operationId: string): RequestHandler<any, any, any, any>;
export declare function runOpenApiOperation<ResBody>(req: Request<any, any, any, any, any>, res: Response<ResBody>, handler: () => Promise<ResBody> | ResBody): Promise<void>;
export declare function runOpenApiRawOperation(req: Request<any, any, any, any, any>, res: Response<any>, handler: () => unknown): Promise<void>;`,
  '@/api/generated/models/ApiThing': `export interface ApiThing { id: string }`,
  things: `import { GetThingRequest, GetThingResponse } from './operations';
export declare function handle(req: GetThingRequest): Promise<GetThingResponse>;`,
  middleware: `import { NextFunction, Request, RequestHandler, Response } from 'express';
export declare function typedCache(): (req: Request, res: Response, next: NextFunction) => void;
export declare function requireRole(message: string): RequestHandler<any, any, any, any, any>;
export declare function untypedCheck(req: any, _res: any, next: any): void;
export declare function typedCheck(req: Request, res: Response, next: NextFunction): Promise<void>;`
};

const COMPILER_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  esModuleInterop: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2020,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  types: ['node']
};

function virtualPathOf(moduleName: string): string {
  return path.join(VIRTUAL, `${moduleName.replace(/[@/]/g, '_')}.ts`);
}

/** Type errors in the generated routes file, as `TS<code>: <message>`. */
function typeErrorsOf(routes: string, operations: string): string[] {
  const files = new Map<string, string>([
    [path.join(VIRTUAL, 'openapi-generated.routes.ts'), routes],
    [path.join(VIRTUAL, 'operations.ts'), operations],
    ...Object.entries(STUBS).map(
      ([name, code]) => [virtualPathOf(name), code] as [string, string]
    )
  ]);
  const host = ts.createCompilerHost(COMPILER_OPTIONS);
  const readFile = host.readFile.bind(host);
  host.readFile = (fileName) => files.get(fileName) ?? readFile(fileName);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => files.has(fileName) || fileExists(fileName);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion) => {
    const virtual = files.get(fileName);
    return virtual === undefined
      ? getSourceFile(fileName, languageVersion)
      : ts.createSourceFile(fileName, virtual, languageVersion, true);
  };
  host.resolveModuleNames = (moduleNames, containingFile) =>
    moduleNames.map((moduleName) => {
      const stub =
        moduleName === './operations'
          ? path.join(VIRTUAL, 'operations.ts')
          : virtualPathOf(moduleName);
      if (files.has(stub)) {
        return { resolvedFileName: stub, extension: ts.Extension.Ts };
      }
      // Real packages (express and its types) resolve from this folder.
      return ts.resolveModuleName(
        moduleName,
        containingFile.startsWith(VIRTUAL)
          ? path.join(__dirname, 'index.ts')
          : containingFile,
        COMPILER_OPTIONS,
        ts.sys
      ).resolvedModule;
    });
  const routesPath = path.join(VIRTUAL, 'openapi-generated.routes.ts');
  const program = ts.createProgram([routesPath], COMPILER_OPTIONS, host);
  return ts
    .getPreEmitDiagnostics(program, program.getSourceFile(routesPath))
    .map(
      (diagnostic) =>
        `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(
          diagnostic.messageText,
          ' '
        )}`
    );
}

const SECURITY: Record<string, unknown[]> = {
  required: [{ bearerAuth: [] }],
  optional: [{ bearerAuth: [] }, {}],
  none: []
};

function documentOf(openApiPath: string, router: Record<string, unknown>) {
  return {
    [openApiPath]: {
      get: {
        operationId: 'getThing',
        security: SECURITY[(router.auth as string | undefined) ?? 'none'],
        'x-6529-router': {
          enabled: true,
          handler: { import: 'things', name: 'handle' },
          ...router
        },
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
        ],
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiThing' }
              }
            }
          }
        }
      }
    }
  };
}

function generate(router: Record<string, unknown>) {
  const files = generateOpenApiRouteFiles({
    paths: documentOf('/things/{id}', router)
  } as OpenApiDocument);
  const content = (relativePath: string) =>
    files.find((file) => file.relativePath === relativePath)?.content ?? '';
  return {
    routes: content('openapi-generated.routes.ts'),
    operations: content('operations.ts')
  };
}

const EVERY_KEY = {
  auth: 'optional',
  headers: {
    beforeAuth: { 'Cache-Control': 'private, no-store' },
    afterAuth: { 'X-Robots-Tag': 'noindex' }
  },
  middleware: {
    beforeAuth: [{ import: 'middleware', name: 'typedCheck' }],
    afterAuth: [
      { import: 'middleware', name: 'requireRole', args: ['Admins only'] },
      { import: 'middleware', name: 'untypedCheck' }
    ]
  },
  cache: { middleware: { import: 'middleware', name: 'typedCache', args: [] } }
};

describe('generated route middleware types', () => {
  it('type-checks a route with headers, middleware and a custom cache', () => {
    const { routes, operations } = generate(EVERY_KEY);
    expect(typeErrorsOf(routes, operations)).toEqual([]);
  });

  it('type-checks the same route without the keys', () => {
    const { routes, operations } = generate({ auth: 'optional', cache: true });
    expect(routes).not.toContain('RouteMiddleware');
    expect(typeErrorsOf(routes, operations)).toEqual([]);
  });

  it('bites: without the cast the typed middleware and the inline header fail', () => {
    const { routes, operations } = generate(EVERY_KEY);
    const errors = typeErrorsOf(
      routes.replace(/ as RouteMiddleware/g, ''),
      operations
    );
    expect(errors.some((error) => error.startsWith('TS2769:'))).toBe(true);
    expect(errors.some((error) => error.startsWith('TS7006:'))).toBe(true);
  });
});
