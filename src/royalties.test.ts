import { arweaveFileUploader } from '@/arweave';
import { fetchRoyalties, persistRoyaltiesUpload } from '@/db';
import { logPublicationReceipt } from '@/mint-log/mint-log-receipts';
import { findRoyalties } from './royalties';

jest.mock('@/arweave', () => ({
  arweaveFileUploader: { uploadFile: jest.fn() }
}));
jest.mock('@/db', () => ({
  fetchRoyalties: jest.fn(),
  persistRoyaltiesUpload: jest.fn()
}));
jest.mock('@/mint-log/mint-log-receipts', () => ({
  logPublicationReceipt: jest.fn()
}));
jest.mock('@/logging', () => ({
  Logger: { get: () => ({ info: jest.fn() }) }
}));

afterEach(() => {
  jest.clearAllMocks();
});

it('publishes the previous UTC day through the shared uploader across the year boundary', async () => {
  try {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T00:10:00Z'));
    jest.mocked(fetchRoyalties).mockResolvedValue([
      {
        contract: '0xabc',
        token_id: '9',
        artist: 'fixture artist',
        transactions_count: '2',
        token_count: '3',
        total_royalties: '1.23456789'
      }
    ]);
    const url = `https://arweave.net/${'A'.repeat(43)}`;
    jest.mocked(arweaveFileUploader.uploadFile).mockResolvedValue({ url });

    await findRoyalties();

    expect(fetchRoyalties).toHaveBeenCalledWith(
      new Date('2026-12-31T00:00:00.000Z'),
      new Date('2026-12-31T23:59:59.999Z')
    );
    expect(arweaveFileUploader.uploadFile).toHaveBeenCalledWith(
      expect.any(Buffer),
      'text/csv'
    );
    const csv = jest.mocked(arweaveFileUploader.uploadFile).mock.calls[0][0];
    expect(csv.toString()).toContain('2026-12-31');
    expect(csv.toString()).toContain('1.23456789');
    expect(logPublicationReceipt).toHaveBeenCalledWith(
      expect.any(String),
      'royalties',
      { date: '2026-12-31', url },
      expect.any(Function)
    );
    const persist = jest.mocked(logPublicationReceipt).mock.calls[0][3];
    await persist();
    expect(persistRoyaltiesUpload).toHaveBeenCalledWith(
      new Date('2026-12-31T00:00:00.000Z'),
      url
    );
  } finally {
    // Shared pool teardown runs before this file's afterEach hooks.
    jest.useRealTimers();
  }
});
