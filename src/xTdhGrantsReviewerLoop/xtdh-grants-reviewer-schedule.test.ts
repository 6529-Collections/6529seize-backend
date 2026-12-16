import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

const config = parseDocument(
  readFileSync(join(__dirname, 'serverless.yaml'), 'utf8'),
  { logLevel: 'silent' }
).toJS();

it('has no schedule now that xTDH is retired', () => {
  expect(config.functions.xTdhGrantsReviewerLoop.events).toBeUndefined();
});
