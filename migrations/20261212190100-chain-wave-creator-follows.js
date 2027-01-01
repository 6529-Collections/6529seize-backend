'use strict';

/**
 * Gives each wave whose id the subscriptions column couldn't hold its
 * creator's follow, the one 6529.io gives a wave's creator. While
 * `identity_subscriptions.target_id` held 50 characters, the chain mirror
 * left that follow out for a wave made on the 6529 Network (66-character id).
 * It also sets each such wave's follower count to match, as 6529.io does
 * beside every follow it writes.
 *
 * db-migrate runs this once, after the schema sync, in the `full` run whose
 * first step widened the column (20261212190000-widen-wave-id-columns.js).
 * It refuses to run while the column holds fewer than 100 characters, so no
 * id is ever cut, and it has no IGNORE, so MySQL refuses anything that
 * doesn't fit. It adds a row only where the creator has none, and only for
 * waves that aren't direct messages.
 */
const TARGET_LENGTH = 100;

const CREATOR_FOLLOWS =
  'INSERT INTO identity_subscriptions ' +
  '(subscriber_id, target_id, target_type, target_action, wave_id, ' +
  'subscribed_to_all_drops) ' +
  "SELECT w.created_by, w.id, 'WAVE', 'DROP_CREATED', w.id, 0 " +
  'FROM waves w ' +
  'WHERE CHAR_LENGTH(w.id) > 50 ' +
  // subscriber_id holds 50, as for every follow 6529.io writes.
  'AND CHAR_LENGTH(w.created_by) <= 50 ' +
  'AND COALESCE(w.is_direct_message, 0) = 0 ' +
  'AND NOT EXISTS (' +
  'SELECT 1 FROM identity_subscriptions s ' +
  'WHERE s.subscriber_id = w.created_by AND s.target_id = w.id ' +
  "AND s.target_type = 'WAVE' AND s.target_action = 'DROP_CREATED')";

// The follower count 6529.io keeps beside each follow
// (identitySubscriptionsDb.addIdentitySubscription), recounted for every
// wave with a long id, as resyncWaveSubscriptionsMetrics counts it. A wave
// with no follow gets 0: leaving one it didn't follow still lowered its
// count. It reads wave_metrics, one row per wave, and finds each wave's
// follows by the target id index, so it never reads all the follows.
const CREATOR_FOLLOW_COUNTS =
  'UPDATE wave_metrics m ' +
  'SET m.subscribers_count = (' +
  'SELECT COUNT(DISTINCT s.subscriber_id) FROM identity_subscriptions s ' +
  "WHERE s.target_id = m.wave_id AND s.target_type = 'WAVE' " +
  "AND s.target_action = 'DROP_CREATED') " +
  'WHERE CHAR_LENGTH(m.wave_id) > 50';

async function targetIdLength(db) {
  const rows = await db.runSql(
    'SELECT CHARACTER_MAXIMUM_LENGTH AS max_length ' +
      'FROM information_schema.columns ' +
      "WHERE table_schema = DATABASE() AND table_name = 'identity_subscriptions' " +
      "AND column_name = 'target_id'"
  );
  return rows[0] ? Number(rows[0].max_length) : null;
}

async function addChainWaveCreatorFollows(db) {
  const length = await targetIdLength(db);
  // On a database with no subscriptions table there is nothing to add to.
  if (length === null) return;
  if (length < TARGET_LENGTH) {
    throw new Error(
      `identity_subscriptions.target_id holds ${length} characters, not ${TARGET_LENGTH}: widen it first`
    );
  }
  await db.runSql(CREATOR_FOLLOWS);
  await db.runSql(CREATOR_FOLLOW_COUNTS);
}

exports.CREATOR_FOLLOWS = CREATOR_FOLLOWS;
exports.CREATOR_FOLLOW_COUNTS = CREATOR_FOLLOW_COUNTS;
exports.addChainWaveCreatorFollows = addChainWaveCreatorFollows;
exports.up = function (db) {
  return addChainWaveCreatorFollows(db);
};

// A creator may have left their wave since; removing follows here could
// remove one they chose. Nothing is undone.
exports.down = async function () {};

exports._meta = { version: 1 };
