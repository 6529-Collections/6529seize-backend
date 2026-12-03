import type { Context } from 'aws-lambda';
import type { ClaimUploadRecoveryState } from '@/minting-claims/claims-media-upload-recovery';

// Temporary diagnostic for the explicitly authorized staging fixture. Revert after testing.
export function isStagingTwoInterruptionTest(
  context: Pick<Context, 'invokedFunctionArn'> | undefined,
  contract: string,
  claimId: number,
  name: string | null
): boolean {
  return (
    process.env.AWS_REGION === 'eu-west-1' &&
    ['staging', 'claimsMediaArweaveUploader_staging'].includes(
      process.env.SENTRY_ENVIRONMENT ?? ''
    ) &&
    context?.invokedFunctionArn?.split(':').slice(0, 7).join(':') ===
      'arn:aws:lambda:eu-west-1:296096934726:function:claimsMediaArweaveUploader' &&
    contract.toLowerCase() === '0x33fd426905f149f8376e227d0c9d3340aad17af1' &&
    claimId === 490 &&
    name === 'ARWEAVE TWO INTERRUPTION TEST 2026-12-03'
  );
}

export function stagingInterruptionBoundary(
  state: ClaimUploadRecoveryState
): number | undefined {
  const animation = state.files.animation;
  const chunk = animation?.upload?.chunkIndex;
  if (
    state.attemptActive &&
    state.progress > state.attemptStartProgress &&
    animation?.sha256 ===
      '894fbae867c1c0bc7deb1e696d7cd4df04b2ab4aebb0aba2bd054f5c03d155a1' &&
    (chunk === 100 || chunk === 200)
  )
    return chunk;
  return undefined;
}
