// Recovery, upload integrity and consumer checks require no database or AWS access.
module.exports = {
  rootDir: '..',
  preset: 'ts-jest',
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@/api/(.*)$': '<rootDir>/src/api-serverless/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  testMatch: [
    '<rootDir>/src/nextgen/nextgen-metadata.test.ts',
    '<rootDir>/src/api-serverless/src/distributions/distribution-photo-download.test.ts',
    '<rootDir>/src/api-serverless/src/distributions/github-distribution-publication.test.ts',
    '<rootDir>/src/subscriptions-identity/opening/published-file.test.ts',
    '<rootDir>/src/subscriptions-identity/opening/rebuild.test.ts',
    '<rootDir>/src/subscriptions-identity/opening/cli.test.ts',
    '<rootDir>/src/subscriptions-identity/parity/*.test.ts',
    '<rootDir>/src/arweave/**/*.test.ts',
    '<rootDir>/src/arweave-upload.test.ts',
    '<rootDir>/src/minting-claims/claims-media-arweave-upload.test.ts',
    '<rootDir>/src/tdhLoop/tdh-arweave-upload.test.ts',
    '<rootDir>/src/tdhLoop/tdh-upload.test.ts',
    '<rootDir>/src/tdhLoop/tdh-upload-guard.test.ts',
    '<rootDir>/src/tdhLoop/tdh-upload-markers.test.ts',
    '<rootDir>/src/decentralized-media/*.test.ts',
    '<rootDir>/src/nft-links/lib/*http*.test.ts',
    '<rootDir>/src/nft-links/nft-preview-*.test.ts',
    '<rootDir>/src/nft-links/nft-link-media-preview.test.ts',
    '<rootDir>/src/profile-cms/profile-cms-publication-storage.test.ts',
    '<rootDir>/src/media/image-download.test.ts',
    '<rootDir>/src/nft-history/metadata*.test.ts',
    '<rootDir>/src/s3-rememes.test.ts',
    '<rootDir>/src/rememe-media-download.test.ts',
    '<rootDir>/src/tdhHistoryLoop/tdh-history-csv.test.ts',
    '<rootDir>/src/s3.test.ts',
    '<rootDir>/src/s3-image-recovery.test.ts',
    '<rootDir>/src/nft-links/adapters/*.test.ts',
    '<rootDir>/src/http/safe-fetch.test.ts',
    '<rootDir>/src/api-serverless/src/health/health-service.test.ts'
  ],
  testPathIgnorePatterns: [String.raw`\.db\.test\.ts$`],
  testTimeout: 30000,
  maxWorkers: 2
};
