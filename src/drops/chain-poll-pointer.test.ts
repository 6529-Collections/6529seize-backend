import {
  CHAIN_POLL_DOCUMENT_METADATA_KEY,
  CHAIN_POLL_METADATA_KEY,
  chainPollPointerOf,
  isChainPollMetadataKey
} from '@/drops/chain-poll-pointer';

const POLL = `0x${'b7'.repeat(32)}`;
const CID = `0x01551220${'c3'.repeat(32)}`;

const row = (data_key: string, data_value: string) => ({
  data_key,
  data_value
});

describe('the reserved metadata naming a chain poll', () => {
  it('reserves both keys, trimmed and in any case', () => {
    for (const key of [
      CHAIN_POLL_METADATA_KEY,
      CHAIN_POLL_DOCUMENT_METADATA_KEY,
      ' chain_poll ',
      'CHAIN_POLL',
      'Chain_Poll_Document'
    ]) {
      expect(isChainPollMetadataKey(key)).toBe(true);
    }
    for (const key of ['chain_polls', 'chain', 'poll', 'chain_poll_doc']) {
      expect(isChainPollMetadataKey(key)).toBe(false);
    }
  });

  it('reads a pointer from one row of each key, in lower case', () => {
    expect(
      chainPollPointerOf([
        row('mood', 'x'),
        row(' chain_poll', ` ${POLL} `),
        row('chain_poll_document', CID)
      ])
    ).toEqual({
      kind: 'pointer',
      pointer: { pollId: POLL, documentCid: CID }
    });
    expect(chainPollPointerOf([row('mood', 'x')])).toEqual({ kind: 'none' });
    expect(chainPollPointerOf([])).toEqual({ kind: 'none' });
  });

  it.each([
    [
      'a key in upper case',
      [row('CHAIN_POLL', POLL), row('chain_poll_document', CID)]
    ],
    [
      'a key in mixed case',
      [row('chain_poll', POLL), row('Chain_Poll_Document', CID)]
    ],
    [
      'a third row in another case',
      [
        row('chain_poll', POLL),
        row('chain_poll_document', CID),
        row('Chain_Poll', POLL)
      ]
    ],
    ['one row', [row('chain_poll', POLL)]],
    [
      'two of a kind',
      [
        row('chain_poll', POLL),
        row('chain_poll', POLL),
        row('chain_poll_document', CID)
      ]
    ],
    [
      'an upper-case id',
      [
        row('chain_poll', POLL.toUpperCase().replace('0X', '0x')),
        row('chain_poll_document', CID)
      ]
    ],
    [
      'a CID of another codec',
      [
        row('chain_poll', POLL),
        row('chain_poll_document', `0x01711220${'c3'.repeat(32)}`)
      ]
    ]
  ])('reads %s as malformed', (_name, metadata) => {
    expect(chainPollPointerOf(metadata)).toEqual({ kind: 'malformed' });
  });
});
