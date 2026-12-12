import {
  ADDRESS_CONSOLIDATION_KEY,
  E2EE_PQ_IDENTITY_REVISIONS_TABLE,
  IDENTITIES_TABLE,
  PROFILES_TABLE
} from '@/constants/db-tables';

const guardSources = [
  {
    sourceTable: PROFILES_TABLE,
    scope: 'profile',
    key: 'external_id',
    fields: ['external_id', 'primary_wallet']
  },
  {
    sourceTable: IDENTITIES_TABLE,
    scope: 'profile',
    key: 'profile_id',
    fields: ['profile_id', 'primary_address']
  },
  {
    sourceTable: ADDRESS_CONSOLIDATION_KEY,
    scope: 'membership',
    key: 'consolidation_key',
    fields: ['address', 'consolidation_key']
  }
] as const;

/**
 * MySQL exposes CREATED with reduced precision. Start the 48h clock no
 * earlier than the end of its whole second, even for a fractional result.
 * Keep each exact stamp separately in the immutable generation digest.
 */
export function pqGuardUpperBoundMs(installed: string): number | null {
  if (!/^[1-9][0-9]{0,10}(?:[.][0-9]{1,6})?$/.test(installed)) return null;
  const seconds = Number(installed.split('.')[0]);
  if (!Number.isSafeInteger(seconds)) return null;
  return (seconds + 1) * 1000;
}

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
  ({ sourceTable: table, scope, key, fields }) => {
    const bump = (row: 'NEW' | 'OLD', membership = false) => {
      const column = `${row}.${membership ? 'consolidation_key' : key}`;
      return `if ${column} is not null then insert into ${E2EE_PQ_IDENTITY_REVISIONS_TABLE} (scope_id, revision) values (${pqRevisionKey(membership ? 'membership' : scope, column)}, 1) on duplicate key update revision = revision + 1, observed_revision = null, observed_at_ms = null, primary_observed_revision = null, primary_observed_at_ms = null, observed_primary_hash = null; end if;`;
    };
    const unchanged = fields
      .map((field) => `OLD.${field} <=> NEW.${field}`)
      .join(' and ');
    return ['INSERT', 'UPDATE', 'DELETE'].map((event) => {
      const name = `e2ee_pq_${table}_${event.toLowerCase()}`;
      let changes =
        event === 'UPDATE'
          ? `if not (${unchanged}) then ${bump('OLD')} if not (OLD.${key} <=> NEW.${key}) then ${bump('NEW')} end if; end if;`
          : bump(event === 'INSERT' ? 'NEW' : 'OLD');
      // The identity mirror replaces a consolidation by deleting and
      // reinserting identities. A persisting profile with the same primary
      // still has primary continuity. A different inserted primary (even
      // briefly) must invalidate the remembered profile too.
      if (table === IDENTITIES_TABLE && event === 'DELETE') {
        changes = bump('OLD', true);
      } else if (table === IDENTITIES_TABLE && event === 'INSERT') {
        changes = `${bump('NEW', true)} update ${E2EE_PQ_IDENTITY_REVISIONS_TABLE} set revision = revision + 1, observed_revision = null, observed_at_ms = null, primary_observed_revision = null, primary_observed_at_ms = null, observed_primary_hash = null where scope_id = ${pqRevisionKey('profile', 'NEW.profile_id')} and primary_observed_revision is not null and not (observed_primary_hash <=> sha2(lower(NEW.primary_address), 256));`;
      }
      // A key-only move changes linked-wallet evidence in both
      // consolidations without making the same primary a new primary.
      const moves =
        table === IDENTITIES_TABLE && event === 'UPDATE'
          ? ` if not (OLD.consolidation_key <=> NEW.consolidation_key) then ${bump('OLD', true)} ${bump('NEW', true)} end if;`
          : '';
      const body = `begin ${changes}${moves} end`;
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
