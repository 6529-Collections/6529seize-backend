import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  DEFAULT_DROP_MEDIA_SANITIZER_MAX_RECEIVE_COUNT,
  DROP_MEDIA_SANITIZER_TIMEOUT_MS
} from '@/drops/drop-media-sanitizer.service';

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
});
