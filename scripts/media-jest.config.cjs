// Codec/multipart checks have no database dependency and also run on native OS CI.
// Each file is transpiled on its own (scripts/tsconfig.media-jest.json):
// type-checking loads every TypeScript file of the repository but these
// suites into one program, which outgrows this job's memory. CI's build
// runs the full tsc.
module.exports = {
  rootDir: '..',
  transform: {
    '[/\\\\]file-type-esm[/\\\\]core\\.js$':
      '<rootDir>/scripts/jest-file-type-transform.cjs',
    '^.+\\.tsx?$': [
      'ts-jest',
      { tsconfig: '<rootDir>/scripts/tsconfig.media-jest.json' }
    ]
  },
  transformIgnorePatterns: ['<rootDir>/node_modules/(?!file-type-esm/)'],
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@/api/(.*)$': '<rootDir>/src/api-serverless/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  testMatch: [
    '<rootDir>/src/drops/drop-media-sanitizer-service.test.ts',
    '<rootDir>/src/api-serverless/src/media/upload-media-service.test.ts',
    '<rootDir>/src/api-serverless/src/media/device-video-poster.test.ts',
    '<rootDir>/src/api-serverless/src/media/media-upload-validators.test.ts',
    '<rootDir>/scripts/c2pa-installer.test.ts',
    '<rootDir>/src/artwork-documentation/assets/artwork-assets-c2pa.test.ts',
    '<rootDir>/src/media/media-runtime.test.ts',
    '<rootDir>/src/media/png-preview.test.ts',
    '<rootDir>/src/media/upload-image-previews.test.ts',
    '<rootDir>/src/media/media-dependency-smoke.test.ts',
    '<rootDir>/src/mediaResizerLoop/*.test.ts',
    '<rootDir>/src/dropVideoConversionInvokerLoop/*.test.ts',
    '<rootDir>/src/nft-links/nft-link-media-preview.test.ts',
    '<rootDir>/src/artwork-documentation/assets/artwork-assets-processor.test.ts',
    '<rootDir>/src/artwork-documentation/assets/artwork-assets-av.test.ts',
    '<rootDir>/src/api-serverless/src/multer-middleware.test.ts'
  ],
  testTimeout: 30000,
  maxWorkers: 1
};
