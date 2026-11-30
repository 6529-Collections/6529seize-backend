import type { Config } from 'jest';

const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@/api/(.*)$': '<rootDir>/src/api-serverless/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  transform: {
    '^.+\\.ts?$': 'ts-jest'
  },
  transformIgnorePatterns: ['<rootDir>/node_modules/'],
  modulePathIgnorePatterns: ['<rootDir>/src/.*/dist/'],
  testPathIgnorePatterns: [
    '<rootDir>/build/',
    '<rootDir>/src/.*/dist/',
    '<rootDir>/ops/monitoring/',
    // The rebuild harness's end-to-end check, which scripts/rebuild-jest.config.cjs
    // runs. Only its own files: other *.rebuild.test.ts files are unit tests.
    String.raw`<rootDir>/src/rebuild/.*\.rebuild\.test\.ts$`
  ],
  globalSetup: './src/tests/_setup/globalSetup.ts',
  globalTeardown: './src/tests/_setup/globalTeardown.ts',
  setupFilesAfterEnv: ['./src/tests/_setup/perTestHooks.ts'],
  // Increase timeout for graceful shutdown of database connections and containers
  testTimeout: 30000,
  // Force exit after tests to prevent hanging on open handles
  // This is safe because globalTeardown handles cleanup
  forceExit: true,
  // Reduce workers to minimize connection pool issues
  maxWorkers: '50%',
  // Recycle workers before they accumulate enough state to hit the CI heap cap.
  workerIdleMemoryLimit:
    process.env.GITHUB_ACTIONS === 'true' ? '2GB' : undefined,
  // Suppress worker exit warnings (known issue with testcontainers)
  // Resources are properly cleaned up in globalTeardown
  detectOpenHandles: false
};

export default config;
