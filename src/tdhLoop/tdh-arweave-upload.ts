import { ArweaveOnSigned, ArweaveUploadSession } from '@/arweave/upload';
import { JWKInterface } from 'arweave/node/lib/wallet';
import { Logger } from '@/logging';

export async function uploadTdhCsvToArweave(
  csv: string,
  key: JWKInterface,
  logger: Pick<Logger, 'info' | 'warn' | 'error'>,
  onSigned?: ArweaveOnSigned
): Promise<{ url: string; transactionId: string }> {
  return new ArweaveUploadSession(logger).upload(
    Buffer.from(csv),
    key,
    'text/csv',
    undefined,
    undefined,
    async (transactionId) => {
      // Known before anything is posted, so a run killed later leaves the id
      // to check on a gateway.
      logger.info(`[ARWEAVE TX SIGNED] [TX ${transactionId}]`);
      await onSigned?.(transactionId);
    }
  );
}
