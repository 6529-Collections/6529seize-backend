import { ApiGroup } from '@/api/generated/models/ApiGroup';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { UserGroupEntity } from '@/entities/IUserGroup';

/**
 * The groups a wave uses (ApiWave's voting, visibility, participation, chat
 * and admin scopes), by group id. A private group the reader isn't in and
 * didn't make is hidden: only `is_hidden` and a null `chain_id` show.
 */
export function mapWaveCurationGroups({
  groups,
  displayNames,
  chainIds,
  profiles,
  groupIdsUserIsEligibleFor,
  authenticatedUserId
}: {
  groups: UserGroupEntity[];
  displayNames: Record<string, string>;
  /** Group id -> chain id (chainIdResolver.toChainIds('group', …)). */
  chainIds: Map<string, string>;
  profiles: Record<string, ApiProfileMin>;
  groupIdsUserIsEligibleFor: string[];
  authenticatedUserId: string | null;
}): Record<string, ApiGroup> {
  return groups.reduce(
    (acc, group) => {
      const isHidden =
        group.is_private &&
        !groupIdsUserIsEligibleFor.includes(group.id) &&
        group.created_by !== authenticatedUserId;
      acc[group.id] = isHidden
        ? { chain_id: null, is_hidden: true }
        : {
            id: group.id,
            chain_id: chainIds.get(group.id) ?? null,
            name: displayNames[group.id],
            author: profiles[group.created_by],
            created_at: new Date(group.created_at).getTime(),
            is_hidden: false,
            is_direct_message: group.is_direct_message
          };
      return acc;
    },
    {} as Record<string, ApiGroup>
  );
}
