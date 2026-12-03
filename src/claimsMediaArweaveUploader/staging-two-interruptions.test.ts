import type { ClaimUploadRecoveryState } from '@/minting-claims/claims-media-upload-recovery';
import {
  isStagingTwoInterruptionTest,
  stagingInterruptionBoundary
} from './staging-two-interruptions';

const arn =
  'arn:aws:lambda:eu-west-1:296096934726:function:claimsMediaArweaveUploader';
const contract = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const name = 'ARWEAVE TWO INTERRUPTION TEST 2026-12-03';

describe('temporary staging interruption diagnostic', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      AWS_REGION: 'eu-west-1',
      SENTRY_ENVIRONMENT: 'staging'
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('accepts only the exact staging function and fixture', () => {
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn },
        contract,
        490,
        name
      )
    ).toBe(true);
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn + ':$LATEST' },
        contract,
        490,
        name
      )
    ).toBe(true);
    expect(isStagingTwoInterruptionTest(undefined, contract, 490, name)).toBe(
      false
    );
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn },
        contract,
        491,
        name
      )
    ).toBe(false);
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn },
        contract,
        490,
        'GLB'
      )
    ).toBe(false);
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn.replace('296096934726', '987989283142') },
        contract,
        490,
        name
      )
    ).toBe(false);
    process.env.AWS_REGION = 'us-east-1';
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn },
        contract,
        490,
        name
      )
    ).toBe(false);
    process.env.AWS_REGION = 'eu-west-1';
    process.env.SENTRY_ENVIRONMENT = 'prod';
    expect(
      isStagingTwoInterruptionTest(
        { invokedFunctionArn: arn },
        contract,
        490,
        name
      )
    ).toBe(false);
  });

  it.each([100, 200])(
    'stops once at saved chunk %i and allows the next attempt to resume',
    (chunk) => {
      const state: ClaimUploadRecoveryState = {
        version: 1,
        inputHash: 'a'.repeat(64),
        startedAt: Date.now(),
        failures: 0,
        attempts: 1,
        progress: chunk,
        attemptStartProgress: 0,
        attemptActive: true,
        status: 'uploading',
        files: {
          animation: {
            source: 'https://example.com/Comp-1.mp4',
            bytes: 70871809,
            contentType: 'video/mp4',
            sha256:
              '894fbae867c1c0bc7deb1e696d7cd4df04b2ab4aebb0aba2bd054f5c03d155a1',
            upload: {
              transaction: { id: 't'.repeat(43) },
              data_base64: '',
              chunkIndex: chunk,
              txPosted: true,
              lastRequestTimeEnd: 0,
              lastResponseStatus: 200,
              lastResponseError: ''
            }
          }
        }
      };
      expect(stagingInterruptionBoundary(state)).toBe(chunk);
      state.attemptActive = false;
      expect(stagingInterruptionBoundary(state)).toBeUndefined();
      state.attemptActive = true;
      state.attemptStartProgress = chunk;
      expect(stagingInterruptionBoundary(state)).toBeUndefined();
      state.attemptStartProgress = 0;
      state.files.animation!.sha256 = 'b'.repeat(64);
      expect(stagingInterruptionBoundary(state)).toBeUndefined();
    }
  );
});
