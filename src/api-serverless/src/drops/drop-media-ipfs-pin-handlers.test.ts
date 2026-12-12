import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import { handlePinDropMediaToIpfs } from '@/api/drops/drop-media-ipfs-pin.handlers';
import { PinDropMediaToIpfsRequest } from '@/api/generated/routes/operations';
import { dropMediaIpfsPinService } from '@/drops/drop-media-ipfs-pin.service';

jest.mock('@/api/auth/auth', () => ({
  getAuthenticatedProfileIdOrNull: jest.fn()
}));
jest.mock('@/drops/drop-media-ipfs-pin.service', () => ({
  dropMediaIpfsPinService: { pin: jest.fn() }
}));

describe('handlePinDropMediaToIpfs', () => {
  const request = {
    body: { media_url: 'unused' }
  } as PinDropMediaToIpfsRequest;

  beforeEach(() => jest.clearAllMocks());

  it('requires a profile before pinning', async () => {
    jest.mocked(getAuthenticatedProfileIdOrNull).mockResolvedValue(null);
    await expect(handlePinDropMediaToIpfs(request)).rejects.toThrow(
      'Please create a profile first'
    );
    expect(dropMediaIpfsPinService.pin).not.toHaveBeenCalled();
  });

  it('passes the authenticated profile to the pin service', async () => {
    jest.mocked(getAuthenticatedProfileIdOrNull).mockResolvedValue('profile');
    await handlePinDropMediaToIpfs(request);
    expect(dropMediaIpfsPinService.pin).toHaveBeenCalledWith(
      request.body,
      'profile'
    );
  });
});
