import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT } from '@/attachments/attachments-processing-claim';
import { DEFAULT_DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT } from '@/drops/drop-media-sanitizer.service';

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
/** Workers that read their queue's retry limit, with their code default. */
const WORKER_MAX_RECEIVE_COUNTS: Record<
  string,
  { env: string; codeDefault: number }
> = {
  dropMediaSanitizer: {
    env: 'DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT',
    codeDefault: DEFAULT_DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT
  },
  attachmentsProcessor: {
    env: 'ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT',
    codeDefault: DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT
  }
};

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

  const worker = WORKER_MAX_RECEIVE_COUNTS[service];
  if (worker) {
    it('gives the worker the same retry limit as the queue and its code default', () => {
      const [queueName] = event.arn['Fn::GetAtt'];
      const queueLimit = resolveSelf(
        config,
        config.resources.Resources[queueName].Properties.RedrivePolicy
          .maxReceiveCount
      );
      expect(resolveSelf(config, fn.environment[worker.env])).toBe(queueLimit);
      expect(queueLimit).toBe(worker.codeDefault);
    });
  }
});
