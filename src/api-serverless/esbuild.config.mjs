import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoSrc = path.resolve(__dirname, '..');

const { metafile } = await esbuild.build({
  metafile: true,
  entryPoints: ['src/handler.ts'],
  bundle: true,
  external: ['sharp'],
  sourcemap: true,
  platform: 'node',
  target: 'es2020',
  outfile: 'dist/index.js',
  alias: {
    // Match the AWS workers and let esbuild omit other providers.
    '@sentry/serverless': path.resolve(
      repoSrc,
      '../node_modules/@sentry/serverless/esm/index.js'
    ),
    '@/constants': path.join(repoSrc, 'constants'),
    '@/minting-claims': path.join(repoSrc, 'minting-claims'),
    '@/entities': path.join(repoSrc, 'entities'),
    '@/numbers': path.join(repoSrc, 'numbers'),
    '@/strings': path.join(repoSrc, 'strings')
  }
});

const emitted = Object.entries(metafile.outputs['dist/index.js'].inputs)
  .filter(([, input]) => input.bytesInOutput > 0)
  .map(([name]) => name.replaceAll('\\', '/'));
if (
  !emitted.some((file) => file.includes('/@sentry/serverless/esm/awslambda')) ||
  emitted.some((file) => file.includes('/@sentry/serverless/cjs/')) ||
  emitted.some((file) => file.includes('/@sentry/serverless/esm/gcpfunction/'))
) {
  throw new Error('Expected the AWS monitoring entry point in the API bundle');
}
if (emitted.some((file) => `/${file}`.includes('/node_modules/node-fetch/'))) {
  throw new Error('Unexpected HTTP client in the API handler');
}
