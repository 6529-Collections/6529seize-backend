import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  ABANDONED_PROCESSING_CLAIM_MS,
  ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS,
  ATTACHMENTS_PROCESSOR_TIMEOUT_MS,
  DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT
} from '@/attachments/attachments-processing-claim';
import { Time } from '@/time';

describe('attachments processor deployment', () => {
  const config = parse(
    readFileSync(join(__dirname, 'serverless.yaml'), 'utf8'),
    {
      customTags: [
        { tag: '!Sub', resolve: (value: string) => value },
        { tag: '!GetAtt', resolve: (value: string) => value }
      ]
    }
  );
  const fn = config.functions.attachmentsProcessor;
  const queue =
    config.resources.Resources.AttachmentsProcessingQueue.Properties;

  it('passes the queue retry limit to the processor from one value', () => {
    expect(config.custom.maxReceiveCount).toBe(
      DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT
    );
    expect(queue.RedrivePolicy.maxReceiveCount).toBe(
      '${self:custom.maxReceiveCount}'
    );
    expect(fn.environment.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT).toBe(
      '${self:custom.maxReceiveCount}'
    );
    expect(config.custom.maxReceiveCount).toBeGreaterThanOrEqual(3);
  });

  it('keeps the timeout the abandoned-claim check relies on', () => {
    expect(config.provider.timeout * 1000).toBe(
      ATTACHMENTS_PROCESSOR_TIMEOUT_MS
    );
    expect(queue.VisibilityTimeout).toBeGreaterThan(config.provider.timeout);
    // The orchestrator's orphaned-claim sweep counts on this visibility.
    expect(queue.VisibilityTimeout * 1000).toBe(
      ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS
    );
  });

  it('redelivers only after the earlier delivery claim is abandoned', () => {
    // A redelivery comes at least the visibility timeout after the earlier
    // delivery started, so that delivery's claim has passed the abandoned
    // threshold unless writing it took longer than this margin; the last
    // delivery waits out up to LAST_DELIVERY_CLAIM_WAIT_MS more.
    expect(queue.VisibilityTimeout * 1000).toBeGreaterThanOrEqual(
      ABANDONED_PROCESSING_CLAIM_MS + Time.seconds(20).toMillis()
    );
  });
});
