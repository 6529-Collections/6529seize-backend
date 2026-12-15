const mockRoutes: { method: string; path: string; handler: any }[] = [];

jest.mock('@/api/async.router', () => ({
  asyncRouter: () => {
    const register =
      (method: string) =>
      (path: string, ...handlers: any[]) => {
        mockRoutes.push({ method, path, handler: handlers.at(-1) });
      };
    return {
      get: register('get'),
      post: register('post'),
      put: register('put'),
      delete: register('delete'),
      use: jest.fn()
    };
  }
}));

jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  needsAuthenticatedUser: () => jest.fn(),
  maybeAuthenticatedUser: () => jest.fn()
}));

jest.mock('./wave.api.service', () => ({
  waveApiService: {
    findWaveByIdOrThrow: jest.fn()
  }
}));

jest.mock('@/api/community-members/user-groups.service', () => ({
  userGroupsService: {
    getGroupsUserIsEligibleFor: jest.fn()
  }
}));

import { getAuthenticationContext } from '@/api/auth/auth';
import { AuthenticationContext } from '@/auth-context';
import { NotFoundException } from '@/exceptions';
import { aWave } from '@/tests/fixtures/wave.fixture';
import { waveApiService } from './wave.api.service';
import { wavesApiDb } from './waves.api.db';
import './waves.routes';

function route(method: string, path: string) {
  return mockRoutes.find((it) => it.method === method && it.path === path)!
    .handler;
}

describe('GET /waves/:id', () => {
  afterEach(() => jest.restoreAllMocks());

  it('masks group-restricted waves from anonymous readers with 404', async () => {
    const wave = aWave({ visibility_group_id: 'viewers' });
    jest
      .spyOn(wavesApiDb, 'findWaveById')
      .mockResolvedValueOnce({ ...wave, last_drop_time: 0 });
    const { waveApiService: realWaveService } =
      jest.requireActual<typeof import('./wave.api.service')>(
        './wave.api.service'
      );
    jest
      .mocked(waveApiService.findWaveByIdOrThrow)
      .mockImplementationOnce(
        realWaveService.findWaveByIdOrThrow.bind(realWaveService)
      );
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValueOnce(AuthenticationContext.notAuthenticated());
    const res = { send: jest.fn() };

    await expect(
      route('get', '/:id')({ params: { id: wave.id } }, res)
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(res.send).not.toHaveBeenCalled();
  });
});
