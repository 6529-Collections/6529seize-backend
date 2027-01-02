import { CustomApiCompliantException } from '@/exceptions';

export function rejectLegacyAuthentication(_request: unknown): never {
  throw new CustomApiCompliantException(410, 'Legacy authentication retired');
}
