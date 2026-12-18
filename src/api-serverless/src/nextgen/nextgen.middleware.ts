import { BadRequestException } from '@/exceptions';
import { numbers } from '@/numbers';

/**
 * Reads the collection `id` path value as a number for the handler, or
 * answers 400. The NextGen collection reads run it before their cache.
 */
export function validateCollectionId(req: any, _: any, next: any) {
  const id = numbers.parseIntOrNull(req.params.id);
  if (id === null) {
    throw new BadRequestException('Collection ID must be a number.');
  }
  req.params.id = id;
  next();
}
