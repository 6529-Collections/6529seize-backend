import { Request, Response } from 'express';
import { asyncRouter } from '../../async.router';
import { ApiResponse } from '../../api-response';
import { Timer } from '../../../../time';
import { xTdhStatsService } from './xtdh-stats.service';
import {
  getAuthenticationContext,
  maybeAuthenticatedUser
} from '../../auth/auth';
import { ApiXTdhStats } from '../../generated/models/ApiXTdhStats';
import { XTdhReadDisabledException } from '@/xtdh/xtdh-disabled';

const router = asyncRouter();

// xTDH is retired, and the web app no longer reads the global xTDH stats: the
// read is refused with 423 XTDH_DISABLED, as grant writes are. The stats of
// one identity, below, are still served.
router.get(`/`, () => {
  throw new XTdhReadDisabledException();
});

router.get(
  `/:identity`,
  maybeAuthenticatedUser(),
  async function (
    req: Request<
      {
        identity: string;
      },
      any,
      any,
      any
    >,
    res: Response<ApiResponse<ApiXTdhStats>>
  ) {
    const timer = Timer.getFromRequest(req);
    const ctx = {
      timer,
      authenticationContext: await getAuthenticationContext(req)
    };
    const stats = await xTdhStatsService.getIdentityStats(
      req.params.identity,
      ctx
    );
    res.send(stats);
  }
);

export default router;
