import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { cmsApiService } from '@/api/cms/cms.api.service';
import { ApiCmsCreateSiteRequest } from '@/api/generated/models/ApiCmsCreateSiteRequest';
import { ApiCmsPublishPackageRequest } from '@/api/generated/models/ApiCmsPublishPackageRequest';
import type {
  CreateCmsSiteRequest,
  CreateCmsSiteResponse,
  PublishCmsPackageRequest,
  PublishCmsPackageResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { Timer } from '@/time';

const hashSchema = Joi.string()
  .pattern(/^sha256:[a-f0-9]{64}$/)
  .required();

const createSiteSchema = Joi.object<ApiCmsCreateSiteRequest>({
  slug: Joi.string()
    .trim()
    .lowercase()
    .pattern(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .required(),
  title: Joi.string().trim().min(1).max(255).required(),
  description: Joi.string().trim().max(5000).allow(null).optional()
});

const storageLocationSchema = Joi.object({
  provider: Joi.string().trim().min(1).max(50).required(),
  uri: Joi.string().trim().min(1).max(2000).required(),
  pinned: Joi.boolean().required()
}).unknown(true);

const publishPackageSchema = Joi.object<ApiCmsPublishPackageRequest>({
  package_hash: hashSchema,
  payload_hash: hashSchema,
  schema: Joi.string().trim().min(1).max(100).required(),
  title: Joi.string().trim().min(1).max(255).required(),
  description: Joi.string().trim().max(5000).allow(null).optional(),
  static_path: Joi.string().trim().min(1).max(500).required(),
  canonical_url: Joi.string()
    .trim()
    .uri({ scheme: ['https'] })
    .max(1000)
    .allow(null)
    .optional(),
  package_json: Joi.object().unknown(true).required(),
  storage: Joi.array().items(storageLocationSchema).min(1).max(20).required(),
  signature: Joi.object().unknown(true).required(),
  set_primary: Joi.boolean().optional()
});

/** `POST /cms/sites`: the handler body as the hand-wired route had it. */
export async function handleCreateCmsSite(
  req: CreateCmsSiteRequest
): Promise<CreateCmsSiteResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, createSiteSchema);
  return await cmsApiService.createSite(request, {
    authenticationContext,
    timer
  });
}

/**
 * `POST /cms/sites/:site_id/published-packages`: the handler body as the
 * hand-wired route had it.
 */
export async function handlePublishCmsPackage(
  req: PublishCmsPackageRequest
): Promise<PublishCmsPackageResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, publishPackageSchema);
  return await cmsApiService.publishPackage(req.params.site_id, request, {
    authenticationContext,
    timer
  });
}
