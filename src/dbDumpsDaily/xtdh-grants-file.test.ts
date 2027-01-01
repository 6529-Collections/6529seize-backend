import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  isXTdhGrantsFileDay,
  retryXTdhGrantsFile,
  writeXTdhGrantsFile,
  XTDH_GRANTS_FILE_COLUMNS,
  xTdhGrantsFileKey
} from './xtdh-grants-file';

const HEADER =
  'grant_id,grantor_handle,grantor_primary_wallet,target_chain,' +
  'target_contract,token_mode,token_ids,rate,valid_from,valid_to,status,' +
  'is_irrevocable,created_at,xtdh_total,xtdh_rate_daily,' +
  'xtdh_stats_activated_at';

const FRI_0100 = new Date('2026-12-11T01:00:00.000Z');
const FRI_MIDNIGHT = Date.UTC(2026, 11, 11);
const THU_MIDNIGHT = Date.UTC(2026, 11, 10);
// The activation time as the query gives it: plain UTC text.
const ACTIVATED = '2026-12-11 00:42:10';
const ACTIVATED_ISO = '2026-12-11T00:42:10.000Z';

const INCLUDE_GRANT = {
  grant_id: 'grant-1',
  grantor_handle: 'alice',
  grantor_primary_wallet: '0xAbCdEf0000000000000000000000000000000001',
  target_chain: 1,
  target_contract: '0x33FD426905F149f8376e227d0C9D3340AaD17aF1',
  token_mode: 'INCLUDE',
  tokenset_id: 'set-1',
  rate: 12.5,
  valid_from: Date.UTC(2026, 10, 1),
  valid_to: null,
  status: 'GRANTED',
  is_irrevocable: 1,
  created_at: Date.UTC(2026, 9, 30, 12, 30),
  xtdh_total: '1234.5',
  xtdh_rate_daily: 12.5
};
const ALL_GRANT = {
  ...INCLUDE_GRANT,
  grant_id: 'grant-2',
  grantor_handle: null,
  grantor_primary_wallet: null,
  token_mode: 'ALL',
  tokenset_id: null,
  rate: '3',
  valid_to: String(Date.UTC(2026, 11, 14)),
  status: 'DISABLED',
  is_irrevocable: 0,
  xtdh_total: null,
  xtdh_rate_daily: null
};
const TOKENS = [
  { tokenset_id: 'set-1', token_id: '18446744073709551615' },
  { tokenset_id: 'set-1', token_id: '10' },
  { tokenset_id: 'set-1', token_id: '9' }
];

function fakeDb({
  meta = [
    {
      active_slot: 'b',
      as_of_midnight_ms: String(FRI_MIDNIGHT),
      last_updated_at: ACTIVATED
    }
  ],
  grants = [INCLUDE_GRANT, ALL_GRANT],
  tokens = TOKENS
}: {
  meta?: unknown[];
  grants?: unknown[];
  tokens?: unknown[];
} = {}) {
  return {
    execute: jest.fn(async (sql: string) => {
      if (sql.includes('xtdh_stats_meta')) return meta;
      if (sql.includes('from xtdh_grant_tokens')) return tokens;
      return grants;
    })
  } as { execute: jest.Mock };
}

function fakeS3() {
  return { send: jest.fn(async (_command: PutObjectCommand) => ({})) };
}

const write = (
  db: { execute: jest.Mock },
  s3: ReturnType<typeof fakeS3>,
  now = FRI_0100
) =>
  writeXTdhGrantsFile({
    db,
    s3,
    bucket: 'images-bucket',
    nodeEnv: 'production',
    now
  });

const putInput = (s3: ReturnType<typeof fakeS3>) =>
  s3.send.mock.calls[0][0].input as {
    Bucket: string;
    Key: string;
    Body: string;
    ContentType: string;
  };

const rowsOf = (s3: ReturnType<typeof fakeS3>) =>
  putInput(s3).Body.split('\n').slice(1, -1);

describe('the xTDH grants file', () => {
  it('names the day in the db-dumps key', () => {
    expect(xTdhGrantsFileKey('production', '2026-12-11')).toBe(
      'db-dumps/production/xtdh-grants-2026-12-11.csv'
    );
  });

  it('writes a header row and one row per grant, with ISO UTC times and lowercase addresses', async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    await expect(write(db, s3)).resolves.toBe(
      'db-dumps/production/xtdh-grants-2026-12-11.csv'
    );
    expect(s3.send).toHaveBeenCalledTimes(1);
    const input = putInput(s3);
    expect(input.Bucket).toBe('images-bucket');
    expect(input.Key).toBe('db-dumps/production/xtdh-grants-2026-12-11.csv');
    expect(input.ContentType).toBe('text/csv');
    expect(XTDH_GRANTS_FILE_COLUMNS.join(',')).toBe(HEADER);
    expect(input.Body.split('\n')).toEqual([
      HEADER,
      'grant-1,alice,0xabcdef0000000000000000000000000000000001,1,' +
        '0x33fd426905f149f8376e227d0c9d3340aad17af1,INCLUDE,' +
        '9 10 18446744073709551615,12.5,2026-11-01T00:00:00.000Z,,' +
        `GRANTED,true,2026-10-30T12:30:00.000Z,1234.5,12.5,${ACTIVATED_ISO}`,
      'grant-2,,,1,0x33fd426905f149f8376e227d0c9d3340aad17af1,ALL,,3,' +
        '2026-11-01T00:00:00.000Z,2026-12-14T00:00:00.000Z,DISABLED,false,' +
        `2026-10-30T12:30:00.000Z,0,0,${ACTIVATED_ISO}`,
      ''
    ]);
  });

  it('selects the activation time as plain UTC text', async () => {
    const db = fakeDb();
    await write(db, fakeS3());
    expect(db.execute.mock.calls[0][0]).toContain(
      "date_format(last_updated_at, '%Y-%m-%d %H:%i:%s') as last_updated_at"
    );
  });

  it.each([
    ['plain UTC text', '2026-12-11 00:42:10', ACTIVATED_ISO],
    ['ISO text', '2026-12-11T00:42:10.000Z', ACTIVATED_ISO],
    ['a Date', new Date('2026-12-11T00:42:10.000Z'), ACTIVATED_ISO],
    ['other text, as it is', 'Fri Dec 11 2026', 'Fri Dec 11 2026']
  ])(
    'reads an activation time given as %s',
    async (_shape, activatedAt, cell) => {
      const s3 = fakeS3();
      const db = fakeDb({
        meta: [
          {
            active_slot: 'b',
            as_of_midnight_ms: FRI_MIDNIGHT,
            last_updated_at: activatedAt
          }
        ],
        grants: [ALL_GRANT]
      });
      await write(db, s3);
      expect(rowsOf(s3)[0].split(',').pop()).toBe(cell);
    }
  );

  it('writes the raw milliseconds of a time out of Date range', async () => {
    const s3 = fakeS3();
    const farEnd = '9007199254740991';
    await write(
      fakeDb({ grants: [{ ...ALL_GRANT, valid_to: farEnd }], tokens: [] }),
      s3
    );
    expect(rowsOf(s3)[0]).toContain(
      `,2026-11-01T00:00:00.000Z,${farEnd},DISABLED,`
    );
  });

  it.each([
    ['a comma', 'a,b', '"a,b"'],
    ['a quote', 'a"b', '"a""b"'],
    ['a line feed', 'a\nb', '"a\nb"'],
    ['a carriage return', 'a\rb', '"a\rb"']
  ])('quotes a cell with %s', async (_name, handle, cell) => {
    const s3 = fakeS3();
    await write(
      fakeDb({
        grants: [{ ...ALL_GRANT, grantor_handle: handle }],
        tokens: []
      }),
      s3
    );
    expect(putInput(s3).Body).toContain(`\ngrant-2,${cell},,1,`);
  });

  it('reads the grants xTDH from the active stats slot', async () => {
    const db = fakeDb();
    await write(db, fakeS3());
    const grantsSql = db.execute.mock.calls
      .map(([sql]) => sql as string)
      .find((sql) => sql.includes('from xtdh_grants g'));
    expect(grantsSql).toContain('xtdh_token_grant_stats_b');
    expect(grantsSql).not.toContain('xtdh_token_grant_stats_a');
  });

  it('writes the header row when there are no grants', async () => {
    const s3 = fakeS3();
    await write(fakeDb({ grants: [], tokens: [] }), s3);
    expect(putInput(s3).Body).toBe(`${HEADER}\n`);
  });

  it('writes on the last day, 14 December', async () => {
    const s3 = fakeS3();
    const db = fakeDb({
      meta: [
        {
          active_slot: 'a',
          as_of_midnight_ms: Date.UTC(2026, 11, 14),
          last_updated_at: ACTIVATED
        }
      ]
    });
    await write(db, s3, new Date('2026-12-14T01:00:00.000Z'));
    expect(putInput(s3).Key).toBe(
      'db-dumps/production/xtdh-grants-2026-12-14.csv'
    );
  });

  it('throws, and writes nothing, when the stats in force were activated on an earlier day', async () => {
    const db = fakeDb({
      meta: [
        {
          active_slot: 'b',
          as_of_midnight_ms: THU_MIDNIGHT,
          last_updated_at: ACTIVATED
        }
      ]
    });
    const s3 = fakeS3();
    await expect(write(db, s3)).rejects.toThrow(
      'xTDH grants file for 2026-12-11 not written: the xTDH stats in force were activated on 2026-12-10'
    );
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('throws, and writes nothing, without a stats row or with an unknown slot', async () => {
    for (const meta of [
      [],
      [
        {
          active_slot: 'c',
          as_of_midnight_ms: FRI_MIDNIGHT,
          last_updated_at: ACTIVATED
        }
      ]
    ]) {
      const s3 = fakeS3();
      await expect(write(fakeDb({ meta }), s3)).rejects.toThrow(
        'xTDH grants file for 2026-12-11 not written'
      );
      expect(s3.send).not.toHaveBeenCalled();
    }
  });

  it('throws, and reads nothing, without a bucket', async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const noBucket = writeXTdhGrantsFile({
      db,
      s3,
      bucket: undefined,
      nodeEnv: 'production',
      now: FRI_0100
    });
    await expect(noBucket).rejects.toThrow('the bucket or NODE_ENV is unset');
    expect(db.execute).not.toHaveBeenCalled();
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('does nothing before 11 or after 14 December', async () => {
    for (const now of [
      new Date('2026-12-10T23:59:59.999Z'),
      new Date('2026-12-15T00:00:00.000Z')
    ]) {
      const db = fakeDb();
      const s3 = fakeS3();
      await expect(write(db, s3, now)).resolves.toBeNull();
      expect(db.execute).not.toHaveBeenCalled();
      expect(s3.send).not.toHaveBeenCalled();
    }
  });

  it('writes with no HEAD and no condition', async () => {
    const s3 = fakeS3();
    await write(fakeDb(), s3);
    expect(s3.send).toHaveBeenCalledTimes(1);
    expect(s3.send.mock.calls[0][0]).toBeInstanceOf(PutObjectCommand);
    expect(putInput(s3)).not.toHaveProperty('IfNoneMatch');
  });
});

// An S3 error as the SDK throws it: a name and the HTTP status.
const s3Error = (status: number, name: string) =>
  Object.assign(new Error(name), {
    name,
    $metadata: { httpStatusCode: status }
  });

type S3Answer = 'ok' | ReturnType<typeof s3Error>;

// Answers the HEAD and the put as told. By default the file is missing
// (404) and the put succeeds.
function retryS3({
  head = s3Error(404, 'NotFound'),
  put = 'ok'
}: { head?: S3Answer; put?: S3Answer } = {}) {
  return {
    send: jest.fn(async (command: PutObjectCommand | HeadObjectCommand) => {
      const answer = command instanceof HeadObjectCommand ? head : put;
      if (answer !== 'ok') throw answer;
      return {};
    })
  };
}

const FRI_0300 = new Date('2026-12-11T03:00:00.000Z');
const FRI_KEY = 'db-dumps/production/xtdh-grants-2026-12-11.csv';
const ALREADY_OUT = { skipped: `${FRI_KEY} is already out` };

const retry = (
  db: { execute: jest.Mock },
  s3: ReturnType<typeof retryS3>,
  now = FRI_0300
) =>
  retryXTdhGrantsFile({
    db,
    s3,
    bucket: 'images-bucket',
    nodeEnv: 'production',
    now
  });

const sent = (s3: ReturnType<typeof retryS3>) =>
  s3.send.mock.calls.map(([command]) =>
    command instanceof HeadObjectCommand
      ? { head: command.input }
      : { put: command.input }
  );

describe('the xTDH grants file retry', () => {
  it.each([
    ['2026-12-10T23:59:59.999Z', false],
    ['2026-12-11T00:00:00.000Z', true],
    ['2026-12-14T23:59:59.999Z', true],
    ['2026-12-15T00:00:00.000Z', false]
  ])('counts %s as a file day: %s', (at, isDay) => {
    expect(isXTdhGrantsFileDay(new Date(at))).toBe(isDay);
  });

  it('writes the missing file with the daily body, only if it is still missing', async () => {
    const daily = fakeS3();
    await write(fakeDb(), daily);
    const db = fakeDb();
    const s3 = retryS3();
    await expect(retry(db, s3)).resolves.toEqual({ written: FRI_KEY });
    expect(sent(s3)).toEqual([
      { head: { Bucket: 'images-bucket', Key: FRI_KEY } },
      {
        put: {
          Bucket: 'images-bucket',
          Key: FRI_KEY,
          Body: putInput(daily).Body,
          ContentType: 'text/csv',
          IfNoneMatch: '*'
        }
      }
    ]);
  });

  it("goes on to the conditional write after a 403, which S3 gives for a missing key to a role that can't list the bucket", async () => {
    const s3 = retryS3({ head: s3Error(403, 'Forbidden') });
    await expect(retry(fakeDb(), s3)).resolves.toEqual({ written: FRI_KEY });
    expect(sent(s3)[1]).toMatchObject({ put: { IfNoneMatch: '*' } });
  });

  it('skips a file that is out, reading nothing more', async () => {
    const db = fakeDb();
    const s3 = retryS3({ head: 'ok' });
    await expect(retry(db, s3)).resolves.toEqual(ALREADY_OUT);
    expect(db.execute).not.toHaveBeenCalled();
    expect(s3.send).toHaveBeenCalledTimes(1);
  });

  it('skips when S3 refuses the conditional write with a 412, as the file came out after the HEAD', async () => {
    const s3 = retryS3({ put: s3Error(412, 'PreconditionFailed') });
    await expect(retry(fakeDb(), s3)).resolves.toEqual(ALREADY_OUT);
    expect(s3.send).toHaveBeenCalledTimes(2);
  });

  it("skips a file that is out when the role can't read it: a 403 on the HEAD, then a 412 on the write", async () => {
    const s3 = retryS3({
      head: s3Error(403, 'Forbidden'),
      put: s3Error(412, 'PreconditionFailed')
    });
    await expect(retry(fakeDb(), s3)).resolves.toEqual(ALREADY_OUT);
    expect(sent(s3)).toEqual([
      { head: expect.anything() },
      { put: expect.objectContaining({ IfNoneMatch: '*' }) }
    ]);
  });

  it("skips, and writes nothing, when the stats in force aren't today's", async () => {
    const s3 = retryS3();
    const db = fakeDb({
      meta: [
        {
          active_slot: 'b',
          as_of_midnight_ms: THU_MIDNIGHT,
          last_updated_at: ACTIVATED
        }
      ]
    });
    await expect(retry(db, s3)).resolves.toEqual({
      skipped:
        'xTDH grants file for 2026-12-11 not written: the xTDH stats in force were activated on 2026-12-10'
    });
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(s3.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the HEAD fails', 'head', 500, 'InternalError'],
    ['the put is denied', 'put', 403, 'AccessDenied'],
    ['the put fails', 'put', 500, 'InternalError'],
    // Another write of the key is under way, and it can still fail. The
    // Lambda's own retry then checks again.
    ['the put meets a 409', 'put', 409, 'ConditionalRequestConflict']
  ] as const)('throws when %s', async (_what, step, status, name) => {
    const error = s3Error(status, name);
    await expect(retry(fakeDb(), retryS3({ [step]: error }))).rejects.toBe(
      error
    );
  });

  it('throws, and writes nothing, without a stats row', async () => {
    const s3 = retryS3();
    await expect(retry(fakeDb({ meta: [] }), s3)).rejects.toThrow(
      'xtdh_stats_meta has no row'
    );
    expect(s3.send).toHaveBeenCalledTimes(1);
  });

  it('throws, and sends nothing, without NODE_ENV', async () => {
    const db = fakeDb();
    const s3 = retryS3();
    await expect(
      retryXTdhGrantsFile({
        db,
        s3,
        bucket: 'images-bucket',
        nodeEnv: undefined,
        now: FRI_0300
      })
    ).rejects.toThrow('the bucket or NODE_ENV is unset');
    expect(db.execute).not.toHaveBeenCalled();
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('does nothing before 11 or after 14 December', async () => {
    for (const now of [
      new Date('2026-12-10T23:59:59.999Z'),
      new Date('2026-12-15T00:00:00.000Z')
    ]) {
      const db = fakeDb();
      const s3 = retryS3();
      await expect(retry(db, s3, now)).resolves.toEqual({
        skipped: 'outside 11 to 14 December 2026'
      });
      expect(db.execute).not.toHaveBeenCalled();
      expect(s3.send).not.toHaveBeenCalled();
    }
  });
});
