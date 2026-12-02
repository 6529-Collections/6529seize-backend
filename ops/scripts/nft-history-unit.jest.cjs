// Database-independent checks. The default repository suite owns MySQL integration.
module.exports = {
  ...require('../../scripts/unit-jest-base.cjs'),
  testMatch: [
    '<rootDir>/src/nft-history/*.test.ts',
    '<rootDir>/src/nftHistoryLoop/*.test.ts',
    '<rootDir>/src/tests/nft-history.test.ts',
    '<rootDir>/src/dbMigrationsLoop/schema-scope.test.ts',
    '<rootDir>/src/ethereum-rpc/ethereum-rpc-client.test.ts'
  ],
  maxWorkers: 1
};
