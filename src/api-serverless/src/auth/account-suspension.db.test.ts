import 'reflect-metadata';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { ModeratedProfileStatus } from '@/entities/IContentModeration';
import { ForbiddenException } from '@/exceptions';
import { AuthDb } from './auth.db';

const closeSocket = jest.fn();
jest.mock('@/api/ws/ws', () => ({
  appWebSockets: { closeUnavailableConnection: (id: string) => closeSocket(id) }
}));

describeWithSeed('Account suspension', [], () => {
  it('ends access across wallets, proxies and sockets, and requires fresh login on reinstatement', async () => {
    const repo = new AuthDb(() => sqlExecutor);
    const address = '0x' + 'a'.repeat(40);
    const secondary = '0x' + 'b'.repeat(40);
    const other = '0x' + 'c'.repeat(40);
    const profileId = 'test-suspended';
    const data = { address, secondary, profileId };
    await sqlExecutor.execute(
      `insert into profiles (external_id,normalised_handle,handle,primary_wallet,created_at,created_by_wallet)
       values (:profileId,:profileId,:profileId,:address,utc_timestamp(),:address)`,
      data
    );
    await sqlExecutor.execute(
      `insert into identities (profile_id,consolidation_key,primary_address,tdh,rep,cic,level_raw)
       values (:profileId,:address,:address,0,0,0,0)`,
      data
    );
    await sqlExecutor.execute(
      `insert into address_consolidation_keys (address,consolidation_key)
       values (:address,:address),(:secondary,:address)`,
      data
    );
    await sqlExecutor.execute(
      `insert into ws_connections (connection_id,identity_id,jwt_expiry)
       values ('socket',:profileId,9999999999)`,
      data
    );
    const login = (id: string, wallet: string, role: string | null = null) =>
      repo.createWalletAuthSession({
        id,
        address: wallet,
        role,
        clientType: 'web',
        secretHash: id.padEnd(64, '0'),
        refreshTokenHash: null,
        userAgentHash: null,
        signatureDomain: null,
        clientOrigin: null,
        expiresAt: new Date(Date.now() + 60000)
      });
    const status = (value: ModeratedProfileStatus) =>
      contentModerationDb.setProfileStatus(
        {
          profileId,
          moderatorProfileId: 'moderator',
          status: value,
          reason: null
        },
        {}
      );
    await login('owner', secondary);
    await login('delegate', other, profileId);
    await login('independent', other);
    expect(await repo.getActiveAccessSession('owner')).toBeTruthy();
    const share = {
      id: 'pending',
      address: secondary,
      role: null,
      targetClientType: 'native' as const,
      encryptedDeviceSetup: null,
      connectionShareCodeHash: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 60000)
    };
    await repo.createWalletConnectionShare(share);
    await status(ModeratedProfileStatus.SUSPENDED);
    await expect(
      repo.createWalletConnectionShare({
        ...share,
        id: 'blocked-share',
        connectionShareCodeHash: 'b'.repeat(64)
      })
    ).rejects.toThrow(ForbiddenException);
    expect(closeSocket).toHaveBeenCalledWith('socket');
    expect(await repo.getActiveAccessSession('owner')).toBeNull();
    expect(await repo.getActiveWebSessionById('owner', new Date())).toBeNull();
    expect(await repo.getActiveAccessSession('delegate')).toBeNull();
    expect(await repo.getActiveAccessSession('independent')).toBeTruthy();
    await expect(login('blocked', address)).rejects.toThrow(ForbiddenException);
    await expect(login('proxy', other, profileId)).rejects.toThrow(
      ForbiddenException
    );
    // Simulate credentials missed by the cleanup snapshot. Access must
    // still fail based on live state, then on the reinstatement cutoff.
    await sqlExecutor.execute(
      "update wallet_auth_sessions set revoked_at = null where id = 'owner'"
    );
    await sqlExecutor.execute(
      "update wallet_connection_shares set consumed_at = null where id = 'pending'"
    );
    expect(await repo.getActiveAccessSession('owner')).toBeNull();
    expect(
      await repo.consumeWalletConnectionShare({
        connectionShareCodeHash: share.connectionShareCodeHash,
        targetClientType: 'native',
        now: new Date()
      })
    ).toBeNull();
    await status(ModeratedProfileStatus.ACTIVE);
    expect(await repo.getActiveAccessSession('owner')).toBeNull();
    expect(
      await repo.consumeWalletConnectionShare({
        connectionShareCodeHash: share.connectionShareCodeHash,
        targetClientType: 'native',
        now: new Date()
      })
    ).toBeNull();
    await login('fresh', address);
    await status(ModeratedProfileStatus.ACTIVE);
    expect(await repo.getActiveAccessSession('fresh')).toBeTruthy();
  });
});
