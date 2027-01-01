'use strict';

const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

const fromOffline = createRequire(require.resolve('serverless-offline'));
const { scheduleJob } = fromOffline('node-schedule');

function unexpectedInvocation() {
  assert.fail('An offline schedule executed during the compatibility check');
}

function checkNext(rule, tz, start, expected) {
  const job = scheduleJob(
    { rule, tz, start: new Date(start) },
    unexpectedInvocation
  );
  assert.ok(job, rule);
  try {
    assert.equal(job.nextInvocation().toISOString(), expected);
  } finally {
    job.cancel();
  }
  assert.equal(job.nextInvocation(), null);
}

// These are the cron and rate forms passed by Serverless Offline after it
// removes the final year or converts a rate to a five-field expression.
const start = '2090-01-01T00:00:01Z';
checkNext('1 0 * * ?', 'UTC', start, '2090-01-01T00:01:00.000Z');
checkNext('30 0 * * ?', 'UTC', start, '2090-01-01T00:30:00.000Z');
checkNext('0 1 * * ?', 'UTC', start, '2090-01-01T01:00:00.000Z');
checkNext('1 2 * * ?', 'UTC', start, '2090-01-01T02:01:00.000Z');
checkNext('*/10 * * * *', 'UTC', start, '2090-01-01T00:10:00.000Z');
checkNext('30 8 * * *', 'America/New_York', start, '2090-01-01T13:30:00.000Z');
checkNext(
  '30 8 * * *',
  'America/New_York',
  '2090-07-01T00:00:01Z',
  '2090-07-01T12:30:00.000Z'
);
assert.equal(scheduleJob('not a schedule', unexpectedInvocation), null);
