const mockSearchCommunityMemberMinimalsOfClosestMatches = jest.fn();
const mockGetCommunityMembersPage = jest.fn();
const mockGetAuthenticationContext = jest.fn();

jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: mockGetAuthenticationContext
}));

jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: {
    searchCommunityMemberMinimalsOfClosestMatches:
      mockSearchCommunityMemberMinimalsOfClosestMatches
  }
}));

jest.mock('@/api/community-members/community-members.service', () => ({
  communityMembersService: {
    getCommunityMembersPage: mockGetCommunityMembersPage
  }
}));

import { BadRequestException } from '@/exceptions';
import {
  handleGetCommunityMembers,
  handleGetTopCommunityMembers
} from './community-members.handlers';

describe('community member minimal search handler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchCommunityMemberMinimalsOfClosestMatches.mockResolvedValue([]);
  });

  it('opts into raw-level ordering when requested', async () => {
    const timer = { name: 'request timer' };
    await handleGetCommunityMembers({
      query: { param: 'GEL', only_profile_owners: 'true', sort: 'level' },
      timer
    } as any);

    expect(
      mockSearchCommunityMemberMinimalsOfClosestMatches
    ).toHaveBeenCalledWith({
      param: 'gel',
      onlyProfileOwners: true,
      limit: 10,
      sort: 'level',
      ctx: { timer }
    });
  });

  it('preserves default relevance ordering when no sort is supplied', async () => {
    await handleGetCommunityMembers({
      query: { param: 'gel', only_profile_owners: 'true' }
    } as any);

    expect(
      mockSearchCommunityMemberMinimalsOfClosestMatches
    ).toHaveBeenCalledWith({
      param: 'gel',
      onlyProfileOwners: true,
      limit: 10,
      sort: undefined,
      ctx: { timer: undefined }
    });
  });

  it('rejects an unsupported sort value', async () => {
    await expect(
      handleGetCommunityMembers({
        query: { param: 'gel', only_profile_owners: 'true', sort: 'unknown' }
      } as any)
    ).rejects.toThrow(
      new BadRequestException('Unsupported community-member sort')
    );
    expect(
      mockSearchCommunityMemberMinimalsOfClosestMatches
    ).not.toHaveBeenCalled();
  });

  it('returns an empty list without searching when there is no param', async () => {
    await expect(
      handleGetCommunityMembers({ query: {} } as any)
    ).resolves.toEqual([]);
    expect(
      mockSearchCommunityMemberMinimalsOfClosestMatches
    ).not.toHaveBeenCalled();
  });
});

describe('top community members handler', () => {
  it('validates the query and passes the authentication context', async () => {
    const authenticationContext = { who: 'me' };
    mockGetAuthenticationContext.mockResolvedValue(authenticationContext);
    mockGetCommunityMembersPage.mockResolvedValue({ count: 0 });

    await expect(
      handleGetTopCommunityMembers({ query: {} } as any)
    ).resolves.toEqual({ count: 0 });
    expect(mockGetCommunityMembersPage.mock.calls[0][1]).toEqual({
      timer: undefined,
      authenticationContext
    });

    await expect(
      handleGetTopCommunityMembers({ query: { page_size: '0' } } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
