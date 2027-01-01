import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  IPFS_UPLOAD_TIMEOUT_MS,
  IpfsFileUploader
} from '@/attachments/ipfs-file-uploader';

const realFetch = globalThis.fetch;
let fetchMock: jest.SpiedFunction<typeof fetch>;
const originalEndpoint = process.env.IPFS_API_ENDPOINT;
const originalUploadPath = process.env.IPFS_API_UPLOAD_PATH;

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function respond(body: string, status = 200) {
  fetchMock.mockResolvedValue(new Response(body, { status }));
}

describe('IpfsFileUploader', () => {
  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, 'fetch').mockReset();
    process.env.IPFS_API_ENDPOINT = 'https://ipfs-api.example.test/';
    delete process.env.IPFS_API_UPLOAD_PATH;
  });

  afterEach(() => fetchMock.mockRestore());

  afterAll(() => {
    restoreEnv('IPFS_API_ENDPOINT', originalEndpoint);
    restoreEnv('IPFS_API_UPLOAD_PATH', originalUploadPath);
  });

  it('pins a single file without a wrapping directory', async () => {
    respond('{"Name":"pfp.png","Hash":"QmSingleFile","Size":"10"}\n');

    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'pfp.png',
        fileBuffer: Buffer.from('png'),
        contentType: 'image/png'
      })
    ).resolves.toEqual({ cid: 'QmSingleFile', url: 'ipfs://QmSingleFile' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ipfs-api.example.test/api/v0/add?pin=true',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('keeps directory uploads wrapped and addressed by the root cid', async () => {
    respond(
      [
        '{"Name":"index.html","Hash":"QmChild"}',
        '{"Name":"","Hash":"QmRoot"}'
      ].join('\n')
    );

    await expect(
      new IpfsFileUploader().uploadDirectory({
        files: [
          {
            fileName: 'index.html',
            fileBuffer: Buffer.from('<p></p>'),
            contentType: 'text/html'
          }
        ]
      })
    ).resolves.toEqual({
      cid: 'QmRoot',
      url: 'ipfs://QmRoot',
      files: { 'index.html': 'ipfs://QmRoot/index.html' }
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ipfs-api.example.test/api/v0/add?pin=true&wrap-with-directory=true',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it.each([
    ['/custom/add?pin=true&wrap-with-directory=true', '/custom/add?pin=true'],
    [
      '/custom/add?wrap-with-directory=true&pin=true&cid-version=1',
      '/custom/add?pin=true&cid-version=1'
    ],
    ['/custom/add?wrap-with-directory=true', '/custom/add'],
    ['/custom/add', '/custom/add']
  ])(
    'derives the single-file path from IPFS_API_UPLOAD_PATH %s',
    async (configuredPath, expectedPath) => {
      process.env.IPFS_API_UPLOAD_PATH = configuredPath;
      respond('{"Name":"pfp.png","Hash":"QmSingleFile"}');

      await new IpfsFileUploader().uploadFile({
        fileName: 'pfp.png',
        fileBuffer: Buffer.from('png'),
        contentType: 'image/png'
      });

      expect(fetchMock).toHaveBeenCalledWith(
        `https://ipfs-api.example.test${expectedPath}`,
        expect.objectContaining({ method: 'POST' })
      );
    }
  );

  it.each([
    [
      undefined,
      '/api/v0/add?pin=true&cid-version=1&raw-leaves=true&chunker=size-262144'
    ],
    [
      '/custom/add?wrap-with-directory=true&pin=true&cid-version=0&chunker=size-1048576',
      '/custom/add?pin=true&cid-version=1&chunker=size-262144&raw-leaves=true'
    ],
    [
      '/custom/add',
      '/custom/add?pin=true&cid-version=1&raw-leaves=true&chunker=size-262144'
    ],
    [
      '/custom/add?pin=false',
      '/custom/add?pin=true&cid-version=1&raw-leaves=true&chunker=size-262144'
    ]
  ])(
    'adds one file under the fixed CID profile whatever IPFS_API_UPLOAD_PATH %s sets',
    async (configuredPath, expectedPath) => {
      if (configuredPath !== undefined) {
        process.env.IPFS_API_UPLOAD_PATH = configuredPath;
      }
      const cid = 'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e';
      respond(`{"Name":"media","Hash":"${cid}","Size":"11"}
`);

      await expect(
        new IpfsFileUploader().uploadFileWithFixedCidProfile({
          fileName: 'media',
          fileBuffer: Buffer.from('hello world'),
          contentType: 'image/png'
        })
      ).resolves.toEqual({ cid, url: `ipfs://${cid}` });
      expect(fetchMock).toHaveBeenCalledWith(
        `https://ipfs-api.example.test${expectedPath}`,
        expect.objectContaining({ method: 'POST' })
      );
    }
  );

  it('reports a failed upload with its status', async () => {
    respond('rate limited', 503);

    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'pfp.png',
        fileBuffer: Buffer.from('png'),
        contentType: 'image/png'
      })
    ).rejects.toThrow('IPFS upload failed with status 503: rate limited');
  });

  it('bounds each add, response included, with a 120 second abort signal', async () => {
    const signal = new AbortController().signal;
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
    respond('{"Name":"","Hash":"QmRoot"}');
    try {
      await new IpfsFileUploader().uploadDirectory({
        files: [
          {
            fileName: 'a.pdf',
            fileBuffer: Buffer.from('pdf'),
            contentType: 'application/pdf'
          }
        ]
      });
      expect(IPFS_UPLOAD_TIMEOUT_MS).toBe(120_000);
      expect(timeout).toHaveBeenCalledWith(IPFS_UPLOAD_TIMEOUT_MS);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal })
      );
    } finally {
      timeout.mockRestore();
    }
  });

  it('sends repeated binary file parts across a 307 redirect', async () => {
    const calls: { url?: string; method?: string; multipart: Response }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (data: Buffer) => chunks.push(data));
      request.on('end', () => {
        calls.push({
          url: request.url,
          method: request.method,
          multipart: new Response(Uint8Array.from(Buffer.concat(chunks)), {
            headers: { 'content-type': request.headers['content-type'] ?? '' }
          })
        });
        if (request.url === '/upload') {
          response.writeHead(307, { location: '/target' });
          response.end();
        } else {
          response.end('{"Name":"","Hash":"QmRoot"}');
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const { port } = server.address() as AddressInfo;
      process.env.IPFS_API_ENDPOINT = `http://127.0.0.1:${port}`;
      process.env.IPFS_API_UPLOAD_PATH = '/upload';
      fetchMock.mockImplementation(realFetch);
      const files = [
        {
          fileName: 'one.png',
          fileBuffer: Buffer.from([1, 0, 128, 255, 2]).subarray(1, 4),
          contentType: 'image/png'
        },
        {
          fileName: 'two.txt',
          fileBuffer: Buffer.from('file two'),
          contentType: 'text/plain'
        }
      ];
      const result = await new IpfsFileUploader().uploadDirectory({ files });
      expect(result.cid).toBe('QmRoot');
      expect(calls.map((call) => call.url)).toEqual(['/upload', '/target']);
      for (const call of calls) {
        expect(call.method).toBe('POST');
        const parts = (await call.multipart.formData()).getAll('file');
        expect(parts).toHaveLength(2);
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (typeof part === 'string') throw new Error('Expected a file');
          expect(part.name).toBe(files[i].fileName);
          expect(part.type).toBe(files[i].contentType);
          expect(Buffer.from(await part.arrayBuffer())).toEqual(
            files[i].fileBuffer
          );
        }
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  it('shares a deadline and preserves GET after a POST becomes a read', async () => {
    const redirect = new Response('moved', {
      status: 303,
      headers: { location: '/result' }
    });
    fetchMock
      .mockResolvedValueOnce(redirect)
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'moved' }
        })
      )
      .mockResolvedValueOnce(new Response('{"Hash":"QmRoot"}'));

    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'ipfs.txt',
        fileBuffer: Buffer.from('payload'),
        contentType: 'text/plain'
      })
    ).resolves.toMatchObject({ cid: 'QmRoot' });
    const calls = fetchMock.mock.calls;
    expect(calls.map(([, options]) => options?.method)).toEqual([
      'POST',
      'GET',
      'GET'
    ]);
    expect(redirect.bodyUsed).toBe(true);
    for (const [, options] of calls.slice(1)) {
      expect(options?.signal).toBe(calls[0][1]?.signal);
      expect(options?.body).toBeUndefined();
    }
    expect(calls[2][0]).toBe('https://ipfs-api.example.test/moved');
  });

  it('does not forward file contents to a different origin', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 308,
        headers: { location: 'https://other.example.test/add' }
      })
    );
    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'ipfs.txt',
        fileBuffer: Buffer.from('payload'),
        contentType: 'text/plain'
      })
    ).rejects.toThrow('IPFS upload redirected to a different origin');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps configured authentication on the original origin only', async () => {
    const user = 'test name';
    const part = 'file:part/@';
    const host = 'ipfs.example.test';
    process.env.IPFS_API_ENDPOINT = `https://${encodeURIComponent(user)}:${encodeURIComponent(part)}@${host}/`;
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, { status: 307, headers: { location: '/next' } })
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://other.example.test/final' }
        })
      );

    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'one.txt',
        fileBuffer: Buffer.from('one'),
        contentType: 'text/plain'
      })
    ).rejects.toThrow('IPFS upload redirected to a different origin');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const authorization = Buffer.from(`${user}:${part}`).toString('base64');
    for (const [url, init] of fetchMock.mock.calls) {
      const target = new URL(String(url));
      expect(target.host).toBe(host);
      expect(target.username).toBe('');
      expect(target.password).toBe('');
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Basic ${authorization}`
      );
    }
  });

  it('rejects userinfo supplied by a redirect', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { location: 'https://other@ipfs-api.example.test/next' }
      })
    );
    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'one.txt',
        fileBuffer: Buffer.from('one'),
        contentType: 'text/plain'
      })
    ).rejects.toThrow('Unexpected IPFS redirect userinfo');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.headers).toBeUndefined();
  });

  it('limits the number of same-origin redirects', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: '/another-add' }
        })
    );
    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'ipfs.txt',
        fileBuffer: Buffer.from('payload'),
        contentType: 'text/plain'
      })
    ).rejects.toThrow('Too many IPFS upload redirects');
    expect(fetchMock).toHaveBeenCalledTimes(21);
  });

  it('aborts a response whose body stalls after its headers arrive', async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        // Headers and a partial body, then nothing: the body never ends.
        response.write('{"Name":"pfp.png","Hash":');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    process.env.IPFS_API_ENDPOINT = `http://127.0.0.1:${port}`;
    fetchMock.mockImplementation(realFetch);
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    // The 120 s timeout, shortened: the same signal reaches the body read.
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => realTimeout(200));
    try {
      await expect(
        new IpfsFileUploader().uploadFile({
          fileName: 'pfp.png',
          fileBuffer: Buffer.from('png'),
          contentType: 'image/png'
        })
      ).rejects.toMatchObject({
        name: expect.stringMatching(/^(AbortError|TimeoutError)$/)
      });
      expect(timeout).toHaveBeenCalledWith(IPFS_UPLOAD_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 10_000);

  it('fails a stalled add once its signal aborts', async () => {
    const controller = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);
    fetchMock.mockImplementation(
      (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          );
        })
    );
    try {
      const upload = new IpfsFileUploader().uploadFile({
        fileName: 'pfp.png',
        fileBuffer: Buffer.from('png'),
        contentType: 'image/png'
      });
      controller.abort();
      await expect(upload).rejects.toThrow('aborted');
    } finally {
      timeout.mockRestore();
    }
  });

  it('requires a configured endpoint', async () => {
    delete process.env.IPFS_API_ENDPOINT;

    await expect(
      new IpfsFileUploader().uploadFile({
        fileName: 'pfp.png',
        fileBuffer: Buffer.from('png'),
        contentType: 'image/png'
      })
    ).rejects.toThrow('IPFS_API_ENDPOINT not configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
