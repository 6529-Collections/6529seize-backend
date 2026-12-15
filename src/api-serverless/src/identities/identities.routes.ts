import { asyncRouter } from '../async.router';
import { getAuthenticationContext, needsAuthenticatedUser } from '../auth/auth';
import { Request, Response } from 'express';
import { ApiResponse } from '../api-response';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import { getValidatedByJoiOrThrow } from '../validation';
import { ApiIdentitySubscriptionActions } from '@/api/generated/models/ApiIdentitySubscriptionActions';
import * as Joi from 'joi';
import { ApiIdentitySubscriptionTargetAction } from '@/api/generated/models/ApiIdentitySubscriptionTargetAction';
import { identitiesService } from './identities.service';
import { ApiIdentity } from '../generated/models/ApiIdentity';
import { ApiIdentityMuteState } from '@/api/generated/models/ApiIdentityMuteState';
import { Timer } from '@/time';
import { identityFetcher } from './identity.fetcher';
import { identityMutesApiService } from '@/api/identity-mutes/identity-mutes.api.service';
import { rejectProxySession } from '@/api/proxy-session-guard';

const router = asyncRouter();

router.get(
  `/:identity_key`,
  async function (
    req: Request<{ identity_key: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiIdentity>>
  ) {
    const identityKey = req.params.identity_key.toLowerCase();
    const timer = Timer.getFromRequest(req);
    const identity =
      await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey },
        { timer }
      );
    if (!identity) {
      throw new NotFoundException(`Identity ${identityKey} not found`);
    }
    res.send(identity);
  }
);

router.post(
  '/:id/mute',
  needsAuthenticatedUser(),
  async (
    req: Request<{ id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiIdentityMuteState>>
  ) => {
    const authenticationContext = await getAuthenticationContext(req);
    const timer = Timer.getFromRequest(req);
    res.send(
      await identityMutesApiService.muteIdentity(req.params.id, {
        authenticationContext,
        timer
      })
    );
  }
);

router.delete(
  '/:id/mute',
  needsAuthenticatedUser(),
  async (
    req: Request<{ id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiIdentityMuteState>>
  ) => {
    const authenticationContext = await getAuthenticationContext(req);
    const timer = Timer.getFromRequest(req);
    res.send(
      await identityMutesApiService.unmuteIdentity(req.params.id, {
        authenticationContext,
        timer
      })
    );
  }
);

router.post(
  '/:id/subscriptions',
  needsAuthenticatedUser(),
  async (
    req: Request<{ id: string }, any, ApiIdentitySubscriptionActions, any, any>,
    res: Response<ApiResponse<ApiIdentitySubscriptionActions>>
  ) => {
    const authenticationContext = await getAuthenticationContext(req);
    const timer = Timer.getFromRequest(req);
    const authenticatedProfileId = authenticationContext.getActingAsId();
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    rejectProxySession(
      authenticationContext,
      `Proxies cannot manage identity subscriptions`
    );
    const request = getValidatedByJoiOrThrow(
      req.body,
      IdentintitySubscriptionActionsSchema
    );
    const identityKey = req.params.id;
    const identityAddress = await identityFetcher
      .getIdentityAndConsolidationsByIdentityKey(
        { identityKey },
        { timer, authenticationContext }
      )
      .then((it) => it?.primary_wallet);
    if (!identityAddress) {
      throw new NotFoundException(`Identity ${identityKey} not found`);
    }
    const activeActions =
      await identitiesService.addIdentitySubscriptionActions({
        identityAddress: identityAddress,
        subscriber: authenticatedProfileId,
        actions: request.actions
      });
    res.send({
      actions: activeActions
    });
  }
);

router.delete(
  '/:id/subscriptions',
  needsAuthenticatedUser(),
  async (
    req: Request<{ id: string }, any, ApiIdentitySubscriptionActions, any, any>,
    res: Response<ApiResponse<ApiIdentitySubscriptionActions>>
  ) => {
    const authenticationContext = await getAuthenticationContext(req);
    const timer = Timer.getFromRequest(req);
    const authenticatedProfileId = authenticationContext.getActingAsId();
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    rejectProxySession(
      authenticationContext,
      `Proxies cannot manage identity subscriptions`
    );
    const request = getValidatedByJoiOrThrow(
      req.body,
      IdentintitySubscriptionActionsSchema
    );
    const identityKey = req.params.id;
    const identityAddress = await identityFetcher
      .getIdentityAndConsolidationsByIdentityKey(
        { identityKey },
        { timer, authenticationContext }
      )
      .then((it) => it?.primary_wallet);
    if (!identityAddress) {
      throw new NotFoundException(`Identity ${identityKey} not found`);
    }
    const activeActions =
      await identitiesService.removeIdentitySubscriptionActions({
        identityAddress: identityAddress,
        subscriber: authenticatedProfileId,
        actions: request.actions.filter(
          (it) => it !== ApiIdentitySubscriptionTargetAction.DropVoted
        )
      });
    res.send({
      actions: activeActions
    });
  }
);

const IdentintitySubscriptionActionsSchema =
  Joi.object<ApiIdentitySubscriptionActions>({
    actions: Joi.array()
      .items(
        Joi.string().valid(
          ...Object.values(ApiIdentitySubscriptionTargetAction)
        )
      )
      .required()
  });

export default router;
