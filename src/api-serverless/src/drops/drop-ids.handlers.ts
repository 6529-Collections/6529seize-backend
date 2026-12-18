import * as Joi from 'joi';
import { Timer } from '@/time';
import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  GetDropIdsRequest,
  GetDropIdsResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { dropsService } from '@/api/drops/drops.api.service';

const DropIdsQuerySchema = Joi.object({
  wave_id: Joi.string().required(),
  min_serial_no: Joi.number().integer().required(),
  max_serial_no: Joi.number().integer().optional(),
  limit: Joi.number().integer().min(1).max(5000).default(100),
  respect_drop_reply_collapse: Joi.boolean().default(false)
});

export async function handleGetDropIds(
  req: GetDropIdsRequest
): Promise<GetDropIdsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const {
    wave_id,
    min_serial_no,
    max_serial_no,
    limit,
    respect_drop_reply_collapse
  } = getValidatedByJoiOrThrow(req.query, DropIdsQuerySchema);
  return await dropsService.findDropIdsInWaveRange(
    {
      wave_id,
      min_serial_no,
      max_serial_no: max_serial_no ?? null,
      limit,
      respect_drop_reply_collapse
    },
    { timer, authenticationContext }
  );
}
