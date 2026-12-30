import { Server } from 'node:http';

jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

// Signed in when the request names a wallet; 401 otherwise, as
// needsAuthenticatedUser answers. The wallet's profile is `profile-6529`.
jest.mock('@/api/auth/auth', () => {
  const { UnauthorisedException } = jest.requireActual('@/exceptions');
  const { AuthenticationContext } = jest.requireActual('@/auth-context');
  return {
    ...jest.requireActual('@/api/auth/auth'),
    needsAuthenticatedUser:
      () =>
      (
        req: { headers: Record<string, string>; user?: unknown },
        _res: unknown,
        next: (err?: unknown) => void
      ) => {
        const wallet = req.headers['x-test-wallet'];
        if (!wallet) {
          next(new UnauthorisedException('Needs authentication'));
          return;
        }
        req.user = { wallet };
        next();
      },
    getAuthenticationContext: jest.fn(
      async (req: { headers: Record<string, string> }) =>
        new AuthenticationContext({
          authenticatedWallet: req.headers['x-test-wallet'],
          authenticatedProfileId: 'profile-6529',
          roleProfileId: null,
          activeProxyActions: []
        })
    )
  };
});

import express, { NextFunction, Request, Response } from 'express';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { sendApiError } from '@/api/api-error-middleware';
import { ApiCompliantException } from '@/exceptions';
import { profileCmsRollout } from '@/profile-cms/profile-cms-identity-freeze';
import { cmsDb, CmsPublishedSiteRow, CmsSiteRow } from './cms.db';
import { getCmsPackageHash, hashCmsJson } from './cms.hashing';

// The JSON parser and the routes, mounted as in production.
function createTestApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      sendApiError(err, res);
      return;
    }
    next(err);
  });
  return app;
}

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: Headers; text: string }> {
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
      `http://127.0.0.1:${address.port}/api${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
      }
    );
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text()
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const WALLET = '0x0000000000000000000000000000000000006529';
const SIGNED_IN = { 'x-test-wallet': WALLET };

function packageRequest() {
  const payload = { schema: '6529.cms.payload.v1', blocks: [] };
  const storage = [
    { provider: 'ipfs', uri: 'ipfs://bafyexample', pinned: true }
  ];
  const signature = { signature_type: 'fixture', signature: '0xsignature' };
  const withoutHash = {
    schema: '6529.cms.package.v1',
    payload_hash: hashCmsJson(payload),
    package_hash: null,
    payload,
    signature,
    storage
  };
  const packageJson = {
    ...withoutHash,
    package_hash: getCmsPackageHash(withoutHash)
  };
  return {
    package_hash: packageJson.package_hash,
    payload_hash: packageJson.payload_hash,
    schema: '6529.cms.package.v1',
    title: 'Collected Signals',
    static_path: '/punk6529/index.html',
    canonical_url: 'https://6529.io/punk6529/index.html',
    package_json: packageJson,
    storage,
    signature
  };
}

function siteRow(overrides: Partial<CmsSiteRow> = {}): CmsSiteRow {
  return {
    id: 'site-1',
    owner_profile_id: 'profile-6529',
    slug: 'home',
    title: 'Home',
    description: null,
    primary_package_hash: null,
    primary_static_path: null,
    created_at: 1,
    updated_at: 1,
    created_by_wallet: WALLET,
    updated_by_wallet: null,
    ...overrides
  };
}

function publishedSiteRow(): CmsPublishedSiteRow {
  const request = packageRequest();
  return {
    site: siteRow({
      primary_package_hash: request.package_hash,
      primary_static_path: request.static_path
    }),
    published_package: {
      package_hash: request.package_hash,
      payload_hash: request.payload_hash,
      schema: request.schema,
      site_id: 'site-1',
      owner_profile_id: 'profile-6529',
      title: request.title,
      description: null,
      static_path: request.static_path,
      canonical_url: request.canonical_url,
      package_json: JSON.stringify(request.package_json),
      storage_json: JSON.stringify(request.storage),
      signature_json: JSON.stringify(request.signature),
      published_at: 2,
      published_by_wallet: WALLET
    }
  } as unknown as CmsPublishedSiteRow;
}

function writesOpen(features: { frozen: boolean; chain: boolean }) {
  jest
    .spyOn(profileCmsRollout, 'isIdentityFreezeOn')
    .mockReturnValue(features.frozen);
  jest
    .spyOn(profileCmsRollout, 'isProfileCmsChainPointerEnabled')
    .mockReturnValue(features.chain);
}

const WRITES = [
  ['POST /cms/sites', '/cms/sites', () => ({ slug: 'home', title: 'Home' })],
  [
    'POST /cms/sites/:site_id/published-packages',
    '/cms/sites/site-1/published-packages',
    packageRequest
  ]
] as const;

describe('legacy CMS writes on the generated router', () => {
  afterEach(() => jest.restoreAllMocks());

  it('creates a site: 201 with the new site', async () => {
    writesOpen({ frozen: false, chain: false });
    jest.spyOn(cmsDb, 'findSiteByOwnerAndSlug').mockResolvedValue(null);
    jest.spyOn(cmsDb, 'countSitesByOwner').mockResolvedValue(0);
    const createSite = jest.spyOn(cmsDb, 'createSite').mockResolvedValue();

    const response = await post(
      '/cms/sites',
      { slug: ' Home ', title: ' Home ', description: null },
      SIGNED_IN
    );

    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    const site = createSite.mock.calls[0][0];
    expect(site).toMatchObject({
      owner_profile_id: 'profile-6529',
      slug: 'home',
      title: 'Home',
      description: null,
      created_by_wallet: WALLET
    });
    expect(JSON.parse(response.text)).toEqual({
      id: site.id,
      owner_profile_id: 'profile-6529',
      slug: 'home',
      title: 'Home',
      description: null,
      primary_package_hash: null,
      primary_static_path: null,
      created_at: site.created_at,
      updated_at: site.updated_at
    });
  });

  it('publishes a package: 201 with the primary published site', async () => {
    writesOpen({ frozen: false, chain: false });
    jest.spyOn(cmsDb, 'findSiteById').mockResolvedValue(siteRow());
    jest.spyOn(cmsDb, 'findPublishedPackageByHash').mockResolvedValue(null);
    jest.spyOn(cmsDb, 'countPublishedPackagesByOwner').mockResolvedValue(0);
    const publishPackage = jest
      .spyOn(cmsDb, 'publishPackage')
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(cmsDb, 'findPrimaryPublishedSiteByOwnerProfileId')
      .mockResolvedValue(publishedSiteRow());

    const response = await post(
      '/cms/sites/site-1/published-packages',
      packageRequest(),
      SIGNED_IN
    );

    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(publishPackage.mock.calls[0][0]).toMatchObject({
      site_id: 'site-1',
      owner_profile_id: 'profile-6529',
      published_by_wallet: WALLET
    });
    expect(publishPackage.mock.calls[0][1]).toBe(true);
    const request = packageRequest();
    expect(JSON.parse(response.text)).toEqual({
      site: {
        id: 'site-1',
        owner_profile_id: 'profile-6529',
        slug: 'home',
        title: 'Home',
        description: null,
        primary_package_hash: request.package_hash,
        primary_static_path: request.static_path,
        created_at: 1,
        updated_at: 1
      },
      published_package: {
        package_hash: request.package_hash,
        payload_hash: request.payload_hash,
        schema: request.schema,
        site_id: 'site-1',
        owner_profile_id: 'profile-6529',
        title: request.title,
        description: null,
        static_path: request.static_path,
        canonical_url: request.canonical_url,
        package_json: JSON.stringify(request.package_json),
        storage: JSON.stringify(request.storage),
        signature: JSON.stringify(request.signature),
        published_at: 2,
        published_by_wallet: WALLET
      }
    });
  });

  it.each(WRITES)(
    '%s answers 401 without a signed-in caller',
    async (_name, path, body) => {
      writesOpen({ frozen: false, chain: false });
      const response = await post(path, body());
      expect(response.status).toBe(401);
    }
  );

  it.each(WRITES)(
    '%s answers 400 to a body Joi refuses',
    async (_name, path, body) => {
      writesOpen({ frozen: true, chain: true });
      const response = await post(
        path,
        { ...body(), unknown_field: 1 },
        SIGNED_IN
      );
      expect(response.status).toBe(400);
      expect(JSON.parse(response.text)).toEqual({
        error: '"unknown_field" is not allowed'
      });
    }
  );

  it.each(WRITES)(
    '%s answers 423 IDENTITY_FROZEN while the freeze is on',
    async (_name, path, body) => {
      writesOpen({ frozen: true, chain: false });
      const lookups = [
        jest.spyOn(cmsDb, 'findSiteByOwnerAndSlug'),
        jest.spyOn(cmsDb, 'findSiteById')
      ];
      const response = await post(path, body(), SIGNED_IN);
      expect(response.status).toBe(423);
      expect(JSON.parse(response.text)).toEqual({
        error:
          "Legacy CMS sites can't change while profiles move to the 6529 Network.",
        code: 'IDENTITY_FROZEN'
      });
      for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
    }
  );

  it.each(WRITES)(
    '%s answers 410 cms_legacy_retired once the chain pointer is on',
    async (_name, path, body) => {
      writesOpen({ frozen: true, chain: true });
      const lookups = [
        jest.spyOn(cmsDb, 'findSiteByOwnerAndSlug'),
        jest.spyOn(cmsDb, 'findSiteById')
      ];
      const response = await post(path, body(), SIGNED_IN);
      expect(response.status).toBe(410);
      expect(JSON.parse(response.text)).toEqual({
        error:
          'Legacy CMS sites are read-only. Publish from your profile site instead.',
        code: 'cms_legacy_retired'
      });
      for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
    }
  );
});
