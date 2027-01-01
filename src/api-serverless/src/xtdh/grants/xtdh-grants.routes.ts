import { asyncRouter } from '../../async.router';
import {
  XTdhDisabledException,
  XTdhReadDisabledException
} from '@/xtdh/xtdh-disabled';

const router = asyncRouter();

router.get('/', () => {
  throw new XTdhReadDisabledException();
});

router.get('/:id', () => {
  throw new XTdhReadDisabledException();
});

router.get('/:id/tokens', () => {
  throw new XTdhReadDisabledException();
});

router.post('/', () => {
  throw new XTdhDisabledException();
});

router.post('/:id', () => {
  throw new XTdhDisabledException();
});

export default router;
