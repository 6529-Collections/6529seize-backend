import { getAuthenticationContext } from '@/api/auth/auth';
import { feedApiService } from '@/api/feed/feed.api.service';
import type {
  GetFeedRequest,
  GetFeedResponse
} from '@/api/generated/routes/operations';
import { numbers } from '@/numbers';

export async function handleGetFeed(
  req: GetFeedRequest
): Promise<GetFeedResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  return await feedApiService.getFeed(
    {
      serial_no_less_than: numbers.parseIntOrNull(req.query.serial_no_less_than)
    },
    authenticationContext
  );
}
