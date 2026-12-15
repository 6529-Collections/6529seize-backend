import { getAuthenticationContext } from '@/api/auth/auth';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { ApiDropGroupMention } from '@/api/generated/models/ApiDropGroupMention';
import { ApiMarkWaveReadRequest } from '@/api/generated/models/ApiMarkWaveReadRequest';
import { ApiUpdateWaveNotificationPreferencesRequest } from '@/api/generated/models/ApiUpdateWaveNotificationPreferencesRequest';
import type {
  GetNotificationsRequest,
  GetNotificationsResponse,
  GetWaveSubscriptionRequest,
  GetWaveSubscriptionResponse,
  MarkAllNotificationsAsReadRequest,
  MarkAllNotificationsAsReadResponse,
  MarkNotificationAsReadRequest,
  MarkNotificationAsReadResponse,
  MarkWaveNotificationsAsReadRequest,
  MarkWaveNotificationsAsReadResponse,
  SubscribeToWaveNotificationsRequest,
  SubscribeToWaveNotificationsResponse,
  UnsubscribeFromWaveNotificationsRequest,
  UnsubscribeFromWaveNotificationsResponse
} from '@/api/generated/routes/operations';
import { notificationsApiService } from '@/api/notifications/notifications.api.service';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { IdentityNotificationCause } from '@/entities/IIdentityNotification';
import { BadRequestException, ForbiddenException } from '@/exceptions';
import { numbers } from '@/numbers';
import { Timer } from '@/time';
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

/** `cause` and `cause_exclude`: comma-separated causes, kept as sent. */
const causesFilter = () =>
  Joi.string()
    .optional()
    .custom(
      causesValidator,
      'Comma-separated IdentityNotificationCause validation'
    )
    .default(null);

const NotificationsQuerySchema = Joi.object<NotificationsQuery>({
  id_less_than: Joi.number().optional().integer().default(null),
  limit: Joi.number().optional().integer().default(10).min(1).max(100),
  cause: causesFilter(),
  cause_exclude: causesFilter(),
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

const WaveNotificationPreferencesSchema =
  Joi.object<ApiUpdateWaveNotificationPreferencesRequest>({
    subscribed: Joi.boolean().optional(),
    enabled_group_notifications: Joi.array()
      .items(Joi.string().valid(...Object.values(ApiDropGroupMention)))
      .optional()
  });

const MarkWaveReadSchema = Joi.object<ApiMarkWaveReadRequest>({
  read_through_serial_no: Joi.number()
    .integer()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  request_dm_unread_state: Joi.boolean().optional()
}).unknown(false);

export async function handleMarkAllNotificationsAsRead(
  req: MarkAllNotificationsAsReadRequest
): Promise<MarkAllNotificationsAsReadResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  if (!authenticationContext.getActingAsId()) {
    throw new ForbiddenException(
      `You need to create a profile before you can access notifications`
    );
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot access notifications`
  );
  await notificationsApiService.markAllNotificationsAsRead(
    authenticationContext.getActingAsId()!,
    { timer }
  );
  return {};
}

export async function handleMarkNotificationAsRead(
  req: MarkNotificationAsReadRequest
): Promise<MarkNotificationAsReadResponse> {
  return markNotificationAsRead(req, req.params.id);
}

/** `POST /notifications/{id}/read` for the notification id `id`. */
async function markNotificationAsRead(
  req: Parameters<typeof getAuthenticationContext>[0],
  id: string
): Promise<MarkNotificationAsReadResponse> {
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
  if (numbers.parseIntOrNull(id) !== null) {
    await notificationsApiService.markNotificationAsRead({
      id: parseInt(id),
      identity_id: authenticationContext.getActingAsId()!
    });
  } else {
    throw new BadRequestException(`Invalid notification id: ${id}.`);
  }
  return {};
}

export async function handleMarkWaveNotificationsAsRead(
  req: MarkWaveNotificationsAsReadRequest
): Promise<MarkWaveNotificationsAsReadResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  if (!authenticationContext.getActingAsId()) {
    throw new ForbiddenException(
      `You need to create a profile before you can access notifications`
    );
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot access notifications`
  );
  const waveId = req.params.wave_id;
  const request = getValidatedByJoiOrThrow(
    (req.body as unknown) ?? {},
    MarkWaveReadSchema
  );
  const dmUnreadState =
    await notificationsApiService.markWaveNotificationsAsRead(
      waveId,
      authenticationContext.getActingAsId()!,
      { timer },
      request.read_through_serial_no,
      request.request_dm_unread_state === true
    );
  return { dm_unread_state: dmUnreadState };
}

/**
 * Until wave 3 batch C, the hand-wired `POST /notifications/:id/read` was
 * registered before `POST /notifications/wave-subscription/:wave_id`, so it
 * answered `POST /notifications/wave-subscription/read` as notification id
 * `wave-subscription`. The generated router tries the literal segment first
 * and sends that path here, so this wave id gets the old route's answer.
 */
const WAVE_ID_ONCE_ANSWERED_AS_NOTIFICATION_READ = 'read';
const NOTIFICATION_ID_IN_THAT_PATH = 'wave-subscription';

export async function handleSubscribeToWaveNotifications(
  req: SubscribeToWaveNotificationsRequest
): Promise<SubscribeToWaveNotificationsResponse> {
  if (req.params.wave_id === WAVE_ID_ONCE_ANSWERED_AS_NOTIFICATION_READ) {
    // Not a number, so this refuses (401, 403 or 400) and writes nothing.
    await markNotificationAsRead(req, NOTIFICATION_ID_IN_THAT_PATH);
    throw new Error(
      `Notification id ${NOTIFICATION_ID_IN_THAT_PATH} was read as a number`
    );
  }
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
  const request = getValidatedByJoiOrThrow(
    (req.body as unknown) ?? {},
    WaveNotificationPreferencesSchema
  );
  const response = await notificationsApiService.updateWaveSubscription(
    authenticationContext.getActingAsId()!,
    waveId,
    request
  );
  await giveReadReplicaTimeToCatchUp();
  return response;
}

export async function handleUnsubscribeFromWaveNotifications(
  req: UnsubscribeFromWaveNotificationsRequest
): Promise<UnsubscribeFromWaveNotificationsResponse> {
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
  const response = await notificationsApiService.clearWaveSubscription(
    authenticationContext.getActingAsId()!,
    waveId
  );
  await giveReadReplicaTimeToCatchUp();
  return response;
}
