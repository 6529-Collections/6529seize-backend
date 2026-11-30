import { Request, Response } from 'express';
import * as Joi from 'joi';
import {
  getPage,
  getPageSize,
  giveReadReplicaTimeToCatchUp,
  returnPaginatedResult
} from '@/api/api-helpers';
import { ApiResponse } from '@/api/api-response';
import { asyncRouter } from '@/api/async.router';
import { needsAuthenticatedUser } from '@/api/auth/auth';
import {
  fetchDistributionPhotos,
  saveDistributionPhotos
} from '@/api/distribution-photos/api.distribution_photos.db';
import { ApiCompleteMultipartUploadRequest } from '@/api/generated/models/ApiCompleteMultipartUploadRequest';
import { ApiCompleteMultipartUploadResponse } from '@/api/generated/models/ApiCompleteMultipartUploadResponse';
import { ApiCreateMediaUploadUrlRequest } from '@/api/generated/models/ApiCreateMediaUploadUrlRequest';
import { ApiCreateMediaUrlResponse } from '@/api/generated/models/ApiCreateMediaUrlResponse';
import { ApiStartMultipartMediaUploadResponse } from '@/api/generated/models/ApiStartMultipartMediaUploadResponse';
import { ApiUploadPartOfMultipartUploadRequest } from '@/api/generated/models/ApiUploadPartOfMultipartUploadRequest';
import { ApiUploadPartOfMultipartUploadResponse } from '@/api/generated/models/ApiUploadPartOfMultipartUploadResponse';
import { DistributionPhotoCompleteRequest } from '@/api/generated/models/DistributionPhotoCompleteRequest';
import { Logger } from '@/logging';
import {
  ApiCompleteMultipartUploadRequestSchema,
  ApiUploadPartOfMultipartUploadRequestSchema,
  createDistributionPhotoMediaPrepRequestSchema
} from '@/api/media/media-uplodad.validators';
import {
  DistributionPhotoScope,
  uploadMediaService
} from '@/api/media/upload-media.service';
import { cacheRequest } from '@/api/request-cache';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException, ForbiddenException } from '@/exceptions';
import { numbers } from '@/numbers';
import { evictRedisCacheForPathWithTimeout } from '@/redis';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';

const router = asyncRouter();

/** The card a distribution photo multipart part or completion belongs to. */
function distributionPhotoScope(params: {
  contract: string;
  nft_id: string;
}): DistributionPhotoScope {
  const cardId = numbers.parseIntOrNull(params.nft_id);
  if (cardId === null) {
    throw new BadRequestException('Invalid nft_id parameter');
  }
  return { contract: params.contract, cardId };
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

router.get(
  `/:contract/:nft_id`,
  cacheRequest(),
  async function (req: any, res: any) {
    const contract = req.params.contract;
    const nftId = req.params.nft_id;

    const pageSize = getPageSize(req);
    const page = getPage(req);

    await fetchDistributionPhotos(contract, nftId, pageSize, page).then(
      (result) => {
        return returnPaginatedResult(result, req, res);
      }
    );
  }
);

router.post(
  `/:contract/:nft_id/prep`,
  needsAuthenticatedUser(),
  async (
    req: Request<
      { contract: string; nft_id: string },
      any,
      ApiCreateMediaUploadUrlRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiCreateMediaUrlResponse>>
  ) => {
    const authenticated = authenticateSubscriptionsAdmin(req);
    if (!authenticated) {
      throw new ForbiddenException(
        'Only Subscription Admins can upload photos'
      );
    }

    const contract = req.params.contract;
    const nftId = numbers.parseIntOrNull(req.params.nft_id);

    if (nftId === null) {
      throw new BadRequestException('Invalid nft_id parameter');
    }

    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      DistributionPhotoPrepRequestSchema
    );

    const response =
      await uploadMediaService.createSignedDistributionPhotoUploadUrl({
        content_type: validatedRequest.content_type,
        file_name: validatedRequest.file_name,
        contract,
        card_id: nftId
      });
    res.send(response);
  }
);

router.post(
  `/:contract/:nft_id/multipart-upload`,
  needsAuthenticatedUser(),
  async (
    req: Request<
      { contract: string; nft_id: string },
      any,
      ApiCreateMediaUploadUrlRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiStartMultipartMediaUploadResponse>>
  ) => {
    const authenticated = authenticateSubscriptionsAdmin(req);
    if (!authenticated) {
      throw new ForbiddenException(
        'Only Subscription Admins can upload photos'
      );
    }

    const contract = req.params.contract;
    const nftId = numbers.parseIntOrNull(req.params.nft_id);

    if (nftId === null) {
      throw new BadRequestException('Invalid nft_id parameter');
    }

    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      DistributionPhotoPrepRequestSchema
    );

    const { key, upload_id } =
      await uploadMediaService.getDistributionPhotoMultipartUploadKeyAndUploadId(
        {
          content_type: validatedRequest.content_type,
          file_name: validatedRequest.file_name,
          contract,
          card_id: nftId
        }
      );

    res.send({
      upload_id,
      key
    });
  }
);

router.post(
  `/:contract/:nft_id/multipart-upload/part`,
  needsAuthenticatedUser(),
  async (
    req: Request<
      { contract: string; nft_id: string },
      any,
      ApiUploadPartOfMultipartUploadRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiUploadPartOfMultipartUploadResponse>>
  ) => {
    const authenticated = authenticateSubscriptionsAdmin(req);
    if (!authenticated) {
      throw new ForbiddenException(
        'Only Subscription Admins can upload photos'
      );
    }

    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      ApiUploadPartOfMultipartUploadRequestSchema
    );

    const url = await uploadMediaService.getSignedUrlForPartOfMultipartUpload({
      ...validatedRequest,
      distributionPhoto: distributionPhotoScope(req.params)
    });

    res.send({
      upload_url: url
    });
  }
);

const DistributionPhotoCompleteRequestSchema: Joi.ObjectSchema<DistributionPhotoCompleteRequest> =
  Joi.object({
    photos: Joi.array()
      .required()
      .min(1)
      .items(
        Joi.object({
          media_url: Joi.string().required()
        })
      )
  });

router.post(
  `/:contract/:nft_id/complete`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      { contract: string; nft_id: string },
      any,
      DistributionPhotoCompleteRequest,
      any
    >,
    res: Response
  ) {
    const authenticated = authenticateSubscriptionsAdmin(req);
    if (!authenticated) {
      throw new ForbiddenException(
        'Only Subscription Admins can upload photos'
      );
    }

    const contract = req.params.contract;
    const nftId = numbers.parseIntOrNull(req.params.nft_id);

    if (nftId === null) {
      throw new BadRequestException('Invalid nft_id parameter');
    }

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

    return res.json({
      success: true,
      photos: photoUrls
    });
  }
);

router.post(
  `/:contract/:nft_id/multipart-upload/completion`,
  needsAuthenticatedUser(),
  async (
    req: Request<
      { contract: string; nft_id: string },
      any,
      ApiCompleteMultipartUploadRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiCompleteMultipartUploadResponse>>
  ) => {
    const authenticated = authenticateSubscriptionsAdmin(req);
    if (!authenticated) {
      throw new ForbiddenException(
        'Only Subscription Admins can upload photos'
      );
    }

    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      ApiCompleteMultipartUploadRequestSchema
    );

    const response = await uploadMediaService.completeMultipartUpload({
      ...validatedRequest,
      distributionPhoto: distributionPhotoScope(req.params)
    });

    res.send(response);
  }
);

const DistributionPhotoPrepRequestSchema: Joi.ObjectSchema<ApiCreateMediaUploadUrlRequest> =
  createDistributionPhotoMediaPrepRequestSchema({
    allowedMimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
  });

export default router;
