import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import type { SearchUserGroupsRequest } from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { AuthenticationContext } from '@/auth-context';
import { BadRequestException } from '@/exceptions';
import { handleSearchUserGroups } from './user-groups.handlers';

jest.mock('@/api/auth/auth', () => ({ getAuthenticationContext: jest.fn() }));

const anonymous = AuthenticationContext.notAuthenticated();

function searchRequest(
  query: Record<string, unknown>
): SearchUserGroupsRequest {
  return { query } as unknown as SearchUserGroupsRequest;
}

describe('user groups search handler', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  it('searches with the parsed filters and always includes profile groups', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockResolvedValue('author-id');
    const search = jest
      .spyOn(userGroupsService, 'searchByNameOrAuthor')
      .mockResolvedValue([]);

    await handleSearchUserGroups(
      searchRequest({
        group_name: 'memes',
        author_identity: 'punk6529',
        created_at_less_than: '1700000000000',
        include_profile_groups: 'false'
      })
    );
    expect(search).toHaveBeenCalledWith(
      'memes',
      'author-id',
      1700000000000,
      true,
      { authenticationContext: anonymous, timer: undefined }
    );
  });

  it('treats blank filters as no filter', async () => {
    const lookup = jest.spyOn(identityFetcher, 'getProfileIdByIdentityKey');
    const search = jest
      .spyOn(userGroupsService, 'searchByNameOrAuthor')
      .mockResolvedValue([]);

    await handleSearchUserGroups(
      searchRequest({ group_name: '', author_identity: '' })
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledWith(null, null, null, true, {
      authenticationContext: anonymous,
      timer: undefined
    });
  });

  it('returns an empty list without a search when the author is unknown', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockResolvedValue(null);
    const search = jest.spyOn(userGroupsService, 'searchByNameOrAuthor');

    await expect(
      handleSearchUserGroups(searchRequest({ author_identity: 'nobody' }))
    ).resolves.toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('refuses a created_at_less_than that is not an integer', async () => {
    const search = jest.spyOn(userGroupsService, 'searchByNameOrAuthor');

    await expect(
      handleSearchUserGroups(searchRequest({ created_at_less_than: 'soon' }))
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(search).not.toHaveBeenCalled();
  });
});
