import * as mysql from 'mysql2';
import {
  isBindableSqlValue,
  isScalarSqlValue
} from '@/db/sql-named-parameters';

export function escapeTestScalar(value: unknown): string {
  if (!isScalarSqlValue(value)) {
    throw new TypeError('Expected a scalar SQL fixture value');
  }
  return mysql.escape(value);
}

export function formatTestQuery(
  sql: string,
  params: readonly unknown[]
): string {
  const values = [...params];
  if (!values.every(isBindableSqlValue)) {
    throw new TypeError('Expected scalar or flat list SQL fixture values');
  }
  return mysql.format(sql, values);
}
