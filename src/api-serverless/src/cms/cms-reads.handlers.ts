import { getAuthenticationContext } from '@/api/auth/auth';
import { cmsApiService } from '@/api/cms/cms.api.service';
import type {
  GetCmsPackageByHashRequest,
  GetCmsPackageByHashResponse,
  GetCmsPrimarySiteByIdentityRequest,
  GetCmsPrimarySiteByIdentityResponse,
  GetMyCmsSitesRequest,
  GetMyCmsSitesResponse
} from '@/api/generated/routes/operations';
import { Timer } from '@/time';

export async function handleGetCmsPrimarySiteByIdentity(
  req: GetCmsPrimarySiteByIdentityRequest
): Promise<GetCmsPrimarySiteByIdentityResponse> {
  const timer = Timer.getFromRequest(req);
  return await cmsApiService.getPrimarySiteByIdentity(req.params.identity, {
    timer
  });
}

export async function handleGetCmsPackageByHash(
  req: GetCmsPackageByHashRequest
): Promise<GetCmsPackageByHashResponse> {
  return await cmsApiService.getPackageByHash(req.params.package_hash);
}

export async function handleGetMyCmsSites(
  req: GetMyCmsSitesRequest
): Promise<GetMyCmsSitesResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return await cmsApiService.listMySites({
    authenticationContext,
    timer
  });
}
