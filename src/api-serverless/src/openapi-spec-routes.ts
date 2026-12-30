import type { Request, Response } from 'express';

/** An Express app or router: anything that registers GET routes. */
interface GetRouteRegistrar {
  get(path: string, handler: (req: Request, res: Response) => void): unknown;
}

export function registerOpenApiSpecRoutes(
  router: GetRouteRegistrar,
  openApiYamlRaw: string,
  getOpenApiDocument: () => unknown
) {
  // The spec download itself is intentionally omitted from the OpenAPI paths.
  router.get('/openapi.yaml', (_req: Request, res: Response) => {
    res.type('application/yaml').send(openApiYamlRaw);
  });
  // The spec download itself is intentionally omitted from the OpenAPI paths.
  router.get('/openapi.json', (_req: Request, res: Response) => {
    res.json(getOpenApiDocument());
  });
}
