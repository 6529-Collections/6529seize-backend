import { RatingProxyVisibility } from '@/api/notifications/rating-proxy-visibility';

function lookups(
  muted: string[] = [],
  blocked: { blocker_profile_id: string; blocked_profile_id: string }[] = []
) {
  const mutes = { findMutedIdentityIds: jest.fn().mockResolvedValue(muted) };
  const moderation = {
    findBlockedProfilePairs: jest.fn().mockResolvedValue(blocked)
  };
  return {
    mutes,
    moderation,
    visibility: new RatingProxyVisibility(mutes as any, moderation as any)
  };
}

describe('RatingProxyVisibility', () => {
  it('hides the proxies the recipient muted or blocked, read once each', async () => {
    const { mutes, moderation, visibility } = lookups(
      ['carol'],
      [{ blocker_profile_id: 'recipient', blocked_profile_id: 'dave' }]
    );
    expect(
      await visibility.hiddenProxyIds('recipient', [
        'carol',
        'dave',
        'erin',
        'carol'
      ])
    ).toEqual(new Set(['carol', 'dave']));
    expect(mutes.findMutedIdentityIds.mock.calls).toEqual([
      [{ muterId: 'recipient', mutedIdentityIds: ['carol', 'dave', 'erin'] }]
    ]);
    expect(moderation.findBlockedProfilePairs.mock.calls).toEqual([
      [['recipient'], ['carol', 'dave', 'erin']]
    ]);
  });

  it('reads nothing when no proxy is named', async () => {
    const { mutes, moderation, visibility } = lookups();
    expect(await visibility.hiddenProxyIds('recipient', [])).toEqual(new Set());
    expect(mutes.findMutedIdentityIds).not.toHaveBeenCalled();
    expect(moderation.findBlockedProfilePairs).not.toHaveBeenCalled();
  });

  it('fails when a lookup fails, and the caller names no proxy', async () => {
    const { mutes, visibility } = lookups();
    mutes.findMutedIdentityIds.mockRejectedValue(new Error('db down'));
    await expect(
      visibility.hiddenProxyIds('recipient', ['carol'])
    ).rejects.toThrow('db down');
  });
});
