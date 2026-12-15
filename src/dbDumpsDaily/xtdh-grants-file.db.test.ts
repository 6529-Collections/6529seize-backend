import 'reflect-metadata';
import type { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  XTDH_GRANT_TOKENS_TABLE,
  XTDH_GRANTS_TABLE,
  XTDH_STATS_META_TABLE,
  XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed, Seed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { writeXTdhGrantsFile } from './xtdh-grants-file';

const NOW = new Date('2026-12-12T01:00:00.000Z');
const MIDNIGHT = Date.UTC(2026, 11, 12);
const ACTIVATED_ISO = '2026-12-12T00:42:10.000Z';
const EARLIER = Date.UTC(2026, 9, 30, 12, 30);
const LATER = Date.UTC(2026, 10, 2, 8);
const STARTS = Date.UTC(2026, 10, 1);
const ENDS = Date.UTC(2026, 11, 14);
const CONTRACT = '0x33FD426905F149f8376e227d0C9D3340AaD17aF1';
const CONTRACT_LOWER = CONTRACT.toLowerCase();
const PARTITION = `1:${CONTRACT_LOWER}`;
const WALLET = '0xAbCdEf0000000000000000000000000000000001';

const grant = (id: string, other: Record<string, unknown>) => ({
  id,
  tokenset_id: null,
  replaced_grant_id: null,
  grantor_id: 'profile-alice',
  target_chain: 1,
  target_contract: CONTRACT,
  target_partition: PARTITION,
  token_mode: 'ALL',
  created_at: EARLIER,
  updated_at: EARLIER,
  valid_from: STARTS,
  valid_to: null,
  rate: 10,
  status: 'GRANTED',
  error_details: null,
  is_irrevocable: false,
  ...other
});

const stats = (
  slot: 'a' | 'b',
  rows: [string, number, number, number][]
): Seed => ({
  table: `${XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX}${slot}`,
  rows: rows.map(([grant_id, token_id, xtdh_total, xtdh_rate_daily]) => ({
    grant_id,
    partition: PARTITION,
    token_id,
    xtdh_total,
    xtdh_rate_daily
  }))
});

const tokens = (tokenset_id: string, ids: string[]) =>
  ids.map((token_id) => ({
    tokenset_id,
    token_id,
    target_partition: PARTITION
  }));

const seeds: Seed[] = [
  withIdentities([
    anIdentity(
      {},
      {
        consolidation_key: 'ck-alice',
        profile_id: 'profile-alice',
        primary_address: WALLET,
        handle: 'alice'
      }
    )
  ]),
  {
    table: XTDH_GRANTS_TABLE,
    rows: [
      grant('grant-a', {
        tokenset_id: 'set-all',
        created_at: LATER,
        valid_to: ENDS,
        status: 'DISABLED'
      }),
      grant('grant-c', {
        grantor_id: 'profile-gone',
        token_mode: 'INCLUDE',
        tokenset_id: 'set-2',
        is_irrevocable: true
      }),
      grant('grant-b', {
        token_mode: 'INCLUDE',
        tokenset_id: 'set-1',
        rate: 12.5
      })
    ]
  },
  {
    table: XTDH_GRANT_TOKENS_TABLE,
    rows: [
      ...tokens('set-1', ['18446744073709551615', '10', '9']),
      ...tokens('set-2', ['7']),
      ...tokens('set-all', ['1'])
    ]
  },
  stats('a', [['grant-b', 9, 99, 99]]),
  stats('b', [
    ['grant-b', 9, 1.5, 0.5],
    ['grant-b', 10, 2.25, 0.25],
    ['grant-a', 1, 4, 1]
  ]),
  {
    table: XTDH_STATS_META_TABLE,
    rows: [
      {
        id: 1,
        active_slot: 'b',
        as_of_midnight_ms: MIDNIGHT,
        // This pool reads a DATETIME as a Date, which the executor turns
        // into ISO text. The query's date_format gives plain text instead.
        last_updated_at: '2026-12-12 00:42:10'
      }
    ]
  }
];

describeWithSeed('the xTDH grants file queries', seeds, () => {
  it('writes every grant from the database, with its tokens and the active slot xTDH', async () => {
    const send = jest.fn(async (_command: PutObjectCommand) => ({}));
    await expect(
      writeXTdhGrantsFile({
        db: sqlExecutor,
        s3: { send },
        bucket: 'images-bucket',
        nodeEnv: 'test',
        now: NOW
      })
    ).resolves.toBe('db-dumps/test/xtdh-grants-2026-12-12.csv');
    const body = (send.mock.calls[0][0].input as { Body: string }).Body;
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(body.split('\n').slice(1)).toEqual([
      `grant-b,alice,${WALLET.toLowerCase()},1,${CONTRACT_LOWER},INCLUDE,` +
        `9 10 18446744073709551615,12.5,${iso(STARTS)},,GRANTED,false,` +
        `${iso(EARLIER)},3.75,0.75,${ACTIVATED_ISO}`,
      `grant-c,,,1,${CONTRACT_LOWER},INCLUDE,7,10,${iso(STARTS)},,GRANTED,` +
        `true,${iso(EARLIER)},0,0,${ACTIVATED_ISO}`,
      `grant-a,alice,${WALLET.toLowerCase()},1,${CONTRACT_LOWER},ALL,,10,` +
        `${iso(STARTS)},${iso(ENDS)},DISABLED,false,${iso(LATER)},4,1,` +
        ACTIVATED_ISO,
      ''
    ]);
  });
});
