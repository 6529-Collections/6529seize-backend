import { publicFetch } from '@/http/public-fetch';
import { verifyClaimFile } from './claim-publication';
jest.mock('@/http/public-fetch', () => ({ publicFetch: jest.fn() }));
const read = jest.mocked(publicFetch);
const id = 'x'.repeat(43);
const bytes = Buffer.from('{"name":"card"}');
function response(body: Buffer, status = 200) {
  return {
    status,
    ok: status === 200,
    body,
    headers: new Headers(),
    finalUrl: 'https://arweave.net/' + id
  };
}
beforeEach(() => jest.resetAllMocks());
it('advances past a wrong HTTP 200 and accepts only the original bytes', async () => {
  read
    .mockResolvedValueOnce(response(Buffer.alloc(bytes.length)))
    .mockResolvedValueOnce(response(bytes));
  await verifyClaimFile(id, bytes, new AbortController().signal);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0][0]).not.toBe(read.mock.calls[1][0]);
  expect(read.mock.calls[1][1]).toMatchObject({
    maxBytes: bytes.length,
    httpsOnly: true
  });
});
it.each([
  response(Buffer.alloc(0)),
  response(bytes, 202),
  response(Buffer.from('x'))
])('rejects missing or unverified content', async (result) => {
  read.mockResolvedValue(result);
  await expect(
    verifyClaimFile(id, bytes, new AbortController().signal)
  ).rejects.toThrow();
});
it('does not start requests after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(verifyClaimFile(id, bytes, controller.signal)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
