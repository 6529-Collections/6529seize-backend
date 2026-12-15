import { getWalletOrThrow } from '@/api/auth/auth';
import { ApiCreateNewProfileProxy } from '@/api/generated/models/ApiCreateNewProfileProxy';
import { ApiCreateNewProfileProxyAllocateCicAction } from '@/api/generated/models/ApiCreateNewProfileProxyAllocateCicAction';
import { ApiCreateNewProfileProxyAllocateRepAction } from '@/api/generated/models/ApiCreateNewProfileProxyAllocateRepAction';
import { ApiCreateNewProfileProxyCreateWaveAction } from '@/api/generated/models/ApiCreateNewProfileProxyCreateWaveAction';
import { ApiCreateNewProfileProxyPublishCmsAction } from '@/api/generated/models/ApiCreateNewProfileProxyPublishCmsAction';
import { ApiCreateNewProfileProxyRateWaveDropAction } from '@/api/generated/models/ApiCreateNewProfileProxyRateWaveDropAction';
import { ApiCreateNewProfileProxyReadWaveAction } from '@/api/generated/models/ApiCreateNewProfileProxyReadWaveAction';
import {
  AcceptActionRequest as AcceptActionBody,
  AcceptActionRequestActionEnum
} from '@/api/generated/models/AcceptActionRequest';
import { ApiProfileProxyAction } from '@/api/generated/models/ApiProfileProxyAction';
import { ApiProfileProxyActionType } from '@/api/generated/models/ApiProfileProxyActionType';
import { ApiUpdateProxyActionRequest } from '@/api/generated/models/ApiUpdateProxyActionRequest';
import type {
  AcceptActionRequest,
  AcceptActionResponse,
  AddActionToProxyRequest,
  AddActionToProxyResponse,
  CreateProxyRequest,
  CreateProxyResponse,
  GetProxyByIdRequest,
  GetProxyByIdResponse,
  UpdateActionRequest,
  UpdateActionResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { ProxyApiRequestAction } from '@/api/proxies/proxies.api.types';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { assertUnreachable } from '@/assertions';
import { ProfileProxyActionEntity } from '@/entities/IProfileProxyAction';
import { BadRequestException } from '@/exceptions';
import { Timer } from '@/time';
import * as Joi from 'joi';

export async function handleGetProxyById(
  req: GetProxyByIdRequest
): Promise<GetProxyByIdResponse> {
  // The spec names the path parameter proxyId; the old route called it proxy_id.
  return profileProxyApiService.getProfileProxyByIdOrThrow({
    proxy_id: req.params.proxyId
  });
}

async function getProfileIdOrThrow(
  req: Parameters<typeof getWalletOrThrow>[0],
  noProfileMessage: string
): Promise<string> {
  const profileId = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: getWalletOrThrow(req) },
    { timer: Timer.getFromRequest(req) }
  );
  if (!profileId) {
    throw new BadRequestException(noProfileMessage);
  }
  return profileId;
}

/**
 * The routes have always sent the stored action row as it is; the spec
 * documents it as ApiProfileProxyAction, which has the same fields.
 */
function asApiProfileProxyAction(
  action: ProfileProxyActionEntity
): ApiProfileProxyAction {
  return action as unknown as ApiProfileProxyAction;
}

export async function handleCreateProxy(
  req: CreateProxyRequest
): Promise<CreateProxyResponse> {
  const newProxy = getValidatedByJoiOrThrow(req.body, NewProfileProxySchema);
  const grantorProfileId = await getProfileIdOrThrow(
    req,
    'You need to create a profile before you can manage a proxy'
  );
  return profileProxyApiService.createProfileProxy({
    params: newProxy,
    grantorProfileId
  });
}

function validateNewProxyAction(body: ProxyApiRequestAction) {
  if (!body.action_type) {
    throw new BadRequestException('Action type is required');
  }
  const type = body.action_type;
  switch (type) {
    case ApiProfileProxyActionType.AllocateRep:
      getValidatedByJoiOrThrow(body, NewProfileProxyAllocateRepActionSchema);
      break;
    case ApiProfileProxyActionType.AllocateCic:
      getValidatedByJoiOrThrow(body, NewProfileProxyAllocateCicActionSchema);
      break;
    case ApiProfileProxyActionType.CreateWave:
      getValidatedByJoiOrThrow(body, NewProfileProxyCreateWaveActionSchema);
      break;
    case ApiProfileProxyActionType.ReadWave:
      getValidatedByJoiOrThrow(body, NewProfileProxyReadWaveActionSchema);
      break;
    case ApiProfileProxyActionType.CreateDropToWave:
      getValidatedByJoiOrThrow(
        body,
        NewProfileProxyCreateDropToWaveActionSchema
      );
      break;
    case ApiProfileProxyActionType.RateWaveDrop:
      getValidatedByJoiOrThrow(body, NewProfileProxyRateWaveDropActionSchema);
      break;
    case ApiProfileProxyActionType.PublishCms:
      getValidatedByJoiOrThrow(body, NewProfileProxyPublishCmsActionSchema);
      break;
    default:
      assertUnreachable(type);
      throw new BadRequestException('Invalid action type');
  }
}

export async function handleAddActionToProxy(
  req: AddActionToProxyRequest
): Promise<AddActionToProxyResponse> {
  // The spec names the path parameter proxyId; the old route called it proxy_id.
  const proxy_id = req.params.proxyId;
  const requesterProfileId = await getProfileIdOrThrow(
    req,
    'You need to create a profile before you can create a proxy'
  );
  const profileProxy = await profileProxyApiService.getProfileProxyByIdOrThrow({
    proxy_id
  });
  if (profileProxy.created_by.id !== requesterProfileId) {
    throw new BadRequestException('You are not the creator of this proxy');
  }
  // The spec's body is a union of the action shapes; the route has always
  // read it as one of them, checked by its own schema.
  const body = req.body as unknown as ProxyApiRequestAction;
  validateNewProxyAction(body);
  const action = await profileProxyApiService.createProfileProxyAction({
    proxy: profileProxy,
    action: body
  });
  return asApiProfileProxyAction(action);
}

export async function handleAcceptAction(
  req: AcceptActionRequest
): Promise<AcceptActionResponse> {
  // The spec names the path parameters proxyId and actionId; the old route
  // called them proxy_id and action_id.
  const proxy_id = req.params.proxyId;
  const action_id = req.params.actionId;
  const requesterProfileId = await getProfileIdOrThrow(
    req,
    'You need to create a profile before you can manage a proxy'
  );
  const validRequest = getValidatedByJoiOrThrow(
    req.body,
    AcceptActionRequestSchema
  );
  const action = await profileProxyApiService.changeProfileProxyActionStatus({
    proxy_id,
    action_id,
    acceptance_type: validRequest.action,
    profile_id: requesterProfileId
  });
  return asApiProfileProxyAction(action);
}

export async function handleUpdateAction(
  req: UpdateActionRequest
): Promise<UpdateActionResponse> {
  // The spec names the path parameters proxyId and actionId; the old route
  // called them proxy_id and action_id.
  const proxy_id = req.params.proxyId;
  const action_id = req.params.actionId;
  const requesterProfileId = await getProfileIdOrThrow(
    req,
    'You need to create a profile before you can manage a proxy'
  );
  const validRequest = getValidatedByJoiOrThrow(
    req.body,
    UpdateActionRequestSchema
  );
  const action = await profileProxyApiService.updateProfileProxyAction({
    proxy_id,
    action_id,
    credit_amount: validRequest.credit_amount,
    end_time: validRequest.end_time,
    profile_id: requesterProfileId
  });
  return asApiProfileProxyAction(action);
}

const NewProfileProxySchema = Joi.object<ApiCreateNewProfileProxy>({
  target_id: Joi.string().required()
});

const NewProfileProxyAllocateRepActionSchema =
  Joi.object<ApiCreateNewProfileProxyAllocateRepAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.AllocateRep)
      .required(),
    end_time: Joi.number().optional().allow(null),
    credit_amount: Joi.number().integer().min(1).required()
  });

const NewProfileProxyAllocateCicActionSchema =
  Joi.object<ApiCreateNewProfileProxyAllocateCicAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.AllocateCic)
      .required(),
    end_time: Joi.number().optional().allow(null),
    credit_amount: Joi.number().integer().min(1).required()
  });

const NewProfileProxyCreateWaveActionSchema =
  Joi.object<ApiCreateNewProfileProxyCreateWaveAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.CreateWave)
      .required(),
    end_time: Joi.number().optional().allow(null)
  });

const NewProfileProxyReadWaveActionSchema =
  Joi.object<ApiCreateNewProfileProxyReadWaveAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.ReadWave)
      .required(),
    end_time: Joi.number().optional().allow(null)
  });

const NewProfileProxyCreateDropToWaveActionSchema =
  Joi.object<ApiCreateNewProfileProxyCreateWaveAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.CreateDropToWave)
      .required(),
    end_time: Joi.number().optional().allow(null)
  });

const NewProfileProxyRateWaveDropActionSchema =
  Joi.object<ApiCreateNewProfileProxyRateWaveDropAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.RateWaveDrop)
      .required(),
    end_time: Joi.number().optional().allow(null)
  });

const NewProfileProxyPublishCmsActionSchema =
  Joi.object<ApiCreateNewProfileProxyPublishCmsAction>({
    action_type: Joi.string()
      .valid(ApiProfileProxyActionType.PublishCms)
      .required(),
    end_time: Joi.number().optional().allow(null)
  });

const AcceptActionRequestSchema = Joi.object<AcceptActionBody>({
  action: Joi.string()
    .required()
    .valid(...Object.values(AcceptActionRequestActionEnum))
});

const UpdateActionRequestSchema = Joi.object<ApiUpdateProxyActionRequest>({
  end_time: Joi.number().optional().allow(null),
  credit_amount: Joi.number().integer().min(0).optional()
});
