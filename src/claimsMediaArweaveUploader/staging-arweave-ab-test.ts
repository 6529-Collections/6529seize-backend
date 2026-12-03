// Temporary staging diagnostic. Revert this module and its entry-point guard after the test.
import type { Context } from 'aws-lambda';
import { createHash } from 'node:crypto';
import { fetchMintingClaimByClaimId } from '@/api/minting-claims/api.minting-claims.db';
import { DbPoolName } from '@/db-query.options';
import { getArweaveInstance } from '@/arweave';
import { fetchPublicUrlToBuffer } from '@/http/safe-fetch';
import { Logger } from '@/logging';
import { claimsMediaUploadLeaseDb } from '@/minting-claims/claims-media-upload-lease.db';
import {
  ClaimMediaUploadRecovery,
  restoreClaimUploadState
} from '@/minting-claims/claims-media-upload-recovery';
import { ArweaveUploadSession as ProductionUploadSession } from './staging-ab-legacy-upload';
import config from './staging-ab-config';

type Mode = 'A' | 'B';
type Receipt = {
  sha256: string;
  bytes: number;
  transactionId?: string;
  transaction?: Record<string, unknown>;
  completed?: boolean;
  error?: string;
};
const logger = Logger.get('STAGING_ARWEAVE_AB');
const contract = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const digest = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');

async function replyText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return { body: '', truncated: false };
  const parts: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done)
        return {
          body: Buffer.concat(parts).toString('utf8'),
          truncated: false
        };
      length += part.value.length;
      if (length > 65536) {
        void reader.cancel();
        return { body: Buffer.concat(parts).toString('utf8'), truncated: true };
      }
      parts.push(Buffer.from(part.value));
    }
  } finally {
    reader.releaseLock();
  }
}

function variant(source: Buffer, mode: Mode): Buffer {
  const text = Buffer.from(
    `6529 staging upload comparison ${config.testId} ${mode}`
  );
  const header = Buffer.alloc(8);
  header.writeUInt32BE(text.length + 8, 0);
  header.write('free', 4, 'ascii');
  const bytes = Buffer.concat([source, header, text]);
  if (
    bytes.length !== config.variants[mode].bytes ||
    digest(bytes) !== config.variants[mode].sha256
  )
    throw new Error('Diagnostic variant does not match verified fixture');
  return bytes;
}

export async function runStagingArweaveAbTest(
  body: string,
  context: Context
): Promise<boolean> {
  let message: { staging_arweave_ab_test?: unknown };
  try {
    message = JSON.parse(body);
  } catch {
    return false;
  }
  if (message?.staging_arweave_ab_test === undefined) return false;
  if (
    message.staging_arweave_ab_test !== config.testId ||
    context.invokedFunctionArn.split(':').slice(0, 7).join(':') !==
      'arn:aws:lambda:eu-west-1:296096934726:function:claimsMediaArweaveUploader' ||
    process.env.AWS_REGION !== 'eu-west-1' ||
    !['staging', 'claimsMediaArweaveUploader_staging'].includes(
      process.env.SENTRY_ENVIRONMENT ?? ''
    )
  ) {
    logger.warn('AB_GUARD_REJECTED', {
      testId: config.testId,
      functionArn: context.invokedFunctionArn,
      region: process.env.AWS_REGION,
      sentryEnvironment: process.env.SENTRY_ENVIRONMENT
    });
    throw new Error('Staging diagnostic guard rejected message');
  }

  const claim = await fetchMintingClaimByClaimId(contract, 490, {
    forcePool: DbPoolName.WRITE
  });
  if (!claim || claim.name !== config.claimName || !claim.media_uploading) {
    logger.info('AB_ALREADY_CLEANED_OR_NOT_PREPARED', {
      testId: config.testId
    });
    return true;
  }
  const lease = await claimsMediaUploadLeaseDb.acquire(
    contract,
    490,
    context.getRemainingTimeInMillis()
  );
  if (!lease) return true;
  const controller = new AbortController();
  const deadline = setTimeout(
    () => controller.abort(new Error('Diagnostic deadline')),
    Math.max(1000, context.getRemainingTimeInMillis() - 60000)
  );
  let mode: Mode = 'A';
  const info: { testId: string; phase: string; cases: Record<Mode, Receipt> } =
    {
      testId: config.testId,
      phase: 'started',
      cases: {
        A: { sha256: config.variants.A.sha256, bytes: config.variants.A.bytes },
        B: { sha256: config.variants.B.sha256, bytes: config.variants.B.bytes }
      }
    };
  const state = Object.assign(
    restoreClaimUploadState(null, digest(config.testId)),
    { stagingAb: info }
  );
  const persist = async (snapshot = state) =>
    claimsMediaUploadLeaseDb.update(lease, {
      media_upload_state: Object.assign(snapshot, { stagingAb: info })
    });
  const originalFetch = globalThis.fetch;
  let started = false;
  try {
    if ((await claimsMediaUploadLeaseDb.loadState(lease)) !== null) {
      logger.info('AB_PREVIOUS_ATTEMPT_RETAINED_DO_NOT_RESIGN', {
        testId: config.testId
      });
      return true;
    }
    await persist();
    started = true;
    const source = await fetchPublicUrlToBuffer(config.sourceUrl, {
      timeoutMs: 30000,
      maxBytes: 2000000
    });
    if (
      source.buffer.length !== config.baseBytes ||
      digest(source.buffer) !== config.baseSha256
    )
      throw new Error('Diagnostic source changed');
    const { arweave, key } = getArweaveInstance();
    logger.info('AB_START', {
      testId: config.testId,
      productionSource: config.productionSourceSha,
      prSource: config.prSourceSha,
      wallet: await arweave.wallets.jwkToAddress(key),
      runtime: process.version
    });

    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const capture =
        ['ardrive.net', 'arweave.net'].includes(url.hostname) &&
        (url.pathname === '/tx' ||
          url.pathname === '/chunk' ||
          url.pathname === '/tx_anchor' ||
          url.pathname.startsWith('/price/'));
      const currentMode = mode;
      let offset: string | undefined;
      let dataRoot: string | undefined;
      if (capture && init?.method === 'POST' && typeof init.body === 'string') {
        const payload = JSON.parse(init.body);
        if (url.pathname === '/tx') {
          info.cases[currentMode].transactionId = payload.id;
          info.cases[currentMode].transaction = payload;
          await persist();
        } else {
          offset = payload.offset;
          dataRoot = payload.data_root;
        }
      }
      const response = await originalFetch(input, init);
      if (capture) {
        const reply = await replyText(response.clone());
        logger.info('AB_HTTP_RESPONSE', {
          testId: config.testId,
          mode: currentMode,
          transactionId: info.cases[currentMode].transactionId,
          method: init?.method ?? 'GET',
          gateway: url.hostname,
          path: url.pathname,
          offset,
          dataRoot,
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          ...reply
        });
        if (
          url.pathname.startsWith('/price/') &&
          /^\d+$/.test(reply.body) &&
          Number(reply.body) > 100000000000
        )
          throw new Error('Diagnostic fee exceeds 0.1 AR per video');
      }
      return response;
    };

    for (const currentMode of ['A', 'B'] as const) {
      mode = currentMode;
      info.phase = mode;
      await persist();
      try {
        if (context.getRemainingTimeInMillis() < 180000)
          throw new Error('Insufficient test execution budget');
        const bytes = variant(source.buffer, mode);
        if (mode === 'A') {
          const result = await new ProductionUploadSession(
            logger,
            arweave,
            600000,
            true
          ).upload(bytes, key, 'video/mp4');
          info.cases.A.transactionId = result.transactionId;
        } else {
          const recovery = new ClaimMediaUploadRecovery(
            state,
            async (snapshot) =>
              persist(Object.assign(snapshot, { stagingAb: info })),
            controller.signal
          );
          try {
            await recovery.begin();
            const result = await recovery.publishFile(
              'animation',
              bytes,
              'video/mp4',
              `${config.sourceUrl}#${config.testId}-B`
            );
            info.cases.B.transactionId = result.url.split('/').pop();
            await recovery.finishAttempt(false);
          } finally {
            await recovery.drain();
          }
        }
        info.cases[mode].completed = true;
      } catch (error) {
        info.cases[mode].error =
          error instanceof Error ? error.message : 'Unknown diagnostic error';
      }
      await persist();
      logger.info('AB_CASE_COMPLETE', {
        testId: config.testId,
        mode,
        ...info.cases[mode],
        transaction: undefined
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    clearTimeout(deadline);
    if (started) {
      info.phase = 'complete';
      await claimsMediaUploadLeaseDb.update(lease, {
        media_uploading: false,
        media_upload_state: state
      });
      logger.info('AB_COMPLETE', {
        testId: config.testId,
        cases: {
          A: { ...info.cases.A, transaction: undefined },
          B: { ...info.cases.B, transaction: undefined }
        }
      });
    }
    await claimsMediaUploadLeaseDb.release(lease);
  }
  return true;
}
