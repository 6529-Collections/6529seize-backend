import * as mysql from 'mysql2';
import { isScalarSqlValue } from '@/db/sql-named-parameters';

export function escapeTestScalar(value: unknown): string {
  if (!isScalarSqlValue(value)) {
    throw new TypeError('Expected a scalar SQL fixture value');
  }
  return mysql.escape(value);
}
