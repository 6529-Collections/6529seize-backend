import { getAuthenticationContext } from '@/api/auth/auth';
import { dropsService } from '@/api/drops/drops.api.service';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import { GetDropByIdRequest } from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { Timer } from '@/time';
import * as Joi from 'joi';

type GetDropByIdPathParams = {
  dropId: string;
};

const GetDropByIdPathParamsSchema: Joi.ObjectSchema<GetDropByIdPathParams> =
  Joi.object({
    dropId: Joi.string().required()
  });

/**
 * The deprecated v1 read of one drop, answered as it was before it was
 * retired on 4 December 2026 (backend PR 2773): the full `ApiDrop`, with no
 * response cache and no Cache-Control header. Outside clients still call it.
 * New clients use GET /v2/drops/{id}.
 */
export async function handleGetDropById(
  req: GetDropByIdRequest
): Promise<ApiDrop> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const { dropId } = getValidatedByJoiOrThrow(
    req.params,
    GetDropByIdPathParamsSchema
  );
  return dropsService.findDropByIdOrThrow(
    { dropId },
    { timer, authenticationContext }
  );
}
