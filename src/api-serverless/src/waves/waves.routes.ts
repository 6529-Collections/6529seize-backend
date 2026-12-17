export {
  WaveSchema,
  UpdateWaveSchema,
  CreateWaveDecisionsStrategySchema
} from '@/api/waves/wave-write.schemas';
import { asyncRouter } from '../async.router';

const router = asyncRouter();

export default router;
