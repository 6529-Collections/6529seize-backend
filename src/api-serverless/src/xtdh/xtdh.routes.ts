import { asyncRouter } from '../async.router';
import { XTdhReadDisabledException } from '@/xtdh/xtdh-disabled';
import xTdhGrantsRoutes from './grants/xtdh-grants.routes';
import xTdhStatsRoutes from './stats/xtdh-stats.routes';

const router = asyncRouter();

router.get('/collections', () => {
  throw new XTdhReadDisabledException();
});

// Cached collection pages request this alongside ordinary holdings. Never read the archive.
router.get('/tokens', (_req, res) => {
  res.json({ data: [], page: 1, next: false });
});

router.get('/tokens/:contract/:token/contributors', () => {
  throw new XTdhReadDisabledException();
});

router.get('/grantees', () => {
  throw new XTdhReadDisabledException();
});

router.use('/grants', xTdhGrantsRoutes);
router.use('/stats', xTdhStatsRoutes);

export default router;
