const mockOrder: string[] = [];
const mockSend = jest.fn(async (command: { input: { Key: string } }) => {
  mockOrder.push(`put ${command.input.Key}`);
  return { $metadata: { httpStatusCode: 200 } };
});
const mockWriteXTdhGrantsFile = jest.fn(async (_args: unknown) => {
  mockOrder.push('xtdh grants file');
  throw new Error('xTDH grants file for 2026-12-11 not written');
});

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({
    send: (command: { input: { Key: string } }) => mockSend(command)
  })),
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input: { Key: string }) => ({ input }))
}));
jest.mock('../secrets', () => ({
  doInDbContext: jest.fn(async (run: () => Promise<unknown>) => run())
}));
jest.mock('../sql-executor', () => ({
  sqlExecutor: { execute: jest.fn(async () => [{ id: 1 }]) }
}));
jest.mock('./xtdh-grants-file', () => ({
  writeXTdhGrantsFile: (args: unknown) => mockWriteXTdhGrantsFile(args)
}));

import { NFTDELEGATION_BLOCKS_TABLE } from '@/constants';
import { DB_DUMPS_DAILY_TABLES } from './db-dumps-daily-tables';
import { handler } from './index';

const invoke = (event: unknown) =>
  (handler as (event: unknown, context: unknown) => Promise<unknown>)(event, {
    awsRequestId: 'request'
  });

describe('the daily dump', () => {
  it('writes every table dump before the xTDH grants file, so its throw stops none of them', async () => {
    process.env.AWS_6529_IMAGES_BUCKET_NAME = 'images-bucket';
    await expect(invoke({})).rejects.toThrow(
      'xTDH grants file for 2026-12-11 not written'
    );
    const env = process.env.NODE_ENV;
    expect(mockOrder).toEqual([
      ...[...DB_DUMPS_DAILY_TABLES, NFTDELEGATION_BLOCKS_TABLE].map(
        (table) => `put db-dumps/${env}/${table}.csv`
      ),
      'xtdh grants file'
    ]);
    expect(mockWriteXTdhGrantsFile).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: 'images-bucket', nodeEnv: env })
    );
  });
});
