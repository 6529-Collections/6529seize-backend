import { createHash } from 'node:crypto';
import { generateTransactionChunks } from 'arweave/node/lib/merkle';
import { MEMES_CONTRACT } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { createArweaveClient } from '@/arweave/client';
import { verifiedClaimMetadata } from './verified-claim';

jest.mock('@/sql-executor', () => ({ sqlExecutor: { oneOrNull: jest.fn() } }));
jest.mock('@/arweave/client', () => ({ createArweaveClient: jest.fn() }));
const id = 'A'.repeat(43);
const uri = 'https://arweave.net/' + id;
const lookup = jest.mocked(sqlExecutor.oneOrNull);
const verify = jest.fn();
const token = 595;
const bytes = Buffer.from('{"name":"approved"}');
async function fixture() {
  const { data_root } = await generateTransactionChunks(bytes);
  const transaction = {
    id,
    format: 2,
    data_size: String(bytes.length),
    data_root: Buffer.from(data_root).toString('base64url')
  };
  const metadata = {
    metadataBytes: bytes.toString('base64'),
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    upload: { transaction, txPosted: true }
  };
  return {
    status: 'verified',
    verifiedFor: { contract: MEMES_CONTRACT.toLowerCase(), claimId: token },
    files: { metadata }
  };
}
beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(createArweaveClient)
    .mockReturnValue({ transactions: { verify } } as unknown as ReturnType<
      typeof createArweaveClient
    >);
  verify.mockResolvedValue(true);
});
it('accepts only the checked payload for the exact on-chain reference', async () => {
  const state = await fixture();
  lookup.mockResolvedValue({ media_upload_state: JSON.stringify(state) });
  expect(await verifiedClaimMetadata(MEMES_CONTRACT, token, uri)).toEqual({
    name: 'approved'
  });
  expect(verify).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith(
    expect.stringContaining('media_uploading = 0'),
    { id, contract: MEMES_CONTRACT.toLowerCase(), claimId: token }
  );
  verify.mockResolvedValue(false);
  expect(await verifiedClaimMetadata(MEMES_CONTRACT, token, uri)).toBeNull();
});
it('ignores unrelated collections and paths beneath a transaction', async () => {
  for (const url of [
    uri + '/file',
    uri + '?token=595',
    'https://other.invalid/' + id
  ])
    expect(await verifiedClaimMetadata(MEMES_CONTRACT, token, url)).toBeNull();
  expect(await verifiedClaimMetadata('other', token, uri)).toBeNull();
  expect(lookup).not.toHaveBeenCalled();
});
it('refuses drafts, stale IDs, changed bytes, wrong roots and other tokens', async () => {
  const state = await fixture();
  const lookupState = async () => {
    lookup.mockResolvedValue({ media_upload_state: state });
    return verifiedClaimMetadata(MEMES_CONTRACT, token, uri);
  };
  const file = state.files.metadata;
  state.status = 'uploading';
  expect(await lookupState()).toBeNull();
  state.status = 'verified';
  state.verifiedFor.claimId++;
  expect(await lookupState()).toBeNull();
  state.verifiedFor.claimId--;
  file.upload.transaction.id = 'B'.repeat(43);
  expect(await lookupState()).toBeNull();
  file.upload.transaction.id = id;
  file.metadataBytes = Buffer.alloc(bytes.length).toString('base64');
  expect(await lookupState()).toBeNull();
  file.metadataBytes = bytes.toString('base64');
  file.upload.transaction.data_root = 'bad';
  expect(await lookupState()).toBeNull();
  expect(verify).not.toHaveBeenCalled();
});
