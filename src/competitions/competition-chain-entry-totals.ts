import {
  CHAIN_DECISIONS_TABLE,
  COMPETITIONS_TABLE,
  COMPETITION_CAPABILITIES_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE
} from '@/constants';
import { CompetitionCapability } from '@/entities/ICompetition';

/**
 * Rows (entry_id, drop_id, total): the 6529 chain's totals of the entries
 * `e` (of competitions `c`) that `where` selects, one row per entry.
 *
 * A decision the 6529 chain counts is one made on the chain or one imported
 * from 6529.io. As the API tells them apart, a competition counts if its
 * chain_id column is set, or if a chain_decisions row has legacy_id = its
 * id. The chain mirror writes each entry's chain total, whoever voted, to
 * the entry's runtime row. 6529.io's vote rows hold only the votes of
 * voters with a 6529.io profile, so their sum can fall short of that total.
 *
 * Readers take an entry's total from here and fall back to its vote rows'
 * sum when it has no row here: an entry with no runtime row, a WINNER (its
 * winner votes and final rating stand), every entry of a decision the chain
 * does not count, and every entry of the Main Stage (MAIN_STAGE capability).
 * The Main Stage is left out whatever the chain mirror's keep-Main-Stage
 * setting says; revisit this if the Main Stage moves to the chain. Voter
 * counts and lists stay vote rows.
 */
export function chainEntryTotalsSql(where: string): string {
  return `select e.id as entry_id, e.drop_id, rt.real_time_rating as total
    from ${COMPETITION_ENTRIES_TABLE} e
    join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
    join ${COMPETITION_ENTRY_RUNTIME_TABLE} rt on rt.competition_id=e.competition_id and rt.entry_id=e.id
    where e.status='ACTIVE'
      and (c.chain_id is not null
        or exists (select 1 from ${CHAIN_DECISIONS_TABLE} cd where cd.legacy_id=c.id))
      and not exists (select 1 from ${COMPETITION_CAPABILITIES_TABLE} cap
        where cap.capability='${CompetitionCapability.MAIN_STAGE}' and cap.competition_id=c.id)
      and (${where})`;
}
