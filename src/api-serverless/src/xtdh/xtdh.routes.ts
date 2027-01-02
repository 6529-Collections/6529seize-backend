import { asyncRouter } from '../async.router';
import { XTdhReadDisabledException } from '@/xtdh/xtdh-disabled';
import xTdhGrantsRoutes from './grants/xtdh-grants.routes';
import xTdhStatsRoutes from './stats/xtdh-stats.routes';

const router = asyncRouter();

router.get('/collections', () => {
  throw new XTdhReadDisabledException();
});

// Cached collection pages request this alongside ordinary holdings. Never read the archive.
router.get('/tokens', (req, res) => {
  const value = req.query.page;
  const page =
    typeof value === 'string' &&
    /^\d+$/.test(value) &&
    Number.isSafeInteger(Number(value))
      ? Number(value)
      : 1;
  res.json({ data: [], page, next: false });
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
