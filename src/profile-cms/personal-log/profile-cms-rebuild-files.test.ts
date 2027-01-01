import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_INDEX, startFileServer } from '@/rebuild/sources/file-server';
import { profileCmsRecordLogSources } from './profile-cms-rebuild';

jest.mock('@/signed-records/sealed-crypto', () => ({
  loadProviderKeys: () => [{}]
}));

it('reads binary CID and archive segments from the rebuild file server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-segments-'));
  const request = jest.spyOn(globalThis, 'fetch');
  try {
    const bytes = Buffer.from([0, 255, 14, 128, 10, 0]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(dir, 'segment'), bytes);
    writeFileSync(join(dir, 'archive'), bytes);
    writeFileSync(
      join(dir, FILE_INDEX),
      JSON.stringify({ segment: digest, archive: digest })
    );
    const server = await startFileServer(dir);
    try {
      const { fetcher } = profileCmsRecordLogSources(server.url + '/', {
        SIGNED_RECORDS_WAVE_ID: 'wave',
        SIGNED_RECORDS_SERVICE_PROFILE_ID: 'profile',
        SIGNED_RECORDS_SERVICE_WALLET: 'fixture'
      });
      await expect(fetcher.fetchCid('segment')).resolves.toEqual(bytes);
      expect(server.problems()).toEqual([]);
      await expect(fetcher.fetchCid('missing')).rejects.toThrow(
        'The files source answered 404 for /ipfs/missing'
      );
      await expect(fetcher.fetchArweave('archive')).resolves.toEqual(bytes);
      expect(request.mock.calls.map(([url]) => url)).toEqual([
        server.url + '/ipfs/segment',
        server.url + '/ipfs/missing',
        server.url + '/ar/archive'
      ]);
      const missing = await request.mock.results[1].value;
      expect(missing.bodyUsed).toBe(true);
    } finally {
      await server.stop();
    }
  } finally {
    request.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
