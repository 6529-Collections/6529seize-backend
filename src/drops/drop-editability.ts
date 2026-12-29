import { env } from '@/env';

/**
 * Inclusive standard deadline in epoch milliseconds. The update guard
 * exempts wave descriptions and checks authorization separately.
 */
export function getDropEditableUntil({
  createdAt,
  updatedAt
}: {
  readonly createdAt: number;
  readonly updatedAt: number | null;
}): number | null {
  const editWindowMs = env.getIntOrNull('MAX_DROP_EDIT_TIME_MS') ?? 0;
  if (editWindowMs <= 0) {
    return null;
  }
  return (updatedAt ?? createdAt) + editWindowMs;
}
