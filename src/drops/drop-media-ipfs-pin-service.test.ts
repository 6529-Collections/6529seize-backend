import { createHash } from 'node:crypto';
import { ApiDropMediaIpfsPinRequest } from '@/api/generated/models/ApiDropMediaIpfsPinRequest';
import { CLOUDFRONT_LINK } from '@/constants';
import { ipfsFixedProfileCid } from '@/decentralized-media/ipfs-fixed-profile-cid';
import {
  DROP_MEDIA_IPFS_PIN_MAX_BYTES,
  DropMediaIpfsPinService
} from '@/drops/drop-media-ipfs-pin.service';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException
} from '@/exceptions';

const PROFILE = '32d48691-d056-459f-a9a4-9a7c885c4449';
const OTHER_PROFILE = '0b7f9a44-6a0e-4f2c-9f3e-0c8a2a1f5d10';
const SOURCE = `${CLOUDFRONT_LINK}/drops/author_${PROFILE}/art/work.png`;
const BYTES = Buffer.from('hello world', 'utf8');
// kubo's well-known CIDv1 raw block for "hello world".
const CID = 'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e';

describe('DropMediaIpfsPinService', () => {
  const uploadFileWithFixedCidProfile = jest.fn();
  const findByPublicUrl = jest.fn();
  const readMedia = jest.fn();
  const service = new DropMediaIpfsPinService(
    { uploadFileWithFixedCidProfile },
    { findByPublicUrl },
    readMedia
  );
  const request = (media_url: string = SOURCE): ApiDropMediaIpfsPinRequest => ({
    media_url
  });
  const upload = (overrides: Record<string, unknown> = {}) => ({
    profile_id: PROFILE,
    public_url: SOURCE,
    status: DropMediaUploadStatus.READY,
    declared_mime_type: 'image/png',
    ...overrides
  });
  const expectNothingReadOrPinned = () => {
    expect(readMedia).not.toHaveBeenCalled();
    expect(uploadFileWithFixedCidProfile).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    findByPublicUrl.mockResolvedValue(upload());
    readMedia.mockResolvedValue(BYTES);
    uploadFileWithFixedCidProfile.mockResolvedValue({
      cid: CID,
      url: `ipfs://${CID}`
    });
  });

  it('pins the published bytes of an own, ready upload and returns their address, hash and size', async () => {
    await expect(service.pin(request(), PROFILE)).resolves.toEqual({
      ipfs_url: `ipfs://${CID}`,
      cid: CID,
      sha256: createHash('sha256').update(BYTES).digest('hex'),
      size_bytes: BYTES.length,
      mime_type: 'image/png'
    });
    expect(findByPublicUrl).toHaveBeenCalledWith(SOURCE);
    expect(readMedia).toHaveBeenCalledWith(
      SOURCE,
      DROP_MEDIA_IPFS_PIN_MAX_BYTES
    );
    expect(uploadFileWithFixedCidProfile).toHaveBeenCalledTimes(1);
    expect(uploadFileWithFixedCidProfile).toHaveBeenCalledWith({
      fileName: 'media',
      fileBuffer: BYTES,
      contentType: 'image/png'
    });
  });

  it('returns a dag-pb root address for a file above one chunk', async () => {
    const large = Buffer.alloc(262_145, 7);
    const cid = ipfsFixedProfileCid(large);
    readMedia.mockResolvedValue(large);
    uploadFileWithFixedCidProfile.mockResolvedValue({ cid });

    const result = await service.pin(request(), PROFILE);

    expect(result.cid).toBe(cid);
    expect(result.cid.startsWith('bafybei')).toBe(true);
    expect(result.size_bytes).toBe(262_145);
  });

  it('reads the stored address of the upload, not the spelling the caller sent', async () => {
    const stored = `${CLOUDFRONT_LINK}/drops/author_${PROFILE}/art/stored.png`;
    findByPublicUrl.mockResolvedValue(upload({ public_url: stored }));

    await service.pin(request(), PROFILE);

    expect(readMedia).toHaveBeenCalledWith(
      stored,
      DROP_MEDIA_IPFS_PIN_MAX_BYTES
    );
  });

  it('rejects a missing body as a bad request before any lookup', async () => {
    await expect(
      service.pin(undefined as unknown as ApiDropMediaIpfsPinRequest, PROFILE)
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findByPublicUrl).not.toHaveBeenCalled();
    expectNothingReadOrPinned();
  });

  it.each([
    ['another host', 'https://example.com/drops/author_x/art/work.png'],
    ['plain http', SOURCE.replace('https://', 'http://')],
    ['a query', `${SOURCE}?v=2`],
    ['a fragment', `${SOURCE}#top`],
    ['userinfo', SOURCE.replace('https://', 'https://user@')],
    ['a port', SOURCE.replace('.net/', '.net:8443/')],
    ['an ipfs address', `ipfs://${CID}`],
    ['text that is no URL', 'not a url']
  ])('rejects %s before any lookup', async (_name, mediaUrl) => {
    await expect(
      service.pin(request(mediaUrl), PROFILE)
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findByPublicUrl).not.toHaveBeenCalled();
    expectNothingReadOrPinned();
  });

  it.each([
    ['an unknown upload', null],
    ['an upload of another profile', upload({ profile_id: OTHER_PROFILE })]
  ])('answers %s as forbidden, the same way', async (_name, found) => {
    findByPublicUrl.mockResolvedValue(found);

    const failure = service.pin(request(), PROFILE);

    await expect(failure).rejects.toBeInstanceOf(ForbiddenException);
    await expect(failure).rejects.toThrow('Use media uploaded by your profile');
    expectNothingReadOrPinned();
  });

  it.each([
    DropMediaUploadStatus.UPLOADING,
    DropMediaUploadStatus.COMPLETING,
    DropMediaUploadStatus.PROCESSING,
    DropMediaUploadStatus.SANITIZING,
    DropMediaUploadStatus.FAILED
  ])('refuses an upload that is %s', async (status) => {
    findByPublicUrl.mockResolvedValue(upload({ status }));

    await expect(service.pin(request(), PROFILE)).rejects.toThrow(
      'Wait for media processing to finish'
    );
    expectNothingReadOrPinned();
  });

  it('refuses an upload whose stored address is not on the media CDN', async () => {
    findByPublicUrl.mockResolvedValue(
      upload({ public_url: 'https://example.com/drops/work.png' })
    );

    await expect(service.pin(request(), PROFILE)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expectNothingReadOrPinned();
  });

  it('never pins an interrupted read and retries against the same ready upload', async () => {
    readMedia.mockRejectedValueOnce(new Error('interrupted'));
    await expect(service.pin(request(), PROFILE)).rejects.toThrow(
      'interrupted'
    );
    expect(uploadFileWithFixedCidProfile).not.toHaveBeenCalled();
    await expect(service.pin(request(), PROFILE)).resolves.toMatchObject({
      cid: CID
    });
    expect(uploadFileWithFixedCidProfile).toHaveBeenCalledTimes(1);
  });

  it('rechecks the published bytes when the IPFS reply was lost', async () => {
    uploadFileWithFixedCidProfile.mockRejectedValueOnce(
      new Error('lost reply')
    );
    await expect(service.pin(request(), PROFILE)).rejects.toThrow('lost reply');
    await expect(service.pin(request(), PROFILE)).resolves.toMatchObject({
      cid: CID,
      size_bytes: BYTES.length
    });
    expect(readMedia).toHaveBeenCalledTimes(2);
    expect(uploadFileWithFixedCidProfile).toHaveBeenCalledTimes(2);
  });

  it('refuses an empty file without pinning it', async () => {
    readMedia.mockResolvedValue(Buffer.alloc(0));

    await expect(service.pin(request(), PROFILE)).rejects.toThrow(
      'Media is empty'
    );
    expect(uploadFileWithFixedCidProfile).not.toHaveBeenCalled();
  });

  it('passes on the refusal of an oversized file without pinning', async () => {
    readMedia.mockRejectedValue(
      new CustomApiCompliantException(413, 'Media is too large to pin')
    );

    await expect(service.pin(request(), PROFILE)).rejects.toMatchObject({
      message: 'Media is too large to pin'
    });
    expect(uploadFileWithFixedCidProfile).not.toHaveBeenCalled();
  });

  it.each([
    ['a CIDv0', 'QmSingleFile'],
    [
      'the CID of other import settings',
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    ]
  ])(
    'answers 502 when the node returns %s instead of the address of the file',
    async (_name, cid) => {
      uploadFileWithFixedCidProfile.mockResolvedValue({ cid });

      const failure = service.pin(request(), PROFILE);

      await expect(failure).rejects.toBeInstanceOf(CustomApiCompliantException);
      await expect(failure).rejects.toMatchObject({
        code: 'DROP_MEDIA_IPFS_PIN_ADDRESS_MISMATCH'
      });
      const error = await failure.catch((e: CustomApiCompliantException) => e);
      expect((error as CustomApiCompliantException).getStatusCode()).toBe(502);
    }
  );
});
