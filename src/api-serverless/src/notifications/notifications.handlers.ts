import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  GetNotificationsRequest,
  GetNotificationsResponse,
  GetWaveSubscriptionRequest,
  GetWaveSubscriptionResponse
} from '@/api/generated/routes/operations';
import { notificationsApiService } from '@/api/notifications/notifications.api.service';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { IdentityNotificationCause } from '@/entities/IIdentityNotification';
import { BadRequestException, ForbiddenException } from '@/exceptions';
import * as Joi from 'joi';

interface NotificationsQuery {
  id_less_than: number | null;
  limit: number;
  cause: string | null;
  cause_exclude: string | null;
  unread_only: boolean;
}

const causesValidator = (value: unknown, helpers: Joi.CustomHelpers) => {
  if (typeof value !== 'string') return null;
  const values = value.split(',').map((v) => v.trim());
  const validCauses = Object.values(IdentityNotificationCause);
  for (const val of values) {
    if (!validCauses.includes(val as IdentityNotificationCause)) {
      return helpers.error('any.invalid');
    }
  }
  return value;
};

const NotificationsQuerySchema = Joi.object<NotificationsQuery>({
  id_less_than: Joi.number().optional().integer().default(null),
  limit: Joi.number().optional().integer().default(10).min(1).max(100),
  cause: Joi.string()
    .optional()
    .custom(
      causesValidator,
      'Comma-separated IdentityNotificationCause validation'
    )
    .default(null),
  cause_exclude: Joi.string()
    .optional()
    .custom(
      causesValidator,
      'Comma-separated IdentityNotificationCause validation'
    )
    .default(null),
  unread_only: Joi.boolean().optional().default(false)
});

export async function handleGetNotifications(
  req: GetNotificationsRequest
): Promise<GetNotificationsResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  if (!authenticationContext.getActingAsId()) {
    throw new ForbiddenException(
      `You need to create a profile before you can access notifications`
    );
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot access notifications`
  );
  // The query arrives as Express parsed it: validation works on a copy.
  const request = getValidatedByJoiOrThrow(
    req.query as unknown,
    NotificationsQuerySchema
  );
  return notificationsApiService.getNotifications(
    request,
    authenticationContext
  );
}

export async function handleGetWaveSubscription(
  req: GetWaveSubscriptionRequest
): Promise<GetWaveSubscriptionResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  if (!authenticationContext.getActingAsId()) {
    throw new ForbiddenException(
      `You need to create a profile before you can access notifications`
    );
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot manage wave notification subscriptions`
  );
  const waveId = req.params.wave_id;
  if (!waveId) {
    throw new BadRequestException(`Wave ID is required`);
  }
  return notificationsApiService.getWaveSubscription(
    authenticationContext.getActingAsId()!,
    waveId
  );
}
