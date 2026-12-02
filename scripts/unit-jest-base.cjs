const path = require('node:path');

// Opt-in unit suites share aliases and exclude database tests without importing
// the default Jest configuration's database setup and teardown hooks.
module.exports = {
  rootDir: path.resolve(__dirname, '..'),
  preset: 'ts-jest',
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@/api/(.*)$': '<rootDir>/src/api-serverless/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  testPathIgnorePatterns: [String.raw`\.db\.test\.ts$`]
};
