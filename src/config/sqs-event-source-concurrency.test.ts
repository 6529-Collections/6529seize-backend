import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const sourceRoot = join(__dirname, '..');

function readServerlessYaml(service: string): any {
  return parse(
    readFileSync(join(sourceRoot, service, 'serverless.yaml'), 'utf8'),
    {
      customTags: ['Sub', 'GetAtt', 'Ref'].map((name) => ({
        tag: `!${name}`,
        resolve: (value: string) => value
      })),
      logLevel: 'silent'
    }
  );
}

function resolveSelf(config: any, value: unknown): unknown {
  const reference =
    typeof value === 'string' ? /^\$\{self:([^}]+)\}$/.exec(value) : null;
  if (!reference) return value;
  return reference[1]
    .split('.')
    .reduce(
      (node: any, key) => (node === undefined ? node : node[key]),
      config
    );
}

/**
 * The SQS event source polls with its own concurrency. Matching it to the
 * reserved concurrency keeps Lambda from receiving messages it would only
 * throttle back to the queue, burning their receive counts.
 */
describe.each([
  'dropMediaSanitizer',
  's3Uploader',
  'attachmentsProcessor',
  'attachmentsOrchestrator',
  'nftLinkMediaPreviewLoop'
])('%s SQS event source', (service) => {
  const config = readServerlessYaml(service);
  const fn = config.functions[service];
  const event = fn.events.find((candidate: any) => candidate.sqs).sqs;

  it('polls with no more concurrency than the function reserves', () => {
    expect(event.maximumConcurrency).toBe(
      `\${self:functions.${service}.reservedConcurrency}`
    );
    expect(resolveSelf(config, event.maximumConcurrency)).toBe(
      fn.reservedConcurrency
    );
    // AWS rejects a maximum concurrency below 2.
    expect(fn.reservedConcurrency).toBeGreaterThanOrEqual(2);
  });

  it('keeps at least three deliveries before the dead-letter queue', () => {
    const [queueName] = event.arn['Fn::GetAtt'];
    const redrive =
      config.resources.Resources[queueName].Properties.RedrivePolicy;
    expect(
      Number(resolveSelf(config, redrive.maxReceiveCount))
    ).toBeGreaterThanOrEqual(3);
  });
});
