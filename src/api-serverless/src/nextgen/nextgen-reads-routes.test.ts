import { Server } from 'node:http';

// Generated routes build their auth middleware on import; no auth runs here.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

jest.mock('@/redis', () => ({
  redisGet: jest.fn(async () => null),
  redisSetJson: jest.fn(async () => undefined)
}));

import express from 'express';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import * as db from '@/api/nextgen/nextgen.db-api';
import nextgenRoutes from '@/api/nextgen/nextgen.routes';
import { PageSortDirection } from '@/api/page-request';
import { redisGet } from '@/redis';

// Mounted as in production: the hand-wired NextGen router first.
function createTestApp() {
  const app = express();
  app.use('/api/nextgen', nextgenRoutes);
  app.use('/api', generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/nextgen${path}`
    );
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const page = (data: unknown[], next: unknown = false) => ({
  count: data.length,
  page: 1,
  next,
  data
});

describe('NextGen reads on the generated router', () => {
  afterEach(() => jest.restoreAllMocks());

  it('answers a collection id that is not a number with 400 before the cache', async () => {
    const tokens = jest.spyOn(db, 'fetchNextGenCollectionTokens');
    jest.mocked(redisGet).mockClear();

    await expect(get('/collections/abc/tokens')).resolves.toEqual({
      status: 400,
      body: { error: 'Collection ID must be a number.' }
    });
    expect(redisGet).not.toHaveBeenCalled();
    expect(tokens).not.toHaveBeenCalled();
  });

  it('passes the collection tokens query on as the hand-wired route did', async () => {
    const tokens = jest
      .spyOn(db, 'fetchNextGenCollectionTokens')
      .mockResolvedValue(page([{ id: 1 }], 'true') as never);

    const response = await get(
      '/collections/5/tokens?traits=a,b&sort=rarity_score&sort_direction=desc&show_normalised=true&listed=false&page_size=10'
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      data: [{ id: 1 }],
      next: expect.stringContaining('page=2')
    });
    expect(tokens).toHaveBeenCalledWith(
      5,
      10,
      1,
      ['a', 'b'],
      db.TokensSort.RARITY_SCORE,
      PageSortDirection.DESC,
      true,
      false,
      db.ListedType.NOT_LISTED
    );
  });

  it('refuses a repeated collection tokens sort_direction with 400 before the query', async () => {
    // It used to fail with a TypeError, a 500; rule 5 makes it a 400.
    const tokens = jest.spyOn(db, 'fetchNextGenCollectionTokens');

    await expect(
      get('/collections/5/tokens?sort_direction=asc&sort_direction=desc')
    ).resolves.toEqual({
      status: 400,
      body: { error: 'sort_direction must be a single value' }
    });
    expect(tokens).not.toHaveBeenCalled();
  });

  it('answers 404 with an empty body for allowlist phases of a non-numeric collection', async () => {
    const phases = jest.spyOn(db, 'fetchAllowlistPhasesForCollection');
    await expect(get('/allowlist_phases/abc')).resolves.toEqual({
      status: 404,
      body: {}
    });
    expect(phases).not.toHaveBeenCalled();
  });

  it('sends allowlist phases as a plain array', async () => {
    jest
      .spyOn(db, 'fetchAllowlistPhasesForCollection')
      .mockResolvedValue([{ phase: 'p1' }]);
    await expect(get('/allowlist_phases/3')).resolves.toEqual({
      status: 200,
      body: [{ phase: 'p1' }]
    });
  });

  it('maps the collections status filter and leaves an unknown one out', async () => {
    const collections = jest
      .spyOn(db, 'fetchNextGenCollections')
      .mockResolvedValue(page([]) as never);

    await get('/collections?status=live');
    await get('/collections?status=minting');

    expect(collections).toHaveBeenNthCalledWith(1, 50, 1, 'live');
    expect(collections).toHaveBeenNthCalledWith(2, 50, 1, null);
  });

  it('keeps the token id and trait checks of the collection reads', async () => {
    await expect(get('/collections/5/logs/x')).resolves.toEqual({
      status: 400,
      body: { error: 'Token ID must be a number.' }
    });
    await expect(get('/collections/5/ultimate_trait_set')).resolves.toEqual({
      status: 400,
      body: { error: 'Traits must be supplied.' }
    });
  });

  it('groups and orders collection traits as before', async () => {
    jest.spyOn(db, 'fetchNextGenCollectionTraits').mockResolvedValue([
      { trait: 'Hat', value: 'b', count: 2 },
      { trait: 'Hat', value: 'a', count: 2 },
      { trait: 'Eyes', value: 'x', count: 1 }
    ] as never);

    await expect(get('/collections/5/traits')).resolves.toEqual({
      status: 200,
      body: [
        {
          trait: 'Hat',
          values: ['a', 'b'],
          value_counts: [
            { key: 'a', count: 2 },
            { key: 'b', count: 2 }
          ]
        },
        { trait: 'Eyes', values: ['x'], value_counts: [{ key: 'x', count: 1 }] }
      ]
    });
  });

  it('passes one trait set search on and answers 500 for a repeated one', async () => {
    const traitSets = jest
      .spyOn(db, 'fetchNextGenCollectionTraitSets')
      .mockResolvedValue(page([]) as never);

    await expect(
      get('/collections/5/trait_sets/Hat?search=punk6529')
    ).resolves.toEqual({ status: 200, body: page([]) });
    expect(traitSets).toHaveBeenCalledWith(5, 'Hat', 50, 1, 'punk6529');

    // The ENS lookup failed on a repeated search with a 500; it still does,
    // before the lookup.
    traitSets.mockClear();
    await expect(
      get('/collections/5/trait_sets/Hat?search=a&search=b')
    ).resolves.toEqual({
      status: 500,
      body: { error: 'Something went wrong...' }
    });
    expect(traitSets).not.toHaveBeenCalled();
  });

  it('passes the TDH filters on as raw strings', async () => {
    const tdh = jest
      .spyOn(db, 'fetchNextGenTokenTDH')
      .mockResolvedValue(page([]) as never);
    await get('/tdh?consolidation_key=0xa-0xb&token_id=1,2');
    expect(tdh).toHaveBeenCalledWith('0xa-0xb', '1,2', 50, 1);
  });

  it('sends the featured collection row as it is', async () => {
    jest
      .spyOn(db, 'fetchFeaturedCollection')
      .mockResolvedValue({ id: 1, name: 'Pebbles' });
    await expect(get('/featured')).resolves.toEqual({
      status: 200,
      body: { id: 1, name: 'Pebbles' }
    });
  });
});
