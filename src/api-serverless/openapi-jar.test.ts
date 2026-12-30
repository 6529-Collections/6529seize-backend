import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertConfigPath, ensureJar, runGenerator } from './openapi-jar.cjs';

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
    fs.mkdirSync(join(dir, '.openapi-generator'));
    file = join(dir, '.openapi-generator', '7.10.0.jar');
  });
  afterEach(() => {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(join(dir, '.openapi-generator'));
    fs.rmdirSync(dir);
  });

  it('rejects a stale config path before generation', () => {
    const expected = join(dir, 'openapitools.json');
    const other = join(dir, '.openapi-generator', 'openapitools.json');
    fs.writeFileSync(expected, '{}');
    fs.writeFileSync(other, '{}');
    const alt = join(dir, '.openapi-generator');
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
    expect(await ensureJar(dir, config, false, request, pin)).toBe(file);
    expect(request).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ redirect: 'error' })
    );
    expect(fs.readFileSync(file, 'utf8')).toEqual(sample);
    expect(await ensureJar(dir, config, true, request, pin)).toBe(file);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses missing offline and corrupt cached bytes', async () => {
    const request = jest.fn();
    await expect(ensureJar(dir, config, true, request, pin)).rejects.toThrow(
      'offline'
    );
    fs.writeFileSync(file, 'lost');
    await expect(ensureJar(dir, config, false, request, pin)).rejects.toThrow(
      '.openapi-generator/7.10.0.jar and restore the pinned artifact'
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

describe('OpenAPI Java launcher', () => {
  const file = join(tmpdir(), 'OpenAPI fixture', '7.10.0.jar');
  let directory: string;
  let models: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(join(tmpdir(), 'openapi launcher-'));
    models = join(directory, 'tmp_gen_outp', 'models');
    fs.mkdirSync(models, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(join(models, 'ApiDrop.ts'), { force: true });
    fs.rmdirSync(models);
    fs.rmdirSync(join(directory, 'tmp_gen_outp'));
    fs.rmdirSync(directory);
  });

  it('runs the pinned jar with the original model settings and quoted JVM flags', () => {
    const spawn = jest.fn().mockReturnValue({ status: 0 });
    fs.writeFileSync(join(models, 'ApiDrop.ts'), 'export interface ApiDrop {}');
    runGenerator(
      file,
      '-Xmx1g -Dlabel="two words" --add-opens java.base/java.time=ALL-UNNAMED',
      spawn,
      directory
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      'java',
      [
        '-Xmx1g',
        '-Dlabel=two words',
        '--add-opens=java.base/java.time=ALL-UNNAMED',
        '-jar',
        file,
        'generate',
        '-i',
        'openapi.yaml',
        '-g',
        'typescript',
        '-o',
        'tmp_gen_outp',
        '--additional-properties=modelPropertyNaming=snake_case'
      ],
      { cwd: directory, shell: false, stdio: 'inherit' }
    );
  });

  it('rejects a successful JVM exit with missing or empty output', () => {
    const spawn = jest.fn().mockReturnValue({ status: 0 });
    const generate = () => runGenerator(file, '-version', spawn, directory);
    expect(generate).toThrow('no ApiDrop model');
    fs.writeFileSync(join(models, 'ApiDrop.ts'), '');
    expect(generate).toThrow('no ApiDrop model');
  });

  it.each([
    '-jar other.jar',
    '--module=other',
    'main',
    '@args',
    '-Xmx1g | other'
  ])('rejects a non-JVM argument before launching Java (%#)', (options) => {
    const spawn = jest.fn();
    expect(() => runGenerator(file, options, spawn)).toThrow('JAVA_OPTS');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { status: null, error: new Error('missing executable') },
    { status: null, signal: 'SIGTERM' },
    { status: 2 }
  ])('propagates Java launch or generation failure (%#)', (outcome) => {
    const spawn = jest.fn().mockReturnValue(outcome);
    expect(() => runGenerator(file, undefined, spawn)).toThrow(/OpenAPI/);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
