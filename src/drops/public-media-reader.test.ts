import { createServer, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readPublicMedia } from '@/drops/public-media-reader';
import { CustomApiCompliantException } from '@/exceptions';

describe('readPublicMedia', () => {
  let server: Server;
  let respond: (res: ServerResponse) => void;
  let origin: string;

  beforeAll(async () => {
    server = createServer((_req, res) => respond(res));
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const expectTooLarge = async (reading: Promise<Buffer>) => {
    const error = await reading.then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(CustomApiCompliantException);
    expect((error as CustomApiCompliantException).getStatusCode()).toBe(413);
    expect((error as CustomApiCompliantException).code).toBe('MEDIA_TOO_LARGE');
  };

  it('returns the bytes of the file when they fit', async () => {
    const body = Buffer.from('published bytes');
    respond = (res) => res.end(body);

    await expect(readPublicMedia(`${origin}/a.png`, 100)).resolves.toEqual(
      body
    );
  });

  it('accepts a file of exactly the limit', async () => {
    respond = (res) => res.end(Buffer.alloc(64, 1));

    const bytes = await readPublicMedia(`${origin}/a.png`, 64);

    expect(bytes.length).toBe(64);
  });

  it('refuses a file whose declared length is above the limit', async () => {
    respond = (res) => res.end(Buffer.alloc(65, 1));

    await expectTooLarge(readPublicMedia(`${origin}/a.png`, 64));
  });

  it('refuses a file that arrives larger than the limit without a declared length', async () => {
    respond = (res) => {
      // Two writes without a length header: the response is chunked.
      res.write(Buffer.alloc(40, 1));
      res.end(Buffer.alloc(40, 2));
    };

    await expectTooLarge(readPublicMedia(`${origin}/a.png`, 64));
  });

  it('fails on a status other than success', async () => {
    respond = (res) => {
      res.statusCode = 404;
      res.end('missing');
    };

    await expect(readPublicMedia(`${origin}/a.png`, 64)).rejects.toThrow(
      'Reading media failed with status 404'
    );
  });

  it.each([200, 206])(
    'refuses a ranged response with status %s',
    async (status) => {
      respond = (res) => {
        res.writeHead(status, { 'Content-Range': 'bytes 0-2/9' });
        res.end('abc');
      };
      await expect(readPublicMedia(origin, 64)).rejects.toMatchObject({
        code: 'DROP_MEDIA_IPFS_PIN_READ_FAILED'
      });
    }
  );

  it('refuses a truncated response and accepts a complete retry', async () => {
    respond = (res) => {
      res.writeHead(200, { 'Content-Length': '9', Connection: 'close' });
      res.end('abc');
    };
    await expect(readPublicMedia(origin, 64)).rejects.toMatchObject({
      code: 'DROP_MEDIA_IPFS_PIN_READ_FAILED'
    });
    respond = (res) => res.end('abcdefghi');
    await expect(readPublicMedia(origin, 64)).resolves.toEqual(
      Buffer.from('abcdefghi')
    );
  });

  it('follows no redirect', async () => {
    respond = (res) => {
      res.statusCode = 302;
      res.setHeader('location', 'http://127.0.0.1:9/elsewhere');
      res.end();
    };

    await expect(readPublicMedia(`${origin}/a.png`, 64)).rejects.toThrow();
  });
});
