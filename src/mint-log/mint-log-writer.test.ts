import { recordLog as sharedWriter } from '@/signed-records/record-log/record-log';
import { recordLog } from '@/signed-records/record-log/record-log-writer';
import { recordLogPort } from './mint-log-signed-records';

it('queues mint entries on the shared writer with the original request context', async () => {
  expect(recordLog).toBe(sharedWriter);
  const entries: Parameters<typeof recordLogPort.append>[0] = [];
  const context = { moderationRequestId: 'mint-writer-test' };
  const append = jest.spyOn(recordLog, 'append').mockResolvedValue(undefined);
  try {
    await recordLogPort.append(entries, context);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toBe(entries);
    expect(append.mock.calls[0]?.[1]).toBe(context);
  } finally {
    append.mockRestore();
  }
});
