import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getS3 } from '@/s3.client';

/** The two daily TDH exports: `uploads` and `uploads_consolidation`. */
export type TdhUploadKind = 'wallets' | 'consolidated';

/**
 * One export: its kind, the YYYYMMDD date its upload row is filed under (the
 * row's key), and the block it exports.
 */
export interface TdhUploadRef {
  kind: TdhUploadKind;
  date: string;
  block: number;
}

/**
 * Durable records that a paid TDH export was started, written before the
 * Arweave upload and never removed by the loop. A marker is keyed by kind
 * and date, as the upload row is, so one date is paid for once whatever
 * block a retry finds for it. With no upload row, a marker means an earlier
 * run may have paid for an upload it never recorded: no run uploads again,
 * and an operator checks instead.
 */
export interface TdhUploadMarkers {
  /**
   * Creates the marker if none exists: true when this call created it,
   * false when one was already there. Throws when the store cannot tell.
   */
  claim(ref: TdhUploadRef): Promise<boolean>;
  /**
   * Writes the signed Arweave transaction id onto the claimed marker,
   * before the transaction is posted. Throws when it cannot.
   */
  record(ref: TdhUploadRef, transactionId: string): Promise<void>;
  /** Notes the finished upload's URL on the marker, for audits. */
  complete(
    ref: TdhUploadRef,
    transactionId: string,
    url: string
  ): Promise<void>;
  /** Where the marker lives, for the operator's check. */
  describe(ref: TdhUploadRef): string;
}

const PREFIX = 'tdh-upload-markers';

function statusOf(error: unknown): number | undefined {
  const record =
    error !== null && typeof error === 'object'
      ? (error as Record<string, any>)
      : undefined;
  return record?.$metadata?.httpStatusCode;
}

/**
 * The deployment's stage, the suffix of the Lambda's SENTRY_ENVIRONMENT
 * (`tdhLoop_prod`, `populateHistoricConsolidatedTdh_staging`): markers of two
 * stages sharing a bucket never meet, and two functions of one stage share
 * them. On Lambda only `prod` and `staging` are accepted; elsewhere a
 * malformed or missing stage is `local`.
 */
export function markerStage(
  sentryEnvironment = process.env.SENTRY_ENVIRONMENT,
  onLambda = !!process.env.AWS_LAMBDA_FUNCTION_NAME
): string {
  const stage = (sentryEnvironment ?? '').split('_').pop() ?? '';
  if (onLambda) {
    // A deployed function must name its stage: a wrong one would share or
    // split markers, so no marker, and so no paid upload, without it.
    if (stage === 'prod' || stage === 'staging') return stage;
    throw new Error(
      'TDH upload markers need SENTRY_ENVIRONMENT ending in _prod or _staging on Lambda'
    );
  }
  return /^[\w-]+$/.test(stage) ? stage : 'local';
}

/**
 * Markers as objects under `tdh-upload-markers/<stage>/<kind>/<date>.json`
 * in the bucket that already mirrors the TDH CSVs
 * (AWS_6529_IMAGES_BUCKET_NAME). A claim is an S3 conditional write
 * (If-None-Match: *), so of two writers only one creates the marker; it
 * needs s3:PutObject only, no lookup. Without the bucket there is no
 * marker, and so no upload.
 */
export class S3TdhUploadMarkers implements TdhUploadMarkers {
  constructor(
    private readonly bucket: () => string | undefined = () =>
      process.env.AWS_6529_IMAGES_BUCKET_NAME,
    private readonly stage: () => string = () => markerStage()
  ) {}

  describe(ref: TdhUploadRef): string {
    return `${PREFIX}/${this.stage()}/${ref.kind}/${ref.date}.json`;
  }

  async claim(ref: TdhUploadRef): Promise<boolean> {
    try {
      await this.put(
        ref,
        { claimedAt: new Date().toISOString() },
        { IfNoneMatch: '*' }
      );
      return true;
    } catch (error) {
      // 412: the marker exists. 409: a concurrent conditional write won.
      const status = statusOf(error);
      if (status === 412 || status === 409) return false;
      throw error;
    }
  }

  async record(ref: TdhUploadRef, transactionId: string): Promise<void> {
    // The claim made this marker this run's own: overwriting it is safe.
    await this.put(ref, {
      transactionId,
      signedAt: new Date().toISOString()
    });
  }

  async complete(
    ref: TdhUploadRef,
    transactionId: string,
    url: string
  ): Promise<void> {
    await this.put(ref, {
      transactionId,
      url,
      completedAt: new Date().toISOString()
    });
  }

  private async put(
    ref: TdhUploadRef,
    fields: Record<string, string>,
    condition: { IfNoneMatch?: string } = {}
  ): Promise<void> {
    await getS3().send(
      new PutObjectCommand({
        Bucket: this.requireBucket(),
        Key: this.describe(ref),
        Body: JSON.stringify({
          ...ref,
          service: process.env.AWS_LAMBDA_FUNCTION_NAME ?? 'local',
          ...fields
        }),
        ContentType: 'application/json',
        ...condition
      })
    );
  }

  private requireBucket(): string {
    const bucket = this.bucket();
    if (!bucket) {
      throw new Error(
        'TDH upload markers need AWS_6529_IMAGES_BUCKET_NAME: no paid upload without a marker'
      );
    }
    return bucket;
  }
}
