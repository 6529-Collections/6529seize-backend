import type { GetProxyByIdRequest } from '@/api/generated/routes/operations';
import { ApiProfileProxy } from '@/api/generated/models/ApiProfileProxy';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { NotFoundException } from '@/exceptions';
import { handleGetProxyById } from './proxies.handlers';

function proxyRequest(proxyId: string): GetProxyByIdRequest {
  return { params: { proxyId } } as unknown as GetProxyByIdRequest;
}

describe('proxy by id handler', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads the proxy named by the proxyId path parameter', async () => {
    const proxy = { id: 'proxy-1' } as ApiProfileProxy;
    const read = jest
      .spyOn(profileProxyApiService, 'getProfileProxyByIdOrThrow')
      .mockResolvedValue(proxy);

    await expect(handleGetProxyById(proxyRequest('proxy-1'))).resolves.toBe(
      proxy
    );
    expect(read).toHaveBeenCalledWith({ proxy_id: 'proxy-1' });
  });

  it('passes on the not found error for an unknown proxy', async () => {
    jest
      .spyOn(profileProxyApiService, 'getProfileProxyByIdOrThrow')
      .mockRejectedValue(new NotFoundException('Proxy not found'));

    await expect(
      handleGetProxyById(proxyRequest('missing'))
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
