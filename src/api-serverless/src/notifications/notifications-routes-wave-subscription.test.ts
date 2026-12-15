jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  needsAuthenticatedUser: () => jest.fn()
}));

jest.mock('@/api/api-helpers', () => ({
  giveReadReplicaTimeToCatchUp: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('./notifications.api.service', () => ({
  notificationsApiService: {
    getWaveSubscription: jest.fn(),
    updateWaveSubscription: jest.fn(),
    clearWaveSubscription: jest.fn()
  }
}));

import { getAuthenticationContext } from '@/api/auth/auth';
import { AuthenticationContext } from '@/auth-context';
import { ForbiddenException } from '@/exceptions';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { notificationsApiService } from './notifications.api.service';
import {
  handleGetWaveSubscription,
  handleSubscribeToWaveNotifications,
  handleUnsubscribeFromWaveNotifications
} from './notifications.handlers';

function proxyContext() {
  return new AuthenticationContext({
    authenticatedWallet: '0xproxy',
    authenticatedProfileId: 'proxy-profile',
    roleProfileId: 'grantor-profile',
    activeProxyActions: [
      {
        id: 'action-1',
        type: ProfileProxyActionType.READ_WAVE,
        credit_amount: null,
        credit_spent: null
      }
    ]
  });
}

const HANDLERS = {
  get: handleGetWaveSubscription,
  post: handleSubscribeToWaveNotifications,
  delete: handleUnsubscribeFromWaveNotifications
};

// The routes are generated since wave 3: each one sends its handler's result.
function routeFor(method: string) {
  const handler = HANDLERS[method as keyof typeof HANDLERS];
  return async (req: unknown, res: { send: (body: unknown) => void }) =>
    res.send(await handler(req as never));
}

describe('wave subscription routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['get', 'post', 'delete'])(
    'rejects a proxy session on %s',
    async (method) => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(proxyContext());

      await expect(
        routeFor(method)(
          { params: { wave_id: 'wave-1' }, body: {} },
          { send: jest.fn() }
        )
      ).rejects.toThrow(
        new ForbiddenException(
          'Proxies cannot manage wave notification subscriptions'
        )
      );

      expect(
        notificationsApiService.getWaveSubscription
      ).not.toHaveBeenCalled();
      expect(
        notificationsApiService.updateWaveSubscription
      ).not.toHaveBeenCalled();
      expect(
        notificationsApiService.clearWaveSubscription
      ).not.toHaveBeenCalled();
    }
  );

  it('serves a direct session', async () => {
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId('member'));
    jest
      .mocked(notificationsApiService.getWaveSubscription)
      .mockResolvedValue({ subscribed: true, enabled_group_notifications: [] });
    const res = { send: jest.fn() };

    await routeFor('get')({ params: { wave_id: 'wave-1' }, body: {} }, res);

    expect(notificationsApiService.getWaveSubscription).toHaveBeenCalledWith(
      'member',
      'wave-1'
    );
    expect(res.send).toHaveBeenCalledWith({
      subscribed: true,
      enabled_group_notifications: []
    });
  });
});
