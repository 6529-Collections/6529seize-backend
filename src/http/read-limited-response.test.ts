import { ReadableStream } from 'node:stream/web';
import { readLimitedResponse } from './read-limited-response';

function streamFixture() {
  const cancel = jest.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(0, 255));
      controller.enqueue(Uint8Array.of(128));
    },
    cancel
  });
  return { stream, cancel };
}

describe('readLimitedResponse', () => {
  it('preserves binary data up to the limit, including an empty response', async () => {
    const signal = new Response(Uint8Array.of(0, 255, 128));
    await expect(readLimitedResponse(signal, 3)).resolves.toEqual(
      Buffer.from([0, 255, 128])
    );
    expect(signal.body?.locked).toBe(false);
    await expect(readLimitedResponse(new Response(null), 0)).resolves.toEqual(
      Buffer.alloc(0)
    );
  });

  it('cancels on the first excess chunk, regardless of the advertised length', async () => {
    const { stream, cancel } = streamFixture();
    const response = new Response(stream, {
      headers: { 'content-length': '1' }
    });
    await expect(readLimitedResponse(response, 2)).rejects.toThrow(RangeError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
  });

  it.each([-1, 0.5, Number.NaN])(
    'rejects an invalid limit of %s',
    async (n) => {
      const { stream, cancel } = streamFixture();
      await expect(
        readLimitedResponse(new Response(stream), n)
      ).rejects.toThrow(RangeError);
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  it('releases the reader when reading fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('body failed'));
      }
    });
    const response = new Response(stream);
    await expect(readLimitedResponse(response, 4)).rejects.toThrow(
      'body failed'
    );
    expect(response.body?.locked).toBe(false);
  });
});
