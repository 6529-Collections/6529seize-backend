import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  DEFAULT_DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT,
  DROP_MEDIA_SANITIZER_TIMEOUT_MS,
  PRIOR_ATTEMPT_CLAIM_MS
} from '@/drops/drop-media-sanitizer.service';
import { Time } from '@/time';

describe('drop media sanitizer deployment', () => {
  const config = parse(
    readFileSync(join(__dirname, 'serverless.yaml'), 'utf8'),
    {
      customTags: [
        { tag: '!Sub', resolve: (value: string) => value },
        { tag: '!GetAtt', resolve: (value: string) => value }
      ]
    }
  );
  const fn = config.functions.dropMediaSanitizer;
  const queue = config.resources.Resources.DropMediaSanitizerQueue.Properties;

  it('passes the queue retry limit to the worker from one value', () => {
    expect(config.custom.maxReceiveCount).toBe(
      DEFAULT_DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT
    );
    expect(queue.RedrivePolicy.maxReceiveCount).toBe(
      '${self:custom.maxReceiveCount}'
    );
    expect(fn.environment.DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT).toBe(
      '${self:custom.maxReceiveCount}'
    );
    expect(config.custom.maxReceiveCount).toBeGreaterThanOrEqual(3);
  });

  it('keeps the timeout the abandoned-claim check relies on', () => {
    expect(config.provider.timeout * 1000).toBe(
      DROP_MEDIA_SANITIZER_TIMEOUT_MS
    );
    expect(queue.VisibilityTimeout).toBeGreaterThan(config.provider.timeout);
  });

  it('keeps at most one warm instance per stage, within the reserved limit', () => {
    expect(fn.provisionedConcurrency).toBe(
      '${self:custom.provisionedConcurrency.${opt:stage, self:provider.stage}, 0}'
    );
    expect(
      Object.keys(config.custom.provisionedConcurrency).sort((a, b) =>
        a.localeCompare(b)
      )
    ).toEqual(['prod', 'staging']);
    for (const instances of Object.values<number>(
      config.custom.provisionedConcurrency
    )) {
      expect([0, 1]).toContain(instances);
      expect(instances).toBeLessThan(fn.reservedConcurrency);
    }
  });

  it('keeps the resource limits the decode budgets were measured for', () => {
    expect(config.provider.memorySize).toBe(2048);
    // At least the temp space the image budgets assume; chat video
    // sanitizing may raise it for a source plus its stripped copy.
    expect(fn.ephemeralStorageSize).toBeGreaterThanOrEqual(1024);
    expect(fn.reservedConcurrency).toBe(2);
    expect(fn.events).toEqual([
      {
        sqs: {
          arn: { 'Fn::GetAtt': ['DropMediaSanitizerQueue', 'Arn'] },
          batchSize: 1,
          maximumConcurrency:
            '${self:functions.dropMediaSanitizer.reservedConcurrency}',
          functionResponseType: 'ReportBatchItemFailures'
        }
      }
    ]);
    expect(queue.VisibilityTimeout).toBe(930);
  });

  it('redelivers only after the earlier delivery claim is abandoned', () => {
    // A redelivery comes at least the visibility timeout after the earlier
    // delivery started, so that delivery's claim has passed the abandoned
    // threshold unless writing it took longer than this margin; the last
    // delivery waits out up to LAST_DELIVERY_CLAIM_WAIT_MS more.
    expect(queue.VisibilityTimeout * 1000).toBeGreaterThanOrEqual(
      PRIOR_ATTEMPT_CLAIM_MS + Time.seconds(20).toMillis()
    );
  });
});
