import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as SwaggerUI from 'swagger-ui-express';

/**
 * Returns a function that gives what `compute` returns, calling `compute` on
 * the first call only and keeping the result for the life of the process. A
 * call that throws keeps nothing, so the next call tries again.
 */
export function computeOnFirstUse<T>(compute: () => T): () => T {
  let computed: { readonly value: T } | undefined;
  return () => {
    computed ??= { value: compute() };
    return computed.value;
  };
}

/**
 * The Swagger UI handlers for one mount path, set up on the first request
 * under it instead of when the app is wired, so the document is not read
 * until a request needs it.
 *
 * `SwaggerUI.setup` also stores the page's init script in swagger-ui-express,
 * where `SwaggerUI.serve` answers `swagger-ui-init.js` from. Other routers'
 * `setup` calls (the oracle docs at import) overwrite that same script. So the
 * first handler makes sure the setup has run, once per process, before any
 * file under the mount path is served, whichever file a new process is asked
 * for first.
 *
 * A document that cannot be parsed fails only the requests that need it,
 * through the app's error handlers, and the next such request parses again.
 */
export function swaggerUiOnFirstUse(
  getDocument: () => SwaggerUI.JsonObject,
  opts: SwaggerUI.SwaggerUiOptions,
  options?: SwaggerUI.SwaggerOptions
): RequestHandler[] {
  const getPage = computeOnFirstUse(() =>
    SwaggerUI.setup(getDocument(), opts, options)
  );
  return [
    (_req: Request, _res: Response, next: NextFunction) => {
      getPage();
      next();
    },
    ...SwaggerUI.serve,
    (req: Request, res: Response, next: NextFunction) =>
      getPage()(req, res, next)
  ];
}
