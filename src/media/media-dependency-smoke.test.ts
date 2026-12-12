import type { Callback, Context } from 'aws-lambda';
import { withMediaDependencySmoke } from '@/media/media-dependency-smoke';

const context = {} as Context;
const callback: Callback = () => undefined;

it('executes bounded native operations without invoking business processing', async () => {
  const business = jest.fn();
  const result = await withMediaDependencySmoke(business)(
    { operator_action: 'verify_media_dependencies_v1' },
    context,
    callback
  );
  expect(result).toMatchObject({
    status: 'ok',
    sharp: '0.35.5',
    vips: '8.18.7',
    heif: '1.23.5'
  });
  expect(business).not.toHaveBeenCalled();
});

it.each([
  { Records: [] },
  {},
  {
    queryStringParameters: { operator_action: 'verify_media_dependencies_v1' }
  },
  {
    version: '1.0',
    httpMethod: 'POST',
    path: '/mediaResizerLoop',
    requestContext: { requestId: 'synthetic-http-proxy' },
    body: '{"operator_action":"verify_media_dependencies_v1"}',
    isBase64Encoded: false
  },
  { operator_action: 'verify_media_dependencies_v1', Records: [] }
])(
  'passes normal events and HTTP parameters through unchanged',
  async (event) => {
    const business = jest.fn().mockResolvedValue('business-result');
    expect(
      await withMediaDependencySmoke(business)(event, context, callback)
    ).toBe('business-result');
    expect(business).toHaveBeenCalledWith(event, context);
  }
);

it('preserves SQS partial-batch responses without changing their contents', async () => {
  const response = { batchItemFailures: [{ itemIdentifier: 'retry-fixture' }] };
  const business = jest.fn().mockResolvedValue(response);
  expect(
    await withMediaDependencySmoke(business)({ Records: [] }, context, callback)
  ).toBe(response);
});

it('exposes no callback parameter for the Node.js 24 runtime', () => {
  // nodejs24.x fails every invocation of a handler declaring 3+ parameters.
  expect(withMediaDependencySmoke(jest.fn()).length).toBeLessThan(3);
});
