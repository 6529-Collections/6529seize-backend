import { createHash } from 'node:crypto';
import Transaction from 'arweave/node/lib/transaction';
import { generateTransactionChunks } from 'arweave/node/lib/merkle';
import { createArweaveClient } from '@/arweave/client';
import { MEMES_CONTRACT, MINTING_CLAIMS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import type { ClaimUploadRecoveryState } from '@/minting-claims/claims-media-upload-recovery';

// Discovery already read the URI from the collection. Never use the editable
// claim fields or a checkpoint from an unfinished publication as metadata.
export async function verifiedClaimMetadata(
  contract: string,
  claimId: number,
  uri: string
) {
  const id = /^https:\/\/arweave\.net\/([\w-]{43})$/.exec(uri)?.[1];
  if (!id || contract.toLowerCase() !== MEMES_CONTRACT.toLowerCase())
    return null;
  const row = await sqlExecutor.oneOrNull<{ media_upload_state: unknown }>(
    `SELECT media_upload_state FROM ${MINTING_CLAIMS_TABLE}
     WHERE contract = :contract AND claim_id = :claimId AND metadata_location = :id
       AND media_uploading = 0`,
    { contract: contract.toLowerCase(), claimId, id }
  );
  const raw = row?.media_upload_state;
  const state: ClaimUploadRecoveryState | undefined =
    typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (
    state?.status !== 'verified' ||
    state.attemptActive ||
    state.verifiedFor?.contract !== contract.toLowerCase() ||
    state.verifiedFor.claimId !== claimId
  )
    return null;
  const file = state.files.metadata;
  const signed = file?.upload?.transaction;
  if (
    !file?.upload?.txPosted ||
    signed?.id !== id ||
    !file.metadataBytes ||
    file.metadataBytes.length > 1_000_000
  )
    return null;
  const bytes = Buffer.from(file.metadataBytes, 'base64');
  if (
    bytes.length !== file.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== file.sha256
  )
    return null;
  const tx = new Transaction(signed);
  const chunks = await generateTransactionChunks(bytes);
  if (
    tx.format !== 2 ||
    tx.data_size !== String(bytes.length) ||
    tx.data_root !== Buffer.from(chunks.data_root).toString('base64url') ||
    !(await createArweaveClient().transactions.verify(tx))
  )
    return null;
  return JSON.parse(bytes.toString('utf8'));
}
