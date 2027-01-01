import { getAuthenticationContext } from '../auth/auth';
import { getValidatedByJoiOrThrow } from '../validation';
import { ActivityEventTargetType } from '../../../entities/IActivityEvent';
import * as Joi from 'joi';
import { ForbiddenException } from '../../../exceptions';
import { identitySubscriptionsApiService } from './identity-subscriptions.api.service';
import { identityFetcher } from '../identities/identity.fetcher';
import { Timer } from '../../../time';
import type {
  GetIncomingSubscriptionsForTargetRequest,
  GetIncomingSubscriptionsForTargetResponse,
  GetOutgoingSubscriptionsRequest,
  GetOutgoingSubscriptionsResponse
} from '@/api/generated/routes/operations';

export async function handleGetOutgoingSubscriptions(
  req: GetOutgoingSubscriptionsRequest
): Promise<GetOutgoingSubscriptionsResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const authenticatedUsedId = authenticationContext.getActingAsId();
  if (!authenticatedUsedId) {
    throw new ForbiddenException(`Create a profile before using this service`);
  }
  const params = getValidatedByJoiOrThrow(
    { ...req.params, ...req.query, subscriber_id: authenticatedUsedId },
    OutgoingIdentitySubscriptionsParamsSchema
  );
  return await identitySubscriptionsApiService.findOutgoingSubscriptionsOfType(
    params,
    authenticationContext
  );
}

export async function handleGetIncomingSubscriptionsForTarget(
  req: GetIncomingSubscriptionsForTargetRequest
): Promise<GetIncomingSubscriptionsForTargetResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  let targetId: string | null = req.params.target_id;
  if (req.params.target_type === ActivityEventTargetType.IDENTITY) {
    targetId = await identityFetcher.getProfileIdByIdentityKeyOrThrow(
      { identityKey: targetId },
      { timer }
    );
  }
  const params = getValidatedByJoiOrThrow(
    {
      target_type: req.params.target_type,
      target_id: targetId,
      ...req.query
    },
    IncomingIdentitySubscriptionsParamsSchema
  );
  return await identitySubscriptionsApiService.findIncomingSubscriptionsOfType(
    params,
    { authenticationContext, timer }
  );
}

export interface IncomingIdentitySubscriptionsParams {
  readonly page: number;
  readonly page_size: number;
  readonly target_id: string;
  readonly target_type: ActivityEventTargetType;
}

export interface OutgoingIdentitySubscriptionsParams {
  readonly page: number;
  readonly page_size: number;
  readonly subscriber_id: string;
  readonly target_type: ActivityEventTargetType;
}

export const IncomingIdentitySubscriptionsParamsSchema =
  Joi.object<IncomingIdentitySubscriptionsParams>({
    page: Joi.number().optional().integer().min(1).default(1),
    page_size: Joi.number().optional().integer().min(1).max(100).default(10),
    target_id: Joi.string().required(),
    target_type: Joi.string()
      .valid(...Object.values(ActivityEventTargetType))
      .required()
  });

export const OutgoingIdentitySubscriptionsParamsSchema =
  Joi.object<OutgoingIdentitySubscriptionsParams>({
    page: Joi.number().optional().integer().min(1).default(1),
    page_size: Joi.number().optional().integer().min(1).max(100).default(10),
    subscriber_id: Joi.string().required(),
    target_type: Joi.string()
      .valid(...Object.values(ActivityEventTargetType))
      .required()
  });
