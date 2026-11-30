const mockFetchRoyalties = jest.fn();

jest.mock('./db', () => ({
  fetchRoyalties: (...args: unknown[]) => mockFetchRoyalties(...args),
  persistRoyaltiesUpload: jest.fn()
}));
jest.mock('./mint-log/mint-log-receipts', () => ({
  logPublicationReceipt: jest.fn()
}));

import { findRoyalties } from './royalties';

describe('findRoyalties', () => {
  afterEach(() => {
    jest.useRealTimers();
    mockFetchRoyalties.mockReset();
  });

  it.each([
    ['2026-12-01T02:01:00.000Z', '2026-11-30'],
    ['2027-01-01T02:01:00.000Z', '2026-12-31'],
    ['2026-11-30T02:01:00.000Z', '2026-11-29']
  ])('on %s reads the royalties of %s, in UTC', async (now, day) => {
    jest.useFakeTimers({ now: new Date(now) });
    // Stops the run before anything is uploaded.
    mockFetchRoyalties.mockRejectedValue(new Error('read only'));

    await expect(findRoyalties()).rejects.toThrow('read only');

    const [start, end] = mockFetchRoyalties.mock.calls[0] as [Date, Date];
    expect(start.toISOString()).toBe(`${day}T00:00:00.000Z`);
    expect(end.toISOString()).toBe(`${day}T23:59:59.999Z`);
  });
});
