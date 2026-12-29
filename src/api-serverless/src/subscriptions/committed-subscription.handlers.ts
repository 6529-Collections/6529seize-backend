import * as Joi from 'joi';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import type {
  ConfirmCommittedSubscriptionRequest,
  ConfirmCommittedSubscriptionResponse,
  PreviewCommittedSubscriptionRequest,
  PreviewCommittedSubscriptionResponse,
  ResetCommittedSubscriptionRequest,
  ResetCommittedSubscriptionResponse
} from '@/api/generated/routes/operations';
import { getAuthenticationContext, getWalletOrThrow } from '@/api/auth/auth';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import { SubscriptionTrial } from '@/subscriptions-committed/trial';
import { trialRedisStore } from '@/subscriptions-committed/trial-redis';

const selection = {
  cards: Joi.number().integer().min(1),
  season_number: Joi.number().integer().min(1),
  seasons: Joi.number().integer().min(1).max(16),
  quantity: Joi.number().integer().min(1).max(999).required()
};
const preview = Joi.object<PreviewCommittedSubscriptionRequest['query']>({
  ...selection,
  plan: Joi.string().valid('COMMITTED', 'FLEXIBLE')
})
  .xor('cards', 'seasons', 'season_number')
  .required();
const confirm = Joi.object<ConfirmCommittedSubscriptionRequest['body']>({
  ...selection,
  quote_id: Joi.string()
    .pattern(/^[0-9a-f]{64}$/)
    .required(),
  idempotency_key: Joi.string().guid().required(),
  accept_terms: Joi.boolean().valid(true).required()
})
  .xor('cards', 'seasons', 'season_number')
  .strict()
  .required();
const reset = Joi.object<ResetCommittedSubscriptionRequest['body']>({
  commitment_id: Joi.string().guid().required()
})
  .strict()
  .required();

const trial = new SubscriptionTrial(trialRedisStore);

async function trialOwner(
  req:
    | PreviewCommittedSubscriptionRequest
    | ConfirmCommittedSubscriptionRequest
    | ResetCommittedSubscriptionRequest
) {
  req.res?.set('Cache-Control', 'private, no-store');
  if (
    process.env.DISABLE_COMMITTED_TRIAL ||
    process.env.DROP_FORGE_STAGE !== 'staging' ||
    process.env.NODE_ENV !== 'development'
  ) {
    throw new NotFoundException('Trial disabled');
  }
  const wallet = getWalletOrThrow(req);
  if (
    !/^0x[0-9a-f]{40}$/.test(wallet) ||
    (await getAuthenticationContext(req)).isAuthenticatedAsProxy()
  ) {
    throw new ForbiddenException('Sign in directly with your wallet.');
  }
  return wallet;
}

export async function handlePreviewCommittedSubscription(
  req: PreviewCommittedSubscriptionRequest
): Promise<PreviewCommittedSubscriptionResponse> {
  return trial.preview(
    await trialOwner(req),
    getValidatedByJoiOrThrow(req.query, preview)
  );
}

export async function handleConfirmCommittedSubscription(
  req: ConfirmCommittedSubscriptionRequest
): Promise<ConfirmCommittedSubscriptionResponse> {
  return trial.confirm(
    await trialOwner(req),
    getValidatedByJoiOrThrow(req.body, confirm)
  );
}

export async function handleResetCommittedSubscription(
  req: ResetCommittedSubscriptionRequest
): Promise<ResetCommittedSubscriptionResponse> {
  return trial.reset(
    await trialOwner(req),
    getValidatedByJoiOrThrow(req.body, reset).commitment_id
  );
}
