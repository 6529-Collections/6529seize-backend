import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  ATTACHMENTS_PROCESSOR_TIMEOUT_MS,
  DEFAULT_ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT
} from '@/attachments/attachments-processing-claim';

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
  });
});
