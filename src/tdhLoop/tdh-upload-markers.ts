import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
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

/** A run's own claim on a marker, as it wrote it. */
export interface TdhUploadClaim {
  /** The claimed marker's ETag, when the store returned one. */
  etag?: string;
}

/**
 * Durable records that a paid TDH export was started, written before the
 * Arweave upload. A marker is keyed by kind and date, as the upload row is,
 * so one date is paid for once whatever block a retry finds for it. The run
 * that claimed a marker releases it only when it failed before the signed
 * transaction id was on it, so before anything was posted. With no upload
 * row, any other marker means an earlier run may have paid for an upload it
 * never recorded: no run uploads again, and an operator checks instead.
 */
export interface TdhUploadMarkers {
  /**
   * Creates the marker if none exists: this run's claim when this call
   * created it, null when one was already there. Throws when the store
   * cannot tell.
   */
  claim(ref: TdhUploadRef): Promise<TdhUploadClaim | null>;
  /**
   * Removes the marker only while it is still exactly this claim (a
   * conditional delete), so never once an id was written onto it, nor
   * another run's marker. True when it is gone; false when it stays.
   * Throws when the store cannot tell.
   */
  release(ref: TdhUploadRef, claim: TdhUploadClaim): Promise<boolean>;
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

// Lambda configuration exists at module load. prepEnvironment() later overlays
// process.env with the shared secret, including telemetry settings. Marker
// identity must stay tied to the deployment throughout warm invocations.
const deploymentSentryEnvironment = process.env.SENTRY_ENVIRONMENT ?? '';
const deployedOnLambda = !!process.env.AWS_LAMBDA_FUNCTION_NAME;

function statusOf(error: unknown): number | undefined {
  const record =
    error !== null && typeof error === 'object'
      ? (error as Record<string, any>)
      : undefined;
  return record?.$metadata?.httpStatusCode;
}

/**
 * Capture the deployment's stage suffix before runtime secrets are loaded
 * (for example `prod` from `tdhLoop_prod`). Stages sharing a bucket never
 * share markers; functions of one stage do. On Lambda only `prod` and
 * `staging` are accepted; elsewhere a malformed or missing stage is `local`.
 */
export function markerStage(
  sentryEnvironment = deployedOnLambda
    ? deploymentSentryEnvironment
    : process.env.SENTRY_ENVIRONMENT,
  onLambda = deployedOnLambda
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
 * needs s3:PutObject only, no lookup. A release is a conditional delete
 * (If-Match: the claim's ETag). Without the bucket there is no marker, and
 * so no upload.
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

  async claim(ref: TdhUploadRef): Promise<TdhUploadClaim | null> {
    try {
      const etag = await this.put(
        ref,
        { claimedAt: new Date().toISOString() },
        { IfNoneMatch: '*' }
      );
      return { etag };
    } catch (error) {
      // 412: the marker exists. 409: a concurrent conditional write won.
      const status = statusOf(error);
      if (status === 412 || status === 409) return null;
      throw error;
    }
  }

  async release(ref: TdhUploadRef, claim: TdhUploadClaim): Promise<boolean> {
    // Without the claim's ETag there is no way to delete only that claim.
    if (!claim.etag) return false;
    try {
      // Needs s3:DeleteObject and s3:GetObject on the marker. A refusal
      // leaves the marker, so the export stays held for an operator.
      await getS3().send(
        new DeleteObjectCommand({
          Bucket: this.requireBucket(),
          Key: this.describe(ref),
          IfMatch: claim.etag
        })
      );
      return true;
    } catch (error) {
      const status = statusOf(error);
      // 404: no marker any more. 412: it changed since the claim (an id
      // was written onto it): it stays. 409: a concurrent write or delete.
      if (status === 404) return true;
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

  /** Writes the marker; resolves to its new ETag, when S3 returns one. */
  private async put(
    ref: TdhUploadRef,
    fields: Record<string, string>,
    condition: { IfNoneMatch?: string } = {}
  ): Promise<string | undefined> {
    const written = await getS3().send(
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
    return written?.ETag;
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
