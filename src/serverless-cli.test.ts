import { execFileSync, spawnSync } from 'node:child_process';

it('starts the Serverless CLI with the dashboard plugin installed', () => {
  const cli = spawnSync(
    process.execPath,
    [require.resolve('serverless/bin/serverless.js'), '--version'],
    {
      encoding: 'utf8',
      env: { ...process.env, SLS_TELEMETRY_DISABLED: '1' },
      timeout: 15_000
    }
  );

  expect(cli.error).toBeUndefined();
  expect(cli.status).toBe(0);
  expect(cli.stdout + cli.stderr).toContain('Framework Core');
});

it('loads the Serverless download and archive interfaces', () => {
  execFileSync(process.execPath, ['scripts/verify-serverless-archives.cjs'], {
    timeout: 15_000
  });
});

it('parses and cancels the offline plugin schedules', () => {
  execFileSync(process.execPath, ['scripts/verify-serverless-schedules.cjs'], {
    timeout: 15_000
  });
});

it('resolves Serverless file and remote references', () => {
  execFileSync(process.execPath, ['scripts/verify-serverless-references.cjs'], {
    timeout: 15_000
  });
});
