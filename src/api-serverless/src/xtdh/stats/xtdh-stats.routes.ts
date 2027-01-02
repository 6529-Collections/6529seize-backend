import { asyncRouter } from '../../async.router';
import { XTdhReadDisabledException } from '@/xtdh/xtdh-disabled';

const router = asyncRouter();

router.get('/', () => {
  throw new XTdhReadDisabledException();
});

router.get('/:identity', () => {
  throw new XTdhReadDisabledException();
});

export default router;
