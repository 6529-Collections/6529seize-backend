import type { Express, Request, Response } from 'express';

export function registerOpenApiSpecRoutes(
  app: Pick<Express, 'get'>,
  openApiYamlRaw: string,
  swaggerDocument: unknown
) {
  // The spec download itself is intentionally omitted from the OpenAPI paths.
  app.get('/openapi.yaml', (_req: Request, res: Response) => {
    res.type('application/yaml').send(openApiYamlRaw);
  });
  // The spec download itself is intentionally omitted from the OpenAPI paths.
  app.get('/openapi.json', (_req: Request, res: Response) => {
    res.json(swaggerDocument);
  });
}
