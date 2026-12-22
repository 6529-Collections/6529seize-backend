import * as esbuild from 'esbuild';
import checkLambdaHttpBundle from '../../scripts/check-lambda-http-bundle.cjs';
import tdhListingCheckFingerprint from '../../scripts/tdh-listing-check-fingerprint.cjs';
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
  define: {
    // Remembered TDH listing checks outlive a deploy that leaves the checking
    // code unchanged: they are keyed by this stamp, not by the commit.
    [`process.env.${tdhListingCheckFingerprint.ENV_NAME}`]: JSON.stringify(
      tdhListingCheckFingerprint(path.resolve(repoSrc, '..'))
    )
  },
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

checkLambdaHttpBundle(metafile);
