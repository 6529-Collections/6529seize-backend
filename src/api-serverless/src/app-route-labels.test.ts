import { writeFileSync } from 'node:fs';
import type { Express } from 'express';
import { listRouteTemplates, listTrackedRoutes } from '@/api/route-templates';

/**
 * Wires the real API's routers (no config, database, secrets or Redis) and
 * checks the route labels its requests can get. With API_ROUTE_LABELS_FILE
 * set, also writes every label, one per line, sorted by code point. Also
 * checks that wiring turns two-phase websocket fan-out on for the API.
 */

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
// The OpenAPI documents are read relative to the API package directory.
jest.mock('@/api/openapi-spec-loader', () => {
  const document = { openapi: '3.0.3', info: { title: 'test' }, paths: {} };
  return {
    parseOpenApiDocument: () => document,
    loadOpenApiSpec: () => ({ raw: '', document })
  };
});
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return {
    ...actual,
    readFileSync: (file: unknown, ...rest: unknown[]) =>
      file === 'openapi.yaml'
        ? 'openapi: 3.0.3\n'
        : actual.readFileSync(file, ...rest)
  };
});

interface AppLayer {
  readonly handle: unknown;
  readonly regexp: { readonly fast_slash?: boolean };
}

describe('route labels of the real API', () => {
  const nodeEnv = process.env.NODE_ENV;
  let app: Express;
  let listen: jest.SpyInstance;
  let enableTwoPhaseFanout: jest.SpyInstance;

  beforeAll(async () => {
    // Outside local mode wireApp calls app.listen; the test never serves.
    process.env.NODE_ENV = 'route-labels-test';
    const express = require('express');
    listen = jest
      .spyOn(express.application, 'listen')
      .mockImplementation(() => undefined);
    const { wsListenersNotifier } = require('@/api/ws/ws-listeners-notifier');
    enableTwoPhaseFanout = jest.spyOn(
      wsListenersNotifier,
      'enableTwoPhaseFanout'
    );
    const api = require('@/api/app');
    await api.ensureInitialized();
    app = api.app;
  });

  afterAll(() => {
    process.env.NODE_ENV = nodeEnv;
    listen.mockRestore();
    enableTwoPhaseFanout.mockRestore();
  });

  it('wires every router without serving', () => {
    expect(listen).toHaveBeenCalledTimes(1);
    expect(listTrackedRoutes().length).toBeGreaterThan(100);
  });

  // Without this the API sends every frame inside the request again: no
  // error, only slower posts and reactions.
  it('turns two-phase websocket fan-out on for the API process', () => {
    expect(enableTwoPhaseFanout).toHaveBeenCalledTimes(1);
  });

  it('gives every route registered with a string path its own label', () => {
    const routes = listTrackedRoutes();
    // Requests ending in a route registered with a non-string path are
    // labelled `(unmatched)`. Each one is listed here on purpose.
    expect(
      routes
        .filter(({ labels }) => labels.length === 0)
        .map(({ methods, path }) => ({ methods, path }))
    ).toEqual([
      { methods: ['GET'], path: ['/notifications', '/v2/notifications'] }
    ]);
    const labels = routes.reduce<string[]>(
      (all, route) => all.concat(route.labels),
      []
    );
    const duplicates = labels.filter(
      (label, index) => labels.indexOf(label) !== index
    );
    expect(duplicates).toEqual([]);
    expect(listRouteTemplates()).toEqual(
      labels.slice().sort((left, right) => (left < right ? -1 : 1))
    );
    const file = process.env.API_ROUTE_LABELS_FILE;
    if (file) {
      writeFileSync(file, `${listRouteTemplates().join('\n')}\n`);
    }
  });

  it('builds every label from the one router mounted at the root of the app', () => {
    const roots = listTrackedRoutes().map(({ root }) => root);
    const [root] = roots;
    expect(roots.every((candidate) => candidate === root)).toBe(true);
    const appLayers = (app as unknown as { _router: { stack: AppLayer[] } })
      ._router.stack;
    expect(
      appLayers
        .filter((layer) => layer.handle === root)
        .map((layer) => layer.regexp.fast_slash)
    ).toEqual([true]);
  });

  it('labels the documented examples', () => {
    expect(listRouteTemplates()).toEqual(
      expect.arrayContaining([
        'GET /',
        'GET /api',
        'GET /api/delegations',
        'GET /api/identities/:identity_key',
        'GET /api/profiles/:identity/cic/overview',
        'GET /openapi.json',
        'GET /openapi.yaml'
      ])
    );
  });

  it('keeps labels valid as CloudWatch dimension values', () => {
    const labels = listRouteTemplates();
    expect(
      labels.filter(
        (label) =>
          !/^(?:GET|POST|PUT|PATCH|DELETE) \/[\x21-\x7e]*$/.test(label) ||
          label.length > 1024
      )
    ).toEqual([]);
  });
});
