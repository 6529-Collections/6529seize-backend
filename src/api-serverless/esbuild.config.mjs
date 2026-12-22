import * as esbuild from 'esbuild';
import checkLambdaHttpBundle from '../../scripts/check-lambda-http-bundle.cjs';
import tdhListingCheckFingerprint from '../../scripts/tdh-listing-check-fingerprint.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoSrc = path.resolve(__dirname, '..');

// How the bundle finds and loads modules. The TDH listing check is
// fingerprinted with the same, so the stamp describes the code that ships.
const resolution = {
  bundle: true,
  external: ['sharp'],
  platform: 'node',
  target: 'es2020',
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
};

const { metafile } = await esbuild.build({
  ...resolution,
  metafile: true,
  entryPoints: ['src/handler.ts'],
  sourcemap: true,
  outfile: 'dist/index.js',
  // Remembered TDH listing checks outlive a deploy that leaves the checking
  // code unchanged: they are keyed by this stamp, not by the commit.
  define: tdhListingCheckFingerprint.define(
    await tdhListingCheckFingerprint(esbuild, resolution)
  )
});

checkLambdaHttpBundle(metafile);
