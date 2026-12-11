import * as Joi from 'joi';
import type {
  GetNftLinkDataRequest,
  GetNftLinkDataResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { NftLinkResolverValidationError } from '@/nft-links/nft-link-resolver-validation.error';
import { nftLinkResolvingService } from '@/nft-links/nft-link-resolving.service';
import { Timer } from '@/time';

export async function handleGetNftLinkData(
  req: GetNftLinkDataRequest
): Promise<GetNftLinkDataResponse> {
  const timer = Timer.getFromRequest(req);
  const { url } = getValidatedByJoiOrThrow(
    req.query,
    Joi.object<{ url: string }>({ url: Joi.string().required() })
  );
  try {
    const data = await nftLinkResolvingService.getLinkData(url, { timer });
    if (data) {
      return {
        is_enrichable: true,
        validation_error: null,
        data
      };
    }
    return {
      is_enrichable: false,
      validation_error: 'Could not validate link',
      data: null
    };
  } catch (e: any) {
    if (e instanceof NftLinkResolverValidationError) {
      return {
        is_enrichable: false,
        validation_error: e.message,
        data: null
      };
    }
    throw e;
  }
}
