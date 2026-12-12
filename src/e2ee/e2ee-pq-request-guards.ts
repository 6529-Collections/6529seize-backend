import {
  ADDRESS_CONSOLIDATION_KEY,
  E2EE_PQ_IDENTITY_REVISIONS_TABLE,
  IDENTITIES_TABLE,
  PROFILES_TABLE
} from '@/constants/db-tables';

const guardSources = [
  {
    table: PROFILES_TABLE,
    scope: 'profile',
    key: 'external_id',
    fields: ['external_id', 'primary_wallet']
  },
  {
    table: IDENTITIES_TABLE,
    scope: 'profile',
    key: 'profile_id',
    fields: ['profile_id', 'primary_address', 'consolidation_key']
  },
  {
    table: ADDRESS_CONSOLIDATION_KEY,
    scope: 'membership',
    key: 'consolidation_key',
    fields: ['address', 'consolidation_key']
  }
] as const;

/** Use the same expression for the trigger and the locking read. */
export function pqRevisionKey(
  scope: 'profile' | 'membership',
  column: string
): string {
  return `sha2(concat('${scope}:', lower(${column})), 256)`;
}

/**
 * Owner-installed DDL, never executed by the API or schema synchronizer.
 * Tracking every change in the source transaction also detects a change back.
 * A move between scopes invalidates pending proposals in both scopes.
 */
export const PQ_REQUEST_GUARDS = guardSources.flatMap(
  ({ table, scope, key, fields }) => {
    const bump = (row: 'NEW' | 'OLD') => {
      const column = `${row}.${key}`;
      return `if ${column} is not null then insert into ${E2EE_PQ_IDENTITY_REVISIONS_TABLE} (scope_id, revision) values (${pqRevisionKey(scope, column)}, 1) on duplicate key update revision = revision + 1; end if;`;
    };
    const unchanged = fields
      .map((field) => `OLD.${field} <=> NEW.${field}`)
      .join(' and ');
    return ['INSERT', 'UPDATE', 'DELETE'].map((event) => {
      const name = `e2ee_pq_${table}_${event.toLowerCase()}`;
      const changes =
        event === 'UPDATE'
          ? `if not (${unchanged}) then ${bump('OLD')} if not (OLD.${key} <=> NEW.${key}) then ${bump('NEW')} end if; end if;`
          : bump(event === 'INSERT' ? 'NEW' : 'OLD');
      const body = `begin ${changes} end`;
      return {
        name,
        table,
        event,
        body,
        sql: `create trigger ${name} after ${event} on ${table} for each row ${body}`
      };
    });
  }
);
