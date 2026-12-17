import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertConfigPath, ensureJar } from './openapi-jar.cjs';

const config = { version: '7.10.0' };
const sample = 'fake';
const pin = {
  ...config,
  bytes: sample.length,
  sha256: createHash('sha256').update(sample).digest('hex')
};
const url =
  'https://repo.maven.apache.org/maven2/org/openapitools/' +
  'openapi-generator-cli/7.10.0/openapi-generator-cli-7.10.0.jar';

describe('OpenAPI generator integrity', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'openapi-generator-'));
    fs.mkdirSync(join(dir, 'versions'));
    file = join(dir, 'versions', '7.10.0.jar');
  });
  afterEach(() => {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(join(dir, 'versions'));
    fs.rmdirSync(dir);
  });

  it('checks the same config path the CLI selects', () => {
    const expected = join(dir, 'openapitools.json');
    const other = join(dir, 'versions', 'openapitools.json');
    fs.writeFileSync(expected, '{}');
    fs.writeFileSync(other, '{}');
    const alt = join(dir, 'versions');
    try {
      expect(() =>
        assertConfigPath(dir, { PWD: dir, INIT_CWD: alt })
      ).not.toThrow();
      expect(() => assertConfigPath(dir, { INIT_CWD: dir })).not.toThrow();
      expect(() => assertConfigPath(dir, { PWD: alt, INIT_CWD: dir })).toThrow(
        'different config'
      );
      expect(() => assertConfigPath(dir, { INIT_CWD: alt })).toThrow(
        'different config'
      );
    } finally {
      fs.unlinkSync(other);
      fs.unlinkSync(expected);
    }
  });

  it('pins the Maven artifact, then reuses verified bytes offline', async () => {
    const request = jest.fn(async () => new Response(sample));
    await ensureJar(dir, config, false, request, pin);
    expect(request).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ redirect: 'error' })
    );
    expect(fs.readFileSync(file, 'utf8')).toEqual(sample);
    await ensureJar(dir, config, true, request, pin);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses missing offline and corrupt cached bytes', async () => {
    const request = jest.fn();
    await expect(ensureJar(dir, config, true, request, pin)).rejects.toThrow(
      'offline'
    );
    fs.writeFileSync(file, 'lost');
    await expect(ensureJar(dir, config, false, request, pin)).rejects.toThrow(
      'versions/7.10.0.jar and restore the pinned artifact'
    );
    expect(request).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toEqual('lost');
  });

  it('reports a download timeout without retrying', async () => {
    const request = jest.fn(async () => {
      throw new DOMException('aborted', 'TimeoutError');
    });
    await expect(ensureJar(dir, config, false, request, pin)).rejects.toThrow(
      'download timed out after 90 seconds'
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([302, 404, 429, 503])(
    'refuses HTTP %i without retry',
    async (status) => {
      const request = jest.fn(async () => new Response(sample, { status }));
      await expect(ensureJar(dir, config, false, request, pin)).rejects.toThrow(
        `HTTP ${status}`
      );
      expect(request).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(file)).toBe(false);
    }
  );

  it.each(['cut', 'lost', 'large'])(
    'rejects invalid bytes %s',
    async (data) => {
      const request = async () => new Response(data);
      await expect(
        ensureJar(dir, config, false, request, pin)
      ).rejects.toThrow();
      expect(fs.existsSync(file)).toBe(false);
    }
  );

  it.each([{ version: '8' }, { storageDir: 'custom' }, { useDocker: true }])(
    'fails closed on changed generator settings %j',
    async (overrides) => {
      const request = jest.fn();
      await expect(
        ensureJar(dir, { ...config, ...overrides }, false, request, pin)
      ).rejects.toThrow('Review');
      expect(request).not.toHaveBeenCalled();
    }
  );
});
