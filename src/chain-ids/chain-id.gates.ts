import {
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  WAVES_CHAIN_INDEX_STATE_TABLE
} from '@/constants';
import { CHAIN_INDEX_STATE_ROW } from '@/waves-chain-index/waves-chain-mapping';

/** identity_chain_mirror_state's one row. */
export const IDENTITY_MIRROR_STATE_ID = 'identity';

/**
 * The SQL condition "the chain index's tables count": it has finished a
 * full read, on the network `:wavesNetwork` names when that isn't null.
 * The same test as chainIndexReady (waves-chain-mapping.ts), written as a
 * condition so a lookup stays one query.
 */
export function chainIndexReadySql(): string {
  return `exists (select 1 from ${WAVES_CHAIN_INDEX_STATE_TABLE} cix_state
      where cix_state.name = '${CHAIN_INDEX_STATE_ROW}'
        and cix_state.last_full_at is not null
        and (:wavesNetwork is null
          or lower(trim(coalesce(cix_state.network, ''))) = :wavesNetwork))`;
}

/**
 * The SQL condition "the identity mirror's tables count": it has listed
 * the placeholder profiles, and its tables are of the network
 * `:identityNetwork` names when that isn't null. As mirroredNetwork
 * (chain-identity-reads.ts) checks, with the expected network in place of
 * the gateway's head, which a lookup doesn't read.
 */
export function identityMirrorReadySql(): string {
  return `exists (select 1 from ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} icm_state
      where icm_state.id = '${IDENTITY_MIRROR_STATE_ID}'
        and icm_state.placeholders_at is not null
        and (:identityNetwork is null
          or lower(trim(coalesce(icm_state.chain_id, ''))) = :identityNetwork))`;
}
