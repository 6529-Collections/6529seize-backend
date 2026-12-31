import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { fetchDistributionOverview } from './api.distributions.db';
import { GitHubDistributionService } from './github-distribution.service';
import { MEMES_CONTRACT } from '@/constants';
import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';

const mockSqlExecute = jest.fn();
const mockSqlOneOrNull = jest.fn();
const mockSqlTransaction = jest.fn();

const transport = jest.spyOn(globalThis, 'fetch').mockReset();
afterAll(() => transport.mockRestore());
jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    execute: (...args: unknown[]) => mockSqlExecute(...args),
    oneOrNull: (...args: unknown[]) => mockSqlOneOrNull(...args),
    executeNativeQueriesInTransaction: (...args: unknown[]) =>
      mockSqlTransaction(...args)
  }
}));
jest.mock('@/db-api', () => ({}));
jest.mock('@/api/api-helpers', () => ({}));
jest.mock('./api.distributions.service', () => ({
  checkIsNormalized: () => true
}));
jest.mock('@/env', () => ({
  env: {
    getStringOrThrow: () => 'test-token',
    getStringOrNull: () => null
  }
}));

const CONTRACT = '0x00000000000000000000000000000000000000aB';
const CARD_ID = 123;
const REPO_API = 'https://api.github.com/repositories/508593097';
const GIT_API = `${REPO_API}/git`;
const distributionRepo = {
  id: 508593097,
  owner: { id: 108035322 },
  private: false
};
const originalPhoto = { link: 'https://photos.example/card-123-original.png' };
const replacementPhoto = {
  link: 'https://photos.example/card-123-replacement.png'
};
const fixturePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1kAAAAASUVORK5CYII=',
  'base64'
);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('GitHub distribution publication receipt', () => {
  const service = new GitHubDistributionService();
  const overview = () => fetchDistributionOverview(CONTRACT, CARD_ID);
  const publish = () => service.uploadDistributionForCard(CONTRACT, CARD_ID);
  const connection = {};
  let photos: { link: string }[];
  let museumRows: { wallet: string; amount: number }[];
  let issuedRevision: number;
  let publishedRevision: number;
  let receipt: { folder: string; photos_hash: string } | null;
  let reservingRevision: boolean;
  let beforeSaveReceipt: (revision: number) => Promise<void>;
  let updateRef: () => Response;
  let branchHead: string;
  let commitCount: number;

  beforeEach(() => {
    jest.resetAllMocks();
    photos = [originalPhoto];
    museumRows = [];
    issuedRevision = 0;
    publishedRevision = 0;
    receipt = null;
    reservingRevision = false;
    beforeSaveReceipt = async () => {};
    updateRef = () => new Response(undefined, { status: 200 });
    branchHead = 'parent';
    commitCount = 0;

    mockSqlOneOrNull.mockImplementation(async (query, _params, options) => {
      if (query.startsWith('SELECT issued_revision')) {
        expect(options.wrappedConnection).toBe(connection);
        return { issued_revision: issuedRevision };
      }
      expect(query).toContain('published_revision > 0');
      return receipt;
    });
    mockSqlTransaction.mockImplementation(async (run) => {
      reservingRevision = true;
      try {
        return await run(connection);
      } finally {
        reservingRevision = false;
      }
    });
    mockSqlExecute.mockImplementation(async (query, params, options) => {
      if (query.includes('INSERT INTO distribution_github_publications')) {
        expect(options.wrappedConnection).toBe(connection);
        expect(params).toMatchObject({
          contract: CONTRACT.toLowerCase(),
          cardId: CARD_ID,
          folder: 'card123'
        });
        issuedRevision++;
        return [];
      }
      if (query.includes('UPDATE distribution_github_publications')) {
        expect(query).toContain('published_revision < :revision');
        await beforeSaveReceipt(params.revision);
        if (params.revision > publishedRevision) {
          publishedRevision = params.revision;
          receipt = { folder: params.folder, photos_hash: params.photos_hash };
        }
        return [];
      }
      if (query.startsWith('SELECT link FROM')) return photos;
      if (query.startsWith('SELECT DISTINCT phase FROM')) {
        return [{ phase: 'Phase 0' }];
      }
      if (query.startsWith('SELECT DISTINCT phases FROM')) {
        return [{ phases: '["Phase 0"]' }];
      }
      if (query.startsWith('SELECT wallet, COALESCE(SUM')) {
        return [{ wallet: CONTRACT, count: 1 }];
      }
      if (query.includes('artist_addresses_count')) {
        return [
          {
            artist_addresses_count: 1,
            artist_total_count: 1,
            museum_total_count: museumRows.reduce(
              (total, row) => total + row.amount,
              0
            )
          }
        ];
      }
      if (query.startsWith('SELECT wallet, count as amount')) return museumRows;
      if (query.startsWith('SELECT phase, wallet')) return [];
      throw new Error(`Unexpected SQL: ${query}`);
    });

    jest.mocked(fetch).mockImplementation(async (input, init) => {
      const url = new URL(input.toString());
      if (url.hostname === 'photos.example') return new Response(fixturePng);
      if (url.href === REPO_API) return Response.json(distributionRepo);
      if (url.pathname.includes('/contents/')) {
        return new Response(undefined, { status: 404 });
      }
      expect(init?.signal).toBeDefined();
      if (init?.method === 'PATCH') {
        expect(reservingRevision).toBe(false);
        const response = updateRef();
        if (response.ok) {
          const update = JSON.parse(String(init.body)) as { sha: string };
          branchHead = update.sha;
        }
        return response;
      }
      if (url.href === `${GIT_API}/ref/heads/main`) {
        return new Response(JSON.stringify({ object: { sha: branchHead } }));
      }
      if (url.pathname.endsWith(`/commits/${branchHead}`)) {
        return new Response(JSON.stringify({ tree: { sha: 'root' } }));
      }
      if (url.pathname.endsWith('/git/commits') && init?.method === 'POST') {
        const commit = JSON.parse(String(init.body)) as { parents: string[] };
        expect(commit.parents).toEqual([branchHead]);
        return new Response(JSON.stringify({ sha: `commit-${++commitCount}` }));
      }
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ sha: 'created' }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });
  });

  it('rejects publishing an Epoch 1 card with a saved Museum allocation', async () => {
    museumRows = [{ wallet: CONTRACT.toLowerCase(), amount: 1 }];

    await expect(
      service.uploadDistributionForCard(MEMES_CONTRACT, 594)
    ).rejects.toThrow('Epoch 1 does not allow a Network Museum airdrop');
    expect(issuedRevision).toBe(0);
    expect(transport).not.toHaveBeenCalled();
  });

  it('continues to the normal publish checks for Epoch 1 without a Museum allocation', async () => {
    photos = [];

    await expect(
      service.uploadDistributionForCard(MEMES_CONTRACT, 594)
    ).rejects.toThrow('No photos found');
  });

  it('rejects publishing a Network Museum card with Artist airdrops but no Museum copy', async () => {
    await expect(
      service.uploadDistributionForCard(MEMES_CONTRACT, 595)
    ).rejects.toThrow('Expected one Network Museum wallet with one copy');
    expect(issuedRevision).toBe(0);
    expect(transport).not.toHaveBeenCalled();
  });

  it('blocks publication of one copy assigned to a different wallet', async () => {
    museumRows = [{ wallet: CONTRACT.toLowerCase(), amount: 1 }];
    await expect(
      service.uploadDistributionForCard(MEMES_CONTRACT, 595)
    ).rejects.toThrow('Expected one Network Museum');
    expect(issuedRevision).toBe(0);
    expect(transport).not.toHaveBeenCalled();
  });

  it('continues to the normal publish checks when the Museum has one copy', async () => {
    museumRows = [
      { wallet: NETWORK_MUSEUM_ALLOCATION.address.toLowerCase(), amount: 1 }
    ];
    photos = [];
    await expect(
      service.uploadDistributionForCard(MEMES_CONTRACT, 595)
    ).rejects.toThrow('No photos found');
  });

  it('uses the direct GitHub routes to read and update the ref', async () => {
    await publish();
    const calls = jest
      .mocked(fetch)
      .mock.calls.filter(
        ([input]) => new URL(String(input)).hostname === 'api.github.com'
      );
    expect(String(calls[0][0])).toBe(REPO_API);
    for (const [input, init] of calls) {
      expect(
        String(input) === REPO_API || String(input).startsWith(`${REPO_API}/`)
      ).toBe(true);
      expect(init?.redirect).toBe('error');
    }
    const requests = calls.map(
      ([input, init]) => `${init?.method ?? 'GET'} ${String(input)}`
    );
    expect(requests).toContain(`GET ${GIT_API}/ref/heads/main`);
    expect(requests).toContain(`PATCH ${GIT_API}/refs/heads/main`);
  });

  it.each([
    { ...distributionRepo, id: 1 },
    { ...distributionRepo, owner: { id: 1 } },
    { ...distributionRepo, private: true }
  ])('stops before writing if the repository changes (%j)', async (repo) => {
    const existingTransport = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input) === REPO_API) return Response.json(repo);
      return existingTransport(input, init);
    });
    await expect(publish()).rejects.toThrow(
      'Unexpected distribution repository'
    );
    expect(
      jest
        .mocked(fetch)
        .mock.calls.some(
          ([, init]) => init?.method === 'POST' || init?.method === 'PATCH'
        )
    ).toBe(false);
    expect(receipt).toBeNull();
  });

  it('tracks photo changes and clears them only after a successful manual republish', async () => {
    expect((await overview()).github_publication).toBeNull();

    await publish();
    expect((await overview()).github_publication).toEqual({
      folder: 'card123',
      photos_changed: false
    });

    photos = [replacementPhoto];
    expect(await overview()).toMatchObject({
      photos_count: 1,
      github_publication: { folder: 'card123', photos_changed: true }
    });

    updateRef = () => new Response('non-fast-forward', { status: 422 });
    await expect(publish()).rejects.toThrow('Failed to update ref: 422');
    expect((await overview()).github_publication?.photos_changed).toBe(true);

    updateRef = () => new Response(undefined, { status: 200 });
    await publish();
    expect((await overview()).github_publication?.photos_changed).toBe(false);
  });

  it('publishes the PDF after recovering an extensionless Arweave PNG photo', async () => {
    const url = `https://arweave.net/${'a'.repeat(43)}`;
    const alternative = getArweaveFallbackUrls(url)[0];
    photos = [{ link: url }];
    const existingTransport = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (input, init) => {
      if (input.toString() === url)
        return new Response('missing', { status: 404 });
      if (input.toString() === alternative) return new Response(fixturePng);
      return existingTransport(input, init);
    });

    await expect(publish()).resolves.toMatchObject({ success: true });
    expect(
      jest
        .mocked(fetch)
        .mock.calls.slice(0, 2)
        .map(([input]) => input.toString())
    ).toEqual([url, alternative]);
    expect((await overview()).github_publication).toMatchObject({
      photos_changed: false
    });
  });

  it('does not publish files or a receipt when every photo gateway fails', async () => {
    photos = [{ link: `https://arweave.net/${'a'.repeat(43)}` }];
    jest
      .mocked(fetch)
      .mockImplementation(async () => new Response('missing', { status: 404 }));

    await expect(publish()).rejects.toThrow('Failed to fetch photo');
    expect(
      jest
        .mocked(fetch)
        .mock.calls.every(([, init]) => !init?.method || init.method === 'GET')
    ).toBe(true);
    expect(issuedRevision).toBe(0);
    expect(receipt).toBeNull();
    expect(branchHead).toBe('parent');
  });

  it('reports a partial success when GitHub accepts the files but the receipt fails to save', async () => {
    beforeSaveReceipt = async () => {
      throw new Error('database unavailable');
    };

    await expect(publish()).rejects.toThrow(
      'Files were published to GitHub, but the publish status could not be saved.'
    );
    expect(branchHead).toBe('commit-1');
    expect((await overview()).github_publication).toBeNull();
  });

  it('tracks the order used for the PDF when photos are reordered during publish', async () => {
    photos = [originalPhoto, replacementPhoto];
    updateRef = () => {
      photos = [replacementPhoto, originalPhoto];
      return new Response(undefined, { status: 200 });
    };

    await publish();

    expect(await overview()).toMatchObject({
      photos_count: 2,
      github_publication: { folder: 'card123', photos_changed: true }
    });
  });

  it('keeps the newer receipt if GitHub accepts an earlier publish whose database write arrives late', async () => {
    const firstSaveStarted = deferred();
    const releaseFirstSave = deferred();
    beforeSaveReceipt = async (revision) => {
      if (revision === 1) {
        firstSaveStarted.resolve();
        await releaseFirstSave.promise;
      }
    };

    const firstPublish = publish();
    try {
      await Promise.race([firstSaveStarted.promise, firstPublish]);
      photos = [replacementPhoto];
      await publish();
      expect(publishedRevision).toBe(2);
    } finally {
      releaseFirstSave.resolve();
      await firstPublish;
    }

    expect((await overview()).github_publication?.photos_changed).toBe(false);
  });
});
