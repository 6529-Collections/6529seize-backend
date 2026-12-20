// One bounded outcome for a decision page. No request, identity, key, amount,
// exception or stamp belongs here. This never changes a response or a grant.
const outcomes = [
  'disabled',
  'competition',
  'entries',
  'candidate',
  'network',
  'wave',
  'head',
  'identity',
  'mapping',
  'entry',
  'author',
  'ranking',
  'score',
  'configuration',
  'presentation',
  'decision_policy',
  'wave_policy',
  'policy_deadline',
  'ballots',
  'profiles',
  'height',
  'sum',
  'checkpoint',
  'index',
  'index_reread',
  'index_cursor',
  'index_distance',
  'sparse_sources',
  'mirror',
  'directory',
  'authors',
  'sources',
  'window',
  'weights',
  'principals',
  'anchor',
  'totals',
  'history',
  'page',
  'boundary',
  'identity_end',
  'branch',
  'deadline',
  'completed'
] as const;
type Outcome = (typeof outcomes)[number];

export class DecisionDisplayObservation {
  stage: Outcome = 'disabled';

  finish() {
    if (!process.env.AWS_LAMBDA_FUNCTION_NAME) return;
    try {
      // Like the Lambda request metric, write a standalone JSON line. The
      // normal request logger would append the JWT subject and request ID.
      if (outcomes.includes(this.stage))
        process.stdout.write(
          JSON.stringify({ DecisionVoteRead: this.stage }) + '\n'
        );
    } catch {
      // A telemetry failure must never replace the selected result.
    }
  }
}
