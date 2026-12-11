import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { ApiGroupFull } from '@/api/generated/models/ApiGroupFull';
import type { GetGroupByIdRequest } from '@/api/generated/routes/operations';
import { AuthenticationContext } from '@/auth-context';
import { NotFoundException } from '@/exceptions';
import { handleGetGroupById } from './user-groups.handlers';

jest.mock('@/api/auth/auth', () => ({ getAuthenticationContext: jest.fn() }));

const anonymous = AuthenticationContext.notAuthenticated();

function groupRequest(group_id: string): GetGroupByIdRequest {
  return { params: { group_id } } as unknown as GetGroupByIdRequest;
}

describe('group by id handler', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  it("reads the group with the caller's context", async () => {
    const group = { id: 'group-1' } as ApiGroupFull;
    const read = jest
      .spyOn(userGroupsService, 'getByIdOrThrow')
      .mockResolvedValue(group);

    await expect(handleGetGroupById(groupRequest('group-1'))).resolves.toBe(
      group
    );
    expect(read).toHaveBeenCalledWith('group-1', {
      authenticationContext: anonymous,
      timer: undefined
    });
  });

  it('passes on the not found error for a group the caller cannot read', async () => {
    jest
      .spyOn(userGroupsService, 'getByIdOrThrow')
      .mockRejectedValue(new NotFoundException('Group not found'));

    await expect(
      handleGetGroupById(groupRequest('private-group'))
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
