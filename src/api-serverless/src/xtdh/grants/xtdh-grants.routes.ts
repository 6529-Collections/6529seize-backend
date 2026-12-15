import { asyncRouter } from '../../async.router';
import {
  getAuthenticationContext,
  maybeAuthenticatedUser
} from '../../auth/auth';
import { Request, Response } from 'express';
import { ApiResponse } from '../../api-response';
import { getValidatedByJoiOrThrow } from '../../validation';
import { Timer } from '../../../../time';
import { xTdhGrantApiConverter } from './xtdh-grant.api-converter';
import {
  XTdhGrantSearchRequestApiModel,
  XTdhGrantSearchRequestApiModelSchema,
  XTdhGrantTokensSearchRequestApiModel,
  XTdhGrantTokensSearchRequestApiModelSchema
} from './xtdh-grant-search-request.api-model';
import { RequestContext } from '../../../../request.context';
import { xTdhGrantsFinder } from '../../../../xtdh/xtdh-grants.finder';
import { ApiXTdhGrantsPage } from '../../generated/models/ApiXTdhGrantsPage';
import { ApiXTdhGrant } from '../../generated/models/ApiXTdhGrant';
import { ApiXTdhGrantTokensPage } from '../../generated/models/ApiXTdhGrantTokensPage';
import { XTdhDisabledException } from '@/xtdh/xtdh-disabled';

const router = asyncRouter();

router.get(
  '/',
  maybeAuthenticatedUser(),
  async (
    req: Request<any, any, any, XTdhGrantSearchRequestApiModel, any>,
    res: Response<ApiResponse<ApiXTdhGrantsPage>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const ctx: RequestContext = { timer, authenticationContext };
    const searchRequestApiModel = getValidatedByJoiOrThrow(
      req.query,
      XTdhGrantSearchRequestApiModelSchema
    );
    const searchModel = await xTdhGrantApiConverter.prepApiSearchRequest(
      searchRequestApiModel,
      ctx
    );
    const results = await xTdhGrantsFinder.searchForPage(searchModel, ctx);
    const apiItems =
      await xTdhGrantApiConverter.fromXTdhGrantModelsToApiXTdhGrants(
        results.items,
        ctx
      );
    res.send({
      count: results.count,
      page: results.page,
      next: results.next,
      data: apiItems
    });
  }
);

router.get(
  '/:id',
  maybeAuthenticatedUser(),
  async (
    req: Request<{ id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiXTdhGrant>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const ctx: RequestContext = { timer, authenticationContext };
    const grantId = req.params.id;
    const grantModel = await xTdhGrantsFinder.getGrantByIdOrThrow(grantId, ctx);
    const grant = await xTdhGrantApiConverter.fromXTdhGrantModelToApiXTdhGrant(
      grantModel,
      ctx
    );
    res.send(grant);
  }
);

// xTDH is retired: grant writes are refused with 423 XTDH_DISABLED before
// authentication or validation, as identity writes are refused now that
// identities live on the 6529 chain.
router.post('/:id', () => {
  throw new XTdhDisabledException();
});

router.get(
  '/:id/tokens',
  maybeAuthenticatedUser(),
  async (
    req: Request<
      { id: string },
      any,
      any,
      XTdhGrantTokensSearchRequestApiModel,
      any
    >,
    res: Response<ApiResponse<ApiXTdhGrantTokensPage>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const ctx: RequestContext = { timer, authenticationContext };
    const searchModel = getValidatedByJoiOrThrow(
      { ...req.query, grant_id: req.params.id },
      XTdhGrantTokensSearchRequestApiModelSchema
    );
    const results = await xTdhGrantsFinder.searchForTokens(searchModel, ctx);
    res.send({
      count: results.count,
      page: results.page,
      next: results.next,
      data: results.items
    });
  }
);

router.post('/', () => {
  throw new XTdhDisabledException();
});

export default router;
