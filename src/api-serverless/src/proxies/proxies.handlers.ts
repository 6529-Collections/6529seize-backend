import type {
  GetProxyByIdRequest,
  GetProxyByIdResponse
} from '@/api/generated/routes/operations';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';

export async function handleGetProxyById(
  req: GetProxyByIdRequest
): Promise<GetProxyByIdResponse> {
  // The spec names the path parameter proxyId; the old route called it proxy_id.
  return profileProxyApiService.getProfileProxyByIdOrThrow({
    proxy_id: req.params.proxyId
  });
}
