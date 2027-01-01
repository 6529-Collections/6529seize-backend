import { runOpenApiOperation } from '@/api/openapi-validation/openapi-route-validation';

/** An Express route stage as the tests call it: `(req, res, next)`. */
type RouteStage = (req: any, res: any, next?: any) => any;

interface GeneratedAuthRouteOptions {
  /** The operation's documented success status. */
  readonly successStatus?: number;
  /** The route's middleware, in the generated router's order. */
  readonly middleware?: readonly RouteStage[];
}

/**
 * A moved auth route as the generated router registers it, for the unit
 * tests that call the auth routes without Express: the route's middleware in
 * order, then the handler run by `runOpenApiOperation` with the documented
 * success status. The last stage takes `(req, res)`, like the hand-wired
 * route handlers these tests called before the move.
 */
export function generatedAuthRoute(
  handler: (req: any) => unknown,
  { successStatus = 200, middleware = [] }: GeneratedAuthRouteOptions = {}
): RouteStage[] {
  return [
    ...middleware,
    async (req: any, res: any) => {
      req.res ??= res;
      await runOpenApiOperation(
        req,
        res,
        () => handler(req) as Promise<unknown>,
        successStatus
      );
    }
  ];
}
