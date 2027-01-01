import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import * as dbTables from '@/constants/db-tables';
import { DB_DUMPS_DAILY_TABLES } from './db-dumps-daily-tables';
import {
  writeXTdhGrantsFile,
  XTDH_GRANTS_FILE_COLUMNS
} from './xtdh-grants-file';

// D146: daily dumps must never carry DM or other private content. Adding a
// table here is a deliberate, reviewed change to this list and this test.
const ALLOWED = ['transactions', 'delegations', 'consolidations'];

// The xTDH grants file, written in the days up to the end of xTDH, was
// reviewed under the same rule. Its grant columns are public through
// GET /xtdh/grants, where xtdh_total is a grant's total_granted. A grant's
// token list, GET /xtdh/grants/{id}/tokens, shows only the declared tokens
// in the indexed ownership history, and the file writes the whole declared
// set. xtdh_rate_daily is public per token as
// ApiXTdhContribution.xtdh_rate, and the file sums it per grant.
// xtdh_stats_activated_at, when the stats rebuild was activated, is in no
// API. Those other tokens and these two columns are published under the
// decision to publish the grants file at a fixed public link, next to the
// table dumps. A new import, query, table name or column needs a new
// review, so it fails here. The retry writes the same file with the same
// queries. HeadObjectCommand only asks whether the file is out.

const INDEX_IMPORTS = [
  "'../logging' { Logger }",
  "'../secrets' { doInDbContext }",
  "'../sentry.context' * as sentryContext",
  "'../sql-executor' { sqlExecutor }",
  "'./db-dumps-daily-tables' { DB_DUMPS_DAILY_TABLES }",
  "'./xtdh-grants-file' { isXTdhGrantsFileDay, retryXTdhGrantsFile, writeXTdhGrantsFile }",
  "'@/constants' { NFTDELEGATION_BLOCKS_TABLE }",
  "'@aws-sdk/client-s3' { PutObjectCommand, S3Client }",
  "'aws-lambda' type { Context }",
  "'json-2-csv' { json2csv }",
  // The chain export jobs, loaded only for an event naming a job.
  "import('./identity-export.handler')",
  "import('./profile-site-export.handler')",
  "import('./waves-export.handler')"
];
const INDEX_QUERIES = [
  'SELECT * FROM ${NFTDELEGATION_BLOCKS_TABLE} ORDER BY block DESC LIMIT 1',
  'SELECT * FROM ${tableName}'
];
// A table's name as a word in a string: 'aws.events', the schedule's event
// source.
const INDEX_TABLE_NAMES = ['events'];

const XTDH_GRANTS_FILE_IMPORTS = [
  "'@/constants' { IDENTITIES_TABLE, XTDH_GRANT_TOKENS_TABLE, XTDH_GRANTS_TABLE, XTDH_STATS_META_TABLE, XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX }",
  "'@/entities/IXTdhGrant' { XTdhGrantTokenMode }",
  "'@aws-sdk/client-s3' { HeadObjectCommand, PutObjectCommand }"
];
// Every query, with each select column under the alias the file reads.
const XTDH_GRANTS_FILE_QUERIES = [
  [
    'select active_slot,',
    'as_of_midnight_ms,',
    "date_format(last_updated_at, '%Y-%m-%d %H:%i:%s') as last_updated_at",
    'from ${XTDH_STATS_META_TABLE}',
    'where id = 1'
  ],
  [
    'select g.id as grant_id,',
    'i.handle as grantor_handle,',
    'i.primary_address as grantor_primary_wallet,',
    'g.target_chain,',
    'g.target_contract,',
    'g.token_mode,',
    'g.tokenset_id,',
    'g.rate,',
    'g.valid_from,',
    'g.valid_to,',
    'g.status,',
    'g.is_irrevocable,',
    'g.created_at,',
    's.xtdh_total,',
    's.xtdh_rate_daily',
    'from ${XTDH_GRANTS_TABLE} g',
    'left join ${IDENTITIES_TABLE} i on i.profile_id = g.grantor_id',
    'left join (',
    'select grant_id,',
    'sum(xtdh_total) as xtdh_total,',
    'sum(xtdh_rate_daily) as xtdh_rate_daily',
    'from ${XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX}${stats.slot}',
    'group by grant_id',
    ') s on s.grant_id = g.id',
    'order by g.created_at, g.id'
  ],
  [
    'select t.tokenset_id, cast(t.token_id as char) as token_id',
    'from ${XTDH_GRANT_TOKENS_TABLE} t',
    'where t.tokenset_id in (',
    'select g.tokenset_id from ${XTDH_GRANTS_TABLE} g',
    'where g.token_mode = :include and g.tokenset_id is not null',
    ')'
  ]
].map((lines) => lines.join(' '));

const XTDH_GRANTS_FILE_REVIEWED_COLUMNS = [
  'grant_id',
  'grantor_handle',
  'grantor_primary_wallet',
  'target_chain',
  'target_contract',
  'token_mode',
  'token_ids',
  'rate',
  'valid_from',
  'valid_to',
  'status',
  'is_irrevocable',
  'created_at',
  'xtdh_total',
  'xtdh_rate_daily',
  'xtdh_stats_activated_at'
];

interface Review {
  readonly imports: string[];
  readonly queries: string[];
  readonly tableNames: string[];
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

// A string that runs SQL, whatever the statement or how it joins.
const SQL = /\b(?:select|insert|update|delete|replace|call|from|join)\b/i;

// Every table name in @/constants/db-tables. A table prefix ends in "_". A
// table named only in its @Entity isn't here.
const TABLE_NAMES = Object.keys(dbTables)
  .map((key) => (dbTables as unknown as Record<string, unknown>)[key])
  .filter((value): value is string => typeof value === 'string');

const namesTable = (text: string, name: string): boolean =>
  new RegExp(
    `(?:^|[^a-z0-9_])${name}${name.endsWith('_') ? '' : '(?:$|[^a-z0-9_])'}`,
    'i'
  ).test(text);

/**
 * What a module imports, every query it can run and every table it names
 * outright. Imports are static, dynamic and require() alike, each with what
 * it brings in. Queries are its strings and templates that read as SQL,
 * with each interpolation kept as written, so a comma join, a
 * straight_join or a swapped select column changes them. Table names are
 * found in every string but the import paths, with interpolations left
 * out.
 */
function review(file: string, text: string): Review {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const strings: string[] = [];
  const paths = new Set<ts.Node>();
  const pathOf = (node: ts.Node | undefined): string => {
    if (!node || !ts.isStringLiteralLike(node)) {
      return '<computed>';
    }
    paths.add(node);
    return `'${node.text}'`;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
        ? ` ${oneLine(node.importClause.getText(source))}`
        : '';
      imports.push(`${pathOf(node.moduleSpecifier)}${clause}`);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      imports.push(`export from ${pathOf(node.moduleSpecifier)}`);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      imports.push(`require(${pathOf(node.moduleReference.expression)})`);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        imports.push(`import(${pathOf(node.arguments[0])})`);
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require'
      ) {
        imports.push(`require(${pathOf(node.arguments[0])})`);
      }
    }
    if (paths.has(node)) {
      // An import path, reviewed with the imports.
    } else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node)
    ) {
      strings.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      strings.push(
        node.head.text +
          node.templateSpans
            .map(
              (span) =>
                `\${${span.expression.getText(source)}}${span.literal.text}`
            )
            .join('')
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const outright = strings.map((text) => text.replace(/\$\{[^}]*\}/g, ' '));
  return {
    imports: imports.sort((a, b) => a.localeCompare(b)),
    queries: strings.filter((_text, i) => SQL.test(outright[i])).map(oneLine),
    tableNames: TABLE_NAMES.filter((name) =>
      outright.some((text) => namesTable(text, name))
    )
  };
}

const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');

describe('dbDumpsDaily tables', () => {
  it('dumps only the reviewed public chain tables', () => {
    expect(
      [...DB_DUMPS_DAILY_TABLES].sort((a, b) => a.localeCompare(b))
    ).toEqual([...ALLOWED].sort((a, b) => a.localeCompare(b)));
  });

  it('dumps no table through any other path', () => {
    expect(review('index.ts', read('index.ts'))).toEqual({
      imports: [...INDEX_IMPORTS].sort((a, b) => a.localeCompare(b)),
      queries: INDEX_QUERIES,
      tableNames: INDEX_TABLE_NAMES
    });
    expect(review('xtdh-grants-file.ts', read('xtdh-grants-file.ts'))).toEqual({
      imports: XTDH_GRANTS_FILE_IMPORTS,
      queries: XTDH_GRANTS_FILE_QUERIES,
      tableNames: []
    });
  });

  it('writes only the reviewed xTDH grants file columns', () => {
    expect([...XTDH_GRANTS_FILE_COLUMNS]).toEqual(
      XTDH_GRANTS_FILE_REVIEWED_COLUMNS
    );
  });

  it('fills each column from its own select column', async () => {
    // One grant whose select columns all hold different values.
    const grant = {
      grant_id: 'grant-id',
      grantor_handle: 'grantor-handle',
      grantor_primary_wallet: '0xPRIMARY',
      target_chain: 'target-chain',
      target_contract: '0xCONTRACT',
      token_mode: 'INCLUDE',
      tokenset_id: 'tokenset-id',
      rate: 8,
      valid_from: 9000,
      valid_to: 10000,
      status: 'status',
      is_irrevocable: 1,
      created_at: 11000,
      xtdh_total: 12,
      xtdh_rate_daily: 13
    };
    const meta = {
      active_slot: 'a',
      as_of_midnight_ms: Date.UTC(2026, 11, 11),
      last_updated_at: '2026-12-11 00:42:10'
    };
    const tokens = [{ tokenset_id: 'tokenset-id', token_id: '7' }];
    const db = {
      execute: jest.fn(async (sql: string) => {
        if (sql.includes(dbTables.XTDH_STATS_META_TABLE)) return [meta];
        if (sql.includes(dbTables.XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX)) {
          return [grant];
        }
        return tokens;
      })
    } as { execute: jest.Mock };
    const send = jest.fn(async (_command: unknown) => ({}));
    await writeXTdhGrantsFile({
      db,
      s3: { send },
      bucket: 'images-bucket',
      nodeEnv: 'production',
      now: new Date('2026-12-11T01:00:00.000Z')
    });
    const body = (send.mock.calls[0][0] as { input: { Body: string } }).input
      .Body;
    const [header, row] = body.split('\n');
    const cells = row.split(',');
    expect(header.split(',').map((column, i) => [column, cells[i]])).toEqual([
      ['grant_id', 'grant-id'],
      ['grantor_handle', 'grantor-handle'],
      ['grantor_primary_wallet', '0xprimary'],
      ['target_chain', 'target-chain'],
      ['target_contract', '0xcontract'],
      ['token_mode', 'INCLUDE'],
      ['token_ids', '7'],
      ['rate', '8'],
      ['valid_from', '1970-01-01T00:00:09.000Z'],
      ['valid_to', '1970-01-01T00:00:10.000Z'],
      ['status', 'status'],
      ['is_irrevocable', 'true'],
      ['created_at', '1970-01-01T00:00:11.000Z'],
      ['xtdh_total', '12'],
      ['xtdh_rate_daily', '13'],
      ['xtdh_stats_activated_at', '2026-12-11T00:42:10.000Z']
    ]);
  });

  describe('catches each way the grants file could read or publish more', () => {
    const file = read('xtdh-grants-file.ts');
    const replace = (from: string, to: string): string => {
      expect(file.split(from)).toHaveLength(2);
      return file.replace(from, () => to);
    };
    it.each([
      [
        'a comma join',
        () =>
          replace(
            'left join ${IDENTITIES_TABLE} i',
            ', ${PROFILES_TABLE} p left join ${IDENTITIES_TABLE} i'
          )
      ],
      [
        'a straight_join',
        () =>
          replace(
            'left join ${IDENTITIES_TABLE} i',
            'straight_join ${PROFILES_TABLE} i'
          )
      ],
      [
        'a table named in a query',
        () => `${file}\nconst more = 'select handle from profiles';\n`
      ],
      [
        'a table named in any string',
        () => `${file}\nconst more = ['profiles'];\n`
      ],
      [
        'a ../ import',
        () => `import { more } from '../profiles/profiles.db';\n${file}`
      ],
      [
        'an @/ import',
        () => `import { more } from '@/profiles/profiles.db';\n${file}`
      ],
      [
        'another name from an imported module',
        () =>
          replace(
            '  IDENTITIES_TABLE,\n',
            '  IDENTITIES_TABLE,\n  PROFILES_TABLE,\n'
          )
      ],
      [
        'a dynamic import',
        () => `${file}\nconst more = () => import('../profiles/profiles.db');\n`
      ],
      [
        'a require',
        () => `${file}\nconst more = require('../profiles/profiles.db');\n`
      ],
      [
        'a swapped select column',
        () =>
          replace(
            'g.valid_from,\n            g.valid_to,',
            'g.valid_to as valid_from,\n            g.valid_from as valid_to,'
          )
      ]
    ])('%s', (_way, mutate) => {
      expect(review('xtdh-grants-file.ts', mutate())).not.toEqual(
        review('xtdh-grants-file.ts', file)
      );
    });
  });
});
