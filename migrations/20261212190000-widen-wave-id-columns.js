'use strict';

const { setTimeout: wait } = require('node:timers/promises');

/**
 * Widens the columns that hold the id of a wave a drop is posted in, a wave
 * a person joins or a drop they follow. A wave or drop made on the 6529
 * Network has a 66-character id; the columns held 50.
 *
 * dbMigrationsLoop runs this before the schema sync in a full run, so the
 * sync finds the width the entities declare and changes nothing here.
 * db-migrate runs it again after the sync, and then it changes nothing.
 *
 * Going from 50 to 100 characters takes the length prefix from one byte to
 * two, so MySQL copies the table: ALGORITHM=COPY, LOCK=SHARED. Reads go on;
 * writes to the table wait until the copy ends. A statement MySQL refuses
 * changes nothing, and the run stops before the sync.
 */
const COLUMNS = [
  { table: 'identity_subscriptions', column: 'target_id', length: 100 },
  { table: 'activity_events', column: 'target_id', length: 100 }
];
const RETRY_DELAYS_MS = [2000, 5000];
const NAME = /^[A-Za-z0-9_]+$/u;

async function currentColumn(db, { table, column }) {
  const rows = await db.runSql(
    'SELECT DATA_TYPE AS data_type, CHARACTER_MAXIMUM_LENGTH AS max_length, ' +
      'CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation_name, ' +
      'IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default, ' +
      'COLUMN_COMMENT AS column_comment ' +
      'FROM information_schema.columns ' +
      'WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column]
  );
  return rows[0] ?? null;
}

/**
 * The statement that widens one column, keeping its character set,
 * collation and NOT NULL as they are. MODIFY COLUMN without them would give
 * the column the table's defaults, so they are named.
 */
function wideningStatement({ table, column, length }, current) {
  if (
    current.data_type !== 'varchar' ||
    current.is_nullable !== 'NO' ||
    current.column_default !== null ||
    (current.column_comment ?? '') !== '' ||
    !NAME.test(current.charset ?? '') ||
    !NAME.test(current.collation_name ?? '')
  ) {
    throw new Error(`Unexpected column definition for ${table}.${column}`);
  }
  return (
    `ALTER TABLE ${table} MODIFY COLUMN ${column} VARCHAR(${length}) ` +
    `CHARACTER SET ${current.charset} COLLATE ${current.collation_name} ` +
    'NOT NULL, ALGORITHM=COPY, LOCK=SHARED'
  );
}

async function runWithRetries(db, statement, sleep) {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      await db.runSql(statement);
      return;
    } catch (error) {
      const cause = error.driverError ?? error;
      if (cause.code !== 'ER_LOCK_WAIT_TIMEOUT') throw error;
      await sleep(delay);
    }
  }
  // The final attempt passes its error to the schema runner.
  await db.runSql(statement);
}

async function widenWaveIdColumns(db, sleep = wait) {
  const statements = [];
  for (const target of COLUMNS) {
    const current = await currentColumn(db, target);
    // On a fresh database, the schema sync creates the table at full width.
    if (current === null) continue;
    if (Number(current.max_length) >= target.length) continue;
    statements.push(wideningStatement(target, current));
  }
  if (!statements.length) return;

  const [settings] = await db.runSql(
    'SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout'
  );
  const previousTimeout = Number(settings.lock_wait_timeout);
  if (
    !Number.isInteger(previousTimeout) ||
    previousTimeout < 1 ||
    previousTimeout > 31536000
  ) {
    throw new Error('Invalid session metadata lock timeout');
  }
  // Waits for a table's metadata lock for at most 3 seconds a try, so a
  // long transaction holding it doesn't queue every write behind the ALTER.
  await db.runSql('SET SESSION lock_wait_timeout = 3');
  try {
    // The smaller table first, one at a time.
    for (const statement of statements) {
      await runWithRetries(db, statement, sleep);
    }
  } finally {
    await db.runSql('SET SESSION lock_wait_timeout = ?', [previousTimeout]);
  }
}

exports.WAVE_ID_COLUMNS = COLUMNS;
exports.widenWaveIdColumns = widenWaveIdColumns;
exports.up = function (db) {
  return widenWaveIdColumns(db);
};

// Narrowing would delete the rows that name a wave or drop made on the 6529
// Network, so it is never done here. It takes its own change, and only while
// no stored id is longer than 50.
exports.down = async function () {};

exports._meta = { version: 1 };
