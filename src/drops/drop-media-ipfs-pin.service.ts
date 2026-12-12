import { createHash } from 'node:crypto';
import * as Joi from 'joi';
import { ApiDropMediaIpfsPinRequest } from '@/api/generated/models/ApiDropMediaIpfsPinRequest';
import { ApiDropMediaIpfsPinResponse } from '@/api/generated/models/ApiDropMediaIpfsPinResponse';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  IpfsFileUploader,
  ipfsFileUploader
} from '@/attachments/ipfs-file-uploader';
import { isAcceptedMediaUrl } from '@/constants';
import { ipfsFixedProfileCid } from '@/decentralized-media/ipfs-fixed-profile-cid';
import {
  DropMediaUploadsDb,
  dropMediaUploadsDb
} from '@/drops/drop-media-uploads.db';
import {
  PublicMediaReader,
  readPublicMedia
} from '@/drops/public-media-reader';
import {
  DropMediaUploadEntity,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException
} from '@/exceptions';

/**
 * The largest file this endpoint pins. The IPFS node accepts an add of up to
 * 50 MiB, multipart framing included, so the limit sits just under it.
 */
export const DROP_MEDIA_IPFS_PIN_MAX_BYTES = 50_000_000;

const NOT_YOUR_UPLOAD = 'Use media uploaded by your profile';

const BodySchema: Joi.ObjectSchema<ApiDropMediaIpfsPinRequest> =
  Joi.object<ApiDropMediaIpfsPinRequest>({
    media_url: Joi.string().max(2048).required()
  })
    .unknown(false)
    .required();

/**
 * Pins a profile's own ready drop-media upload to IPFS and returns its
 * `ipfs://` address under the fixed CID profile (ipfs-fixed-profile-cid.ts).
 *
 * The file is the one the upload flow published, so its type, size budget and
 * image sanitizing are that flow's. This service adds nothing to them: it
 * reads the published bytes, computes their address, pins them, and refuses
 * to answer when the node's address differs from the computed one.
 */
export class DropMediaIpfsPinService {
  constructor(
    private readonly uploader: Pick<
      IpfsFileUploader,
      'uploadFileWithFixedCidProfile'
    >,
    private readonly uploads: Pick<DropMediaUploadsDb, 'findByPublicUrl'>,
    private readonly readMedia: PublicMediaReader
  ) {}

  async pin(
    request: ApiDropMediaIpfsPinRequest,
    profileId: string
  ): Promise<ApiDropMediaIpfsPinResponse> {
    const body = getValidatedByJoiOrThrow(request, BodySchema);
    const upload = await this.findOwnReadyUpload(body.media_url, profileId);
    const bytes = await this.readMedia(
      upload.public_url,
      DROP_MEDIA_IPFS_PIN_MAX_BYTES
    );
    if (bytes.length === 0) {
      throw new BadRequestException('Media is empty');
    }
    const cid = ipfsFixedProfileCid(bytes);
    const pinned = await this.uploader.uploadFileWithFixedCidProfile({
      // Not part of the address: the file is added without a wrapping directory.
      fileName: 'media',
      fileBuffer: bytes,
      contentType: upload.declared_mime_type
    });
    if (pinned.cid !== cid) {
      throw new CustomApiCompliantException(
        502,
        'The IPFS node answered with an unexpected address for this file',
        'DROP_MEDIA_IPFS_PIN_ADDRESS_MISMATCH'
      );
    }
    return {
      ipfs_url: `ipfs://${cid}`,
      cid,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size_bytes: bytes.length,
      mime_type: upload.declared_mime_type
    };
  }

  private async findOwnReadyUpload(
    mediaUrl: string,
    profileId: string
  ): Promise<DropMediaUploadEntity> {
    if (!isPlainMediaUrl(mediaUrl)) {
      throw new BadRequestException('Invalid media URL');
    }
    const upload = await this.uploads.findByPublicUrl(mediaUrl);
    // An unknown upload and another profile's upload get the same answer.
    if (upload?.profile_id !== profileId) {
      throw new ForbiddenException(NOT_YOUR_UPLOAD);
    }
    if (upload.status !== DropMediaUploadStatus.READY) {
      throw new BadRequestException('Wait for media processing to finish');
    }
    // The address read is the stored one, never the caller's spelling of it.
    if (!isPlainMediaUrl(upload.public_url)) {
      throw new ForbiddenException(NOT_YOUR_UPLOAD);
    }
    return upload;
  }
}

/** An https URL on this platform's media CDN, with no query or fragment. */
function isPlainMediaUrl(value: string): boolean {
  if (!isAcceptedMediaUrl(value)) {
    return false;
  }
  const url = new URL(value);
  return url.protocol === 'https:' && !url.search && !url.hash;
}

export const dropMediaIpfsPinService = new DropMediaIpfsPinService(
  ipfsFileUploader,
  dropMediaUploadsDb,
  readPublicMedia
);
