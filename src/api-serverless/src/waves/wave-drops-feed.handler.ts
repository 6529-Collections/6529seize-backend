import { getAuthenticationContext } from '@/api/auth/auth';
import { dropsService } from '@/api/drops/drops.api.service';
import { ApiDropSearchStrategy } from '@/api/generated/models/ApiDropSearchStrategy';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import type {
  GetDropsOfWaveRequest,
  GetDropsOfWaveResponse
} from '@/api/generated/routes/operations';
import { optionalQueryString } from '@/api/query-values';
import { enums } from '@/enums';
import { numbers } from '@/numbers';
import { Timer } from '@/time';

type RawWaveDropsQuery = {
  drop_id?: string;
  limit?: string;
  serial_no_less_than?: string;
  serial_no_limit?: string;
  search_strategy?: string;
  drop_type?: ApiDropType;
  curation_id?: string;
};

export async function handleGetDropsOfWave(
  req: GetDropsOfWaveRequest
): Promise<GetDropsOfWaveResponse> {
  // The query arrives as Express parsed it: validation works on a copy.
  const query = req.query as unknown as RawWaveDropsQuery;
  const { id } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const dropId = optionalQueryString(query, 'drop_id') ?? null;
  const amount = numbers.parseIntOrNull(query.limit) ?? 200;
  const serialNoLessThan = numbers.parseIntOrNull(query.serial_no_less_than);
  const serialNoLimit =
    serialNoLessThan ?? numbers.parseIntOrNull(query.serial_no_limit);
  const searchStrategy =
    serialNoLessThan === null
      ? (enums.resolve(
          ApiDropSearchStrategy,
          optionalQueryString(query, 'search_strategy')
        ) ?? ApiDropSearchStrategy.Older)
      : ApiDropSearchStrategy.Older;
  const drop_type_str = optionalQueryString(query, 'drop_type');
  const drop_type = drop_type_str
    ? (enums.resolve(ApiDropType, drop_type_str) ?? null)
    : null;
  const curation_id = optionalQueryString(query, 'curation_id') ?? null;
  return dropsService.findWaveDropsFeed(
    {
      wave_id: id,
      drop_id: dropId,
      amount: amount >= 200 || amount < 1 ? 50 : amount,
      serial_no_limit: serialNoLimit,
      search_strategy: searchStrategy,
      drop_type,
      curation_id
    },
    { authenticationContext, timer }
  );
}
