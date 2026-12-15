import * as Joi from 'joi';
import {
  getPage,
  getPageSize,
  giveReadReplicaTimeToCatchUp,
  nextPageUrl
} from '@/api/api-helpers';
import {
  fetchDistributionPhotos,
  saveDistributionPhotos
} from '@/api/distribution-photos/api.distribution_photos.db';
import { ApiCreateMediaUploadUrlRequest } from '@/api/generated/models/ApiCreateMediaUploadUrlRequest';
import { DistributionPhotoCompleteRequest } from '@/api/generated/models/DistributionPhotoCompleteRequest';
import type {
  CompleteDistributionPhotoMultipartUploadRequest,
  CompleteDistributionPhotoMultipartUploadResponse,
  CompleteDistributionPhotosUploadRequest,
  CompleteDistributionPhotosUploadResponse,
  CreateDistributionPhotoMultipartUploadRequest,
  CreateDistributionPhotoMultipartUploadResponse,
  CreateDistributionPhotoUploadUrlRequest,
  CreateDistributionPhotoUploadUrlResponse,
  GetDistributionPhotosRequest,
  GetDistributionPhotosResponse,
  UploadPartOfDistributionPhotoMultipartUploadRequest,
  UploadPartOfDistributionPhotoMultipartUploadResponse
} from '@/api/generated/routes/operations';
import {
  ApiCompleteMultipartUploadRequestSchema,
  ApiUploadPartOfMultipartUploadRequestSchema,
  createDistributionPhotoMediaPrepRequestSchema
} from '@/api/media/media-uplodad.validators';
import {
  DistributionPhotoScope,
  uploadMediaService
} from '@/api/media/upload-media.service';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException, ForbiddenException } from '@/exceptions';
import { Logger } from '@/logging';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { numbers } from '@/numbers';
import { evictRedisCacheForPathWithTimeout } from '@/redis';

/**
 * Path parameters as Express hands them over: strings, whatever type the
 * spec gives them. The handlers parse nft_id themselves, as the old routes
 * did.
 */
type CardPathParams = { contract: string; nft_id: string | number };

/** The card a distribution photo multipart part or completion belongs to. */
function distributionPhotoScope(
  params: CardPathParams
): DistributionPhotoScope {
  const cardId = numbers.parseIntOrNull(params.nft_id);
  if (cardId === null) {
    throw new BadRequestException('Invalid nft_id parameter');
  }
  return { contract: params.contract, cardId };
}

function cardIdOrThrow(params: CardPathParams): number {
  const nftId = numbers.parseIntOrNull(params.nft_id);
  if (nftId === null) {
    throw new BadRequestException('Invalid nft_id parameter');
  }
  return nftId;
}

function assertSubscriptionsAdmin(
  req: Parameters<typeof authenticateSubscriptionsAdmin>[0]
) {
  if (!authenticateSubscriptionsAdmin(req)) {
    throw new ForbiddenException('Only Subscription Admins can upload photos');
  }
}

const logger = Logger.get('DISTRIBUTION_PHOTOS');
const CACHE_EVICTION_TIMEOUT_MS = 1_500;

async function evictCacheForPathWithTimeout(
  contract: string,
  nftId: number,
  cacheEviction: {
    label: string;
    path: string;
  }
) {
  const evictionResult = await evictRedisCacheForPathWithTimeout({
    path: cacheEviction.path,
    timeoutMs: CACHE_EVICTION_TIMEOUT_MS
  });

  if (evictionResult.success) {
    logger.info(
      `[CACHE_EVICT_DONE] [contract ${contract}] [nft_id ${nftId}] [cache ${cacheEviction.label}] [elapsed_ms ${
        evictionResult.elapsed_ms
      }]`
    );
  } else {
    logger.warn(
      `[CACHE_EVICT_FAILED] [contract ${contract}] [nft_id ${nftId}] [cache ${cacheEviction.label}] [elapsed_ms ${
        evictionResult.elapsed_ms
      }]`,
      'error' in evictionResult ? evictionResult.error : undefined
    );
  }
}

async function invalidateDistributionPhotoCaches(
  contract: string,
  nftId: number
) {
  await giveReadReplicaTimeToCatchUp();
  await Promise.allSettled([
    evictCacheForPathWithTimeout(contract, nftId, {
      label: 'distribution-photos',
      path: `/api/distribution_photos/${contract}/${nftId}`
    }),
    evictCacheForPathWithTimeout(contract, nftId, {
      label: 'distribution-overview',
      path: `/api/distributions/${contract}/${nftId}/overview`
    })
  ]);
}

const DistributionPhotoPrepRequestSchema: Joi.ObjectSchema<ApiCreateMediaUploadUrlRequest> =
  createDistributionPhotoMediaPrepRequestSchema({
    allowedMimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
  });

const DistributionPhotoCompleteRequestSchema: Joi.ObjectSchema<DistributionPhotoCompleteRequest> =
  Joi.object({
    photos: Joi.array()
      .required()
      .items(
        Joi.object({
          media_url: Joi.string().required()
        })
      )
  });

export async function handleGetDistributionPhotos(
  req: GetDistributionPhotosRequest
): Promise<GetDistributionPhotosResponse> {
  const contract = req.params.contract;
  // Passed on as Express parsed it (a string), as the old route did.
  const nftId = req.params.nft_id;
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const result = await fetchDistributionPhotos(contract, nftId, pageSize, page);
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleCreateDistributionPhotoUploadUrl(
  req: CreateDistributionPhotoUploadUrlRequest
): Promise<CreateDistributionPhotoUploadUrlResponse> {
  assertSubscriptionsAdmin(req);
  const contract = req.params.contract;
  const nftId = cardIdOrThrow(req.params);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    DistributionPhotoPrepRequestSchema
  );
  return uploadMediaService.createSignedDistributionPhotoUploadUrl({
    content_type: validatedRequest.content_type,
    file_name: validatedRequest.file_name,
    contract,
    card_id: nftId
  });
}

export async function handleCreateDistributionPhotoMultipartUpload(
  req: CreateDistributionPhotoMultipartUploadRequest
): Promise<CreateDistributionPhotoMultipartUploadResponse> {
  assertSubscriptionsAdmin(req);
  const contract = req.params.contract;
  const nftId = cardIdOrThrow(req.params);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    DistributionPhotoPrepRequestSchema
  );
  const { key, upload_id } =
    await uploadMediaService.getDistributionPhotoMultipartUploadKeyAndUploadId({
      content_type: validatedRequest.content_type,
      file_name: validatedRequest.file_name,
      contract,
      card_id: nftId
    });
  return {
    upload_id,
    key
  };
}

export async function handleUploadPartOfDistributionPhotoMultipartUpload(
  req: UploadPartOfDistributionPhotoMultipartUploadRequest
): Promise<UploadPartOfDistributionPhotoMultipartUploadResponse> {
  assertSubscriptionsAdmin(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    ApiUploadPartOfMultipartUploadRequestSchema
  );
  const url = await uploadMediaService.getSignedUrlForPartOfMultipartUpload({
    ...validatedRequest,
    distributionPhoto: distributionPhotoScope(req.params)
  });
  return {
    upload_url: url
  };
}

export async function handleCompleteDistributionPhotosUpload(
  req: CompleteDistributionPhotosUploadRequest
): Promise<CompleteDistributionPhotosUploadResponse> {
  assertSubscriptionsAdmin(req);
  const contract = req.params.contract;
  const nftId = cardIdOrThrow(req.params);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    DistributionPhotoCompleteRequestSchema
  );
  const photoUrls = validatedRequest.photos.map((p) => p.media_url);
  await mintLogRecorder.write(
    adminWriteSpec({
      req,
      kind: 'dist.photos',
      route: MINT_ADMIN_ROUTES.distPhotos,
      card: mintCard(contract, nftId),
      authority: MINT_AUTHORITY.distributionAdmins,
      body: req.body
    }),
    () => saveDistributionPhotos(contract, nftId, photoUrls)
  );
  await invalidateDistributionPhotoCaches(contract, nftId);
  return {
    success: true,
    photos: photoUrls
  };
}

export async function handleCompleteDistributionPhotoMultipartUpload(
  req: CompleteDistributionPhotoMultipartUploadRequest
): Promise<CompleteDistributionPhotoMultipartUploadResponse> {
  assertSubscriptionsAdmin(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    ApiCompleteMultipartUploadRequestSchema
  );
  return uploadMediaService.completeMultipartUpload({
    ...validatedRequest,
    distributionPhoto: distributionPhotoScope(req.params)
  });
}
