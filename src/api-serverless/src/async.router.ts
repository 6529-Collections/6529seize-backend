// This must be require and not import because of how async-express-decorator works
const toAsyncRouter = require('async-express-decorator');
import { Router, RouterOptions } from 'express';
import { trackRouter } from '@/api/route-templates';

// The decorator's defaults omit PATCH, leaving rejected PATCH handlers unhandled.
toAsyncRouter.setMethods([...toAsyncRouter.getMethods(), 'patch']);

/**
 * Every API router is created here. It is tracked so that a request's route
 * label (`GET /api/identities/:identity`) comes from how its route was
 * registered, with no per-route code.
 */
export function asyncRouter(opts?: RouterOptions): Router {
  return trackRouter(toAsyncRouter(Router(opts)));
}
