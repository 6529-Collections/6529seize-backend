import {
  getOwnerProfileId,
  toApiMentionAlias
} from '@/api/mention-aliases/mention-aliases-request-context';
import {
  ListMentionAliasesRequest,
  ListMentionAliasesResponse
} from '@/api/generated/routes/operations';
import { mentionAliasesService } from '@/mention-aliases/mention-aliases.service';

export async function handleListMentionAliases(
  req: ListMentionAliasesRequest
): Promise<ListMentionAliasesResponse> {
  const ownerProfileId = await getOwnerProfileId(req);
  const aliases = await mentionAliasesService.list(ownerProfileId);
  return aliases.map(toApiMentionAlias);
}
