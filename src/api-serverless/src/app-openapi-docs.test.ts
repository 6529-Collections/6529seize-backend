import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';

/**
 * Wires the real API twice (no config, database, secrets or Redis): once with
 * the docs wired as before (openapi.yaml parsed and Swagger UI set up while
 * the app is wired) and once as now (both on the first request that serves
 * the document). Every docs and spec route must answer the same status,
 * headers and body bytes, and only those routes may parse the document.
 */

const mockApiDir = `${__dirname}/..`;
const mockParsedFiles: string[] = [];

// Under ts-jest, `import * as passport` drops the instance's methods.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

jest.mock('@/api/app-initialization', () => ({
  ...jest.requireActual('@/api/app-initialization'),
  createRetryableInitializer: ({ wire }: { wire: () => void }) => {
    let wiring: Promise<void> | null = null;
    return () => (wiring ??= Promise.resolve().then(wire));
  }
}));

// The OpenAPI documents are read relative to the API package directory: the
// real files are served, and every parse is counted.
jest.mock('@/api/openapi-spec-loader', () => {
  const actual = jest.requireActual('@/api/openapi-spec-loader');
  return {
    ...actual,
    parseOpenApiDocument: (raw: string, file = 'openapi.yaml') => {
      mockParsedFiles.push(file);
      return actual.parseOpenApiDocument(raw, file);
    },
    loadOpenApiSpec: (file: string) => {
      mockParsedFiles.push(file);
      return actual.loadOpenApiSpec(`${mockApiDir}/${file}`);
    }
  };
});

jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return {
    ...actual,
    readFileSync: (file: unknown, ...rest: unknown[]) =>
      file === 'openapi.yaml'
        ? actual.readFileSync(`${mockApiDir}/openapi.yaml`, ...rest)
        : actual.readFileSync(file, ...rest)
  };
});

/** The docs wiring before this change, with the same calls in the same order. */
function mockDocsWiredAtStart() {
  jest.doMock('@/api/openapi-docs', () => {
    const SwaggerUI = require('swagger-ui-express');
    return {
      computeOnFirstUse: <T>(compute: () => T) => {
        const value = compute();
        return () => value;
      },
      swaggerUiOnFirstUse: (
        getDocument: () => unknown,
        opts: unknown,
        options: unknown
      ) => [...SwaggerUI.serve, SwaggerUI.setup(getDocument(), opts, options)]
    };
  });
}

interface Step {
  readonly method: 'GET' | 'HEAD' | 'POST';
  readonly path: string;
  /** Sends the ETag the response of this earlier step carried. */
  readonly ifNoneMatchFrom?: number;
}

/**
 * Every docs and spec route, starting with the init script: a new container
 * can be asked for it before it has served the page that loads it.
 */
const DOCS_STEPS: Step[] = [
  { method: 'GET', path: '/docs/swagger-ui-init.js' },
  { method: 'GET', path: '/docs/' },
  { method: 'GET', path: '/docs' },
  { method: 'GET', path: '/docs/index.html' },
  { method: 'GET', path: '/docs/?url=https://example.org/spec.json' },
  { method: 'HEAD', path: '/docs/' },
  { method: 'POST', path: '/docs/' },
  { method: 'GET', path: '/docs/no-such-page' },
  { method: 'GET', path: '/docs/swagger-ui-init.js?v=1' },
  { method: 'GET', path: '/docs/swagger-ui.css' },
  { method: 'GET', path: '/docs/swagger-ui-bundle.js' },
  { method: 'GET', path: '/docs/swagger-ui-standalone-preset.js' },
  { method: 'GET', path: '/docs/favicon-32x32.png' },
  { method: 'GET', path: '/docs/favicon-16x16.png' },
  { method: 'GET', path: '/docs/package.json' },
  { method: 'GET', path: '/docs/swagger-ui-bundle.js', ifNoneMatchFrom: 10 },
  { method: 'GET', path: '/openapi.json' },
  { method: 'HEAD', path: '/openapi.json' },
  { method: 'GET', path: '/openapi.json', ifNoneMatchFrom: 16 },
  { method: 'GET', path: '/openapi.yaml' },
  { method: 'HEAD', path: '/openapi.yaml' },
  { method: 'GET', path: '/openapi.yaml', ifNoneMatchFrom: 19 },
  { method: 'POST', path: '/openapi.json' }
];

/** Requests that do not serve the document. */
const ORDINARY_STEPS: Step[] = [
  { method: 'GET', path: '/favicon.svg' },
  { method: 'GET', path: '/api/no-such-route' },
  { method: 'GET', path: '/oracle/docs/swagger-ui-init.js' }
];

/** Headers that differ between any two requests. */
const PER_REQUEST_HEADERS = new Set(['date', 'x-request-id']);

interface Answer {
  readonly step: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bodyBytes: number;
  readonly bodySha256: string;
  readonly body: Buffer;
}

function answeredHeaders(headers: Headers): Record<string, string> {
  const kept: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (!PER_REQUEST_HEADERS.has(name)) {
      kept[name] = value;
    }
  });
  return kept;
}

async function answer(baseUrl: string, steps: Step[]): Promise<Answer[]> {
  const answers: Answer[] = [];
  for (const step of steps) {
    const headers: Record<string, string> = {};
    if (step.ifNoneMatchFrom !== undefined) {
      headers['if-none-match'] = answers[step.ifNoneMatchFrom].headers.etag;
    }
    const response = await fetch(`${baseUrl}${step.path}`, {
      method: step.method,
      headers,
      redirect: 'manual'
    });
    const body = Buffer.from(await response.arrayBuffer());
    answers.push({
      step: `${step.method} ${step.path}`,
      status: response.status,
      headers: answeredHeaders(response.headers),
      bodyBytes: body.length,
      bodySha256: createHash('sha256').update(body).digest('hex'),
      body
    });
  }
  return answers;
}

interface Run {
  /** Files parsed while the app was wired. */
  readonly parsedWhileWiring: string[];
  /** Files parsed by the ordinary requests. */
  readonly parsedByOrdinary: string[];
  /** Files parsed by the docs and spec requests. */
  readonly parsedByDocs: string[];
  readonly ordinary: Answer[];
  readonly docs: Answer[];
}

/** Wires the real app in its own module registry and sends every step. */
async function run(docsWiredAtStart: boolean): Promise<Run> {
  let result: Run | undefined;
  await jest.isolateModulesAsync(async () => {
    if (docsWiredAtStart) {
      mockDocsWiredAtStart();
    } else {
      jest.dontMock('@/api/openapi-docs');
    }
    // Outside local mode wireApp calls app.listen; the test serves its own.
    const express = require('express');
    const listen = jest
      .spyOn(express.application, 'listen')
      .mockImplementation(() => undefined);
    const api = require('@/api/app');
    mockParsedFiles.length = 0;
    await api.ensureInitialized();
    const parsedWhileWiring = mockParsedFiles.splice(0);
    const app: Express = api.app;
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const ordinary = await answer(baseUrl, ORDINARY_STEPS);
      const parsedByOrdinary = mockParsedFiles.splice(0);
      const docs = await answer(baseUrl, DOCS_STEPS);
      const parsedByDocs = mockParsedFiles.splice(0);
      result = {
        parsedWhileWiring,
        parsedByOrdinary,
        parsedByDocs,
        ordinary,
        docs
      };
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      listen.mockRestore();
    }
  });
  if (!result) {
    throw new Error('The app did not run');
  }
  return result;
}

const withoutBody = ({ body: _body, ...rest }: Answer) => rest;

describe('OpenAPI docs and spec routes of the real API', () => {
  let before: Run;
  let after: Run;

  const nodeEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    // In local mode wireApp serves on the API port itself.
    process.env.NODE_ENV = 'openapi-docs-test';
    before = await run(true);
    after = await run(false);
  }, 120_000);

  afterAll(() => {
    process.env.NODE_ENV = nodeEnv;
  });

  it('parsed openapi.yaml while wiring before, and does not now', () => {
    expect(before.parsedWhileWiring).toEqual(['openapi.yaml']);
    expect(after.parsedWhileWiring).toEqual([]);
  });

  it('does not parse openapi.yaml for requests that do not serve it', () => {
    expect(after.parsedByOrdinary).toEqual([]);
    expect(after.ordinary.map(withoutBody)).toEqual(
      before.ordinary.map(withoutBody)
    );
  });

  it('parses openapi.yaml once, on the first request that serves it', () => {
    expect(before.parsedByDocs).toEqual([]);
    expect(after.parsedByDocs).toEqual(['openapi.yaml']);
  });

  it('answers every docs and spec route with the same status, headers and bytes', () => {
    expect(after.docs.map(withoutBody)).toEqual(before.docs.map(withoutBody));
    after.docs.forEach((answered, index) => {
      expect(answered.body.equals(before.docs[index].body)).toBe(true);
    });
  });

  it('serves the API document, not the oracle one, in the first init script', () => {
    const [initScript] = after.docs;
    expect(initScript.status).toBe(200);
    expect(initScript.body.toString()).toContain('"title": "6529.io API"');
    expect(initScript.body.toString()).not.toContain('6529 Oracle TDH API');
    const json = after.docs.find(({ step }) => step === 'GET /openapi.json');
    expect(JSON.parse(String(json?.body)).info.title).toBe('6529.io API');
  });
});
