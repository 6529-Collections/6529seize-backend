import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import fc from 'fast-check';
import type * as SwaggerUI from 'swagger-ui-express';
import { computeOnFirstUse, swaggerUiOnFirstUse } from '@/api/openapi-docs';
import { registerOpenApiSpecRoutes } from '@/api/openapi-spec-routes';

describe('computeOnFirstUse', () => {
  it('computes nothing until the first call', () => {
    const compute = jest.fn(() => 'value');
    computeOnFirstUse(compute);
    expect(compute).not.toHaveBeenCalled();
  });

  it('computes once and gives the same value to every call', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), (calls) => {
        const value = { parsed: true };
        const compute = jest.fn(() => value);
        const get = computeOnFirstUse(compute);
        const values = Array.from({ length: calls }, () => get());
        expect(compute).toHaveBeenCalledTimes(1);
        expect(values.every((given) => given === value)).toBe(true);
      })
    );
  });

  it('keeps an undefined result instead of computing again', () => {
    const compute = jest.fn(() => undefined);
    const get = computeOnFirstUse(compute);
    get();
    get();
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('keeps nothing from a call that throws, so the next call tries again', () => {
    const compute = jest
      .fn<string, []>()
      .mockImplementationOnce(() => {
        throw new Error('unreadable');
      })
      .mockReturnValue('value');
    const get = computeOnFirstUse(compute);
    expect(() => get()).toThrow('unreadable');
    expect(get()).toBe('value');
    expect(get()).toBe('value');
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe('the docs and spec routes when the document cannot be parsed', () => {
  async function withServer<T>(
    app: express.Express,
    callback: (baseUrl: string) => Promise<T>
  ): Promise<T> {
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const { port } = server.address() as AddressInfo;
      return await callback(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('fails only those requests, through the error handlers, and parses again on the next one', async () => {
    const parse = jest
      .fn<SwaggerUI.JsonObject, []>()
      .mockImplementationOnce(() => {
        throw new Error('malformed openapi.yaml');
      })
      .mockReturnValue({ openapi: '3.0.3', info: { title: 'Parsed' } });
    const getDocument = computeOnFirstUse(parse);
    const app = express();
    app.get('/other', (_req, res) => {
      res.send('other');
    });
    registerOpenApiSpecRoutes(app, 'openapi: 3.0.3\n', getDocument);
    app.use('/docs', swaggerUiOnFirstUse(getDocument, {}));
    app.use(
      (
        error: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        res.status(500).send(error.message);
      }
    );

    await withServer(app, async (baseUrl) => {
      const failed = await fetch(`${baseUrl}/openapi.json`);
      expect(failed.status).toBe(500);
      await expect(failed.text()).resolves.toBe('malformed openapi.yaml');

      const others = await Promise.all(
        ['/other', '/openapi.yaml'].map((path) => fetch(`${baseUrl}${path}`))
      );
      expect(others.map(({ status }) => status)).toEqual([200, 200]);

      const json = await fetch(`${baseUrl}/openapi.json`);
      await expect(json.json()).resolves.toEqual({
        openapi: '3.0.3',
        info: { title: 'Parsed' }
      });
      const init = await fetch(`${baseUrl}/docs/swagger-ui-init.js`);
      await expect(init.text()).resolves.toContain('"title": "Parsed"');
    });
    expect(parse).toHaveBeenCalledTimes(2);
  });
});
