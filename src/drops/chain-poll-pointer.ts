/**
 * The two metadata rows a chat message carries when its poll was made on
 * the 6529 chain (POLL_CREATE): the poll's id and the CID of the poll
 * document the chain's commitment (the poll's optionsHash) is to. The
 * website writes the poll first, then posts the message with these rows;
 * the waves chain mirror (src/waves-chain-mirror/waves-chain-mirror.polls.ts)
 * links them and writes the poll into 6529.io's poll tables.
 *
 * Reserved: only a new chat message in a wave that moved takes them, with
 * FEATURE_WAVES_CHAIN_POLLS on (waves-chain-polls.ts), and no response
 * shows them (the drops db's metadata reads leave them out). A key is
 * refused in any other case and taken only in lower case. The drops db and
 * the mirror compare keys exactly, so any other spelling (an accented one,
 * which the column's collation would match) is ordinary metadata.
 */
export const CHAIN_POLL_METADATA_KEY = 'chain_poll';
export const CHAIN_POLL_DOCUMENT_METADATA_KEY = 'chain_poll_document';
export const CHAIN_POLL_METADATA_KEYS: readonly string[] = [
  CHAIN_POLL_METADATA_KEY,
  CHAIN_POLL_DOCUMENT_METADATA_KEY
];

/** A chain id: 0x and 64 hex digits. */
const CHAIN_ID = /^0x[0-9a-f]{64}$/;
/** A raw sha2-256 CIDv1 in hex, as the chain's documents are named. */
const DOCUMENT_CID = /^0x01551220[0-9a-f]{64}$/;

export interface ChainPollPointer {
  readonly pollId: string;
  readonly documentCid: string;
}

export type ChainPollPointerRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'pointer'; readonly pointer: ChainPollPointer }
  | { readonly kind: 'malformed' };

/** Whether `key` is a reserved key, in any case. */
export function isChainPollMetadataKey(key: string): boolean {
  return CHAIN_POLL_METADATA_KEYS.includes(key.trim().toLowerCase());
}

/**
 * The pointer a message's metadata carries: none, one (exactly one row of
 * each key, the keys, a chain id and a document CID in lower case, as the
 * mirror looks them up), or malformed: a reserved key in another case is.
 */
export function chainPollPointerOf(
  metadata: readonly {
    readonly data_key: string;
    readonly data_value: string;
  }[]
): ChainPollPointerRead {
  const rows = metadata.filter((it) => isChainPollMetadataKey(it.data_key));
  if (!rows.length) return { kind: 'none' };
  if (
    !rows.every((it) => CHAIN_POLL_METADATA_KEYS.includes(it.data_key.trim()))
  ) {
    return { kind: 'malformed' };
  }
  const values = (key: string) =>
    rows
      .filter((it) => it.data_key.trim() === key)
      .map((it) => it.data_value.trim());
  const pollIds = values(CHAIN_POLL_METADATA_KEY);
  const cids = values(CHAIN_POLL_DOCUMENT_METADATA_KEY);
  if (
    pollIds.length !== 1 ||
    cids.length !== 1 ||
    !CHAIN_ID.test(pollIds[0]) ||
    !DOCUMENT_CID.test(cids[0])
  ) {
    return { kind: 'malformed' };
  }
  return {
    kind: 'pointer',
    pointer: { pollId: pollIds[0], documentCid: cids[0] }
  };
}
