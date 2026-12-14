import { Request, Response } from 'express';
import * as Joi from 'joi';
import { REP_CATEGORY_PATTERN } from '@/entities/IAbusivenessDetectionResult';
import { RateMatter } from '@/entities/IRating';
import { BadRequestException, ForbiddenException } from '@/exceptions';
import { ratingsService } from '@/rates/ratings.service';
import { RequestContext } from '@/request.context';
import { Timer } from '@/time';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import { asyncRouter } from '@/api/async.router';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { ApiResponse } from '@/api/api-response';
import {
  getAuthenticationContext,
  needsAuthenticatedUser
} from '@/api/auth/auth';
import { ApiChangeWaveRepRating } from '@/api/generated/models/ApiChangeWaveRepRating';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { assertWaveVisible } from '@/api/waves/wave-rep.handlers';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';

// The wave REP reads are generated routes (`wave-rep.handlers.ts`).
const router = asyncRouter({ mergeParams: true });

router.post(
  `/rating`,
  needsAuthenticatedUser(),
  async function (
    req: Request<{ id: string }, any, ApiChangeWaveRepRating, any, any>,
    res: Response<ApiResponse<any>>
  ) {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxy is not allowed to give Wave REP`);
    }
    const authenticatedProfileId = authenticationContext.getActingAsId();
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const { amount, category } = getValidatedByJoiOrThrow(
      req.body,
      ChangeWaveRepRatingSchema
    );
    const ctx: RequestContext = { timer, authenticationContext };
    const wave = await assertWaveVisible(req.params.id, ctx);
    if (wave.created_by === authenticatedProfileId) {
      throw new BadRequestException(`Wave creator can not rate their own wave`);
    }
    timer.start(`abusivenessDetection`);
    const proposedCategory = category?.trim() ?? '';
    if (proposedCategory !== '') {
      const abusivenessDetectionResult =
        await abusivenessCheckService.checkRepPhrase(proposedCategory, ctx);
      if (abusivenessDetectionResult.status === 'DISALLOWED') {
        throw new BadRequestException(
          abusivenessDetectionResult.explanation ??
            'Given category is not allowed'
        );
      }
    }
    timer.stop(`abusivenessDetection`);
    await ratingsService.updateRating(
      {
        authenticationContext,
        rater_profile_id: authenticatedProfileId,
        matter: RateMatter.WAVE_REP,
        matter_category: proposedCategory,
        matter_target_id: req.params.id,
        rating: amount
      },
      ctx
    );
    await waveScoreService.requestWaveScoreRefreshBestEffort(
      [req.params.id],
      WaveScoreDirtyRefreshReason.WAVE_REP_CHANGED,
      ctx
    );
    await giveReadReplicaTimeToCatchUp();
    res.send({});
  }
);

const ChangeWaveRepRatingSchema: Joi.ObjectSchema<ApiChangeWaveRepRating> =
  Joi.object({
    amount: Joi.number().integer().required(),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).messages({
      'string.pattern.base': `Invalid category. Category can't be longer than 100 characters. It can only alphanumeric characters, spaces, commas, punctuation, parentheses and single quotes.`
    })
  });

export default router;
