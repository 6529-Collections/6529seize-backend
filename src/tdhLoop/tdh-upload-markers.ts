import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getS3 } from '@/s3.client';

/** The two daily TDH exports: `uploads` and `uploads_consolidation`. */
export type TdhUploadKind = 'wallets' | 'consolidated';

/**
 * Durable records that a paid TDH export of a block was started, written
 * before the Arweave upload and never removed by the loop. With no
 * `uploads` row for the block, a marker means an earlier run may have paid
 * for an upload whose row it never wrote: no run uploads again, and an
 * operator checks instead.
 */
export interface TdhUploadMarkers {
  /** Whether a marker exists. Throws when the store cannot tell. */
  exists(kind: TdhUploadKind, block: number): Promise<boolean>;
  /**
   * Creates the marker if none exists: true when this call created it,
   * false when one was already there. Throws when the store cannot tell.
   */
  claim(kind: TdhUploadKind, block: number): Promise<boolean>;
  /** Notes the finished upload's URL on the marker, for audits. */
  complete(kind: TdhUploadKind, block: number, url: string): Promise<void>;
  /** Where the marker lives, for the operator's check. */
  describe(kind: TdhUploadKind, block: number): string;
}

const PREFIX = 'tdh-upload-markers';

function statusOf(error: unknown): number | undefined {
  const record =
    error !== null && typeof error === 'object'
      ? (error as Record<string, any>)
      : undefined;
  return record?.$metadata?.httpStatusCode;
}

function nameOf(error: unknown): string | undefined {
  return error !== null && typeof error === 'object'
    ? (error as { name?: string }).name
    : undefined;
}

/**
 * Markers as objects under `tdh-upload-markers/` in the bucket that already
 * mirrors the TDH CSVs (AWS_6529_IMAGES_BUCKET_NAME). A claim is an S3
 * conditional write (If-None-Match: *), so of two writers only one creates
 * the marker. Without the bucket there is no marker, and so no upload.
 */
export class S3TdhUploadMarkers implements TdhUploadMarkers {
  constructor(
    private readonly bucket: () => string | undefined = () =>
      process.env.AWS_6529_IMAGES_BUCKET_NAME
  ) {}

  describe(kind: TdhUploadKind, block: number): string {
    return `${PREFIX}/${kind}/${block}.json`;
  }

  async exists(kind: TdhUploadKind, block: number): Promise<boolean> {
    try {
      await getS3().send(
        new HeadObjectCommand({
          Bucket: this.requireBucket(),
          Key: this.describe(kind, block)
        })
      );
      return true;
    } catch (error) {
      if (statusOf(error) === 404 || nameOf(error) === 'NotFound') {
        return false;
      }
      throw error;
    }
  }

  async claim(kind: TdhUploadKind, block: number): Promise<boolean> {
    try {
      await getS3().send(
        new PutObjectCommand({
          Bucket: this.requireBucket(),
          Key: this.describe(kind, block),
          Body: JSON.stringify({
            kind,
            block,
            claimedAt: new Date().toISOString(),
            service: process.env.AWS_LAMBDA_FUNCTION_NAME ?? 'local'
          }),
          ContentType: 'application/json',
          IfNoneMatch: '*'
        })
      );
      return true;
    } catch (error) {
      // 412: the marker exists. 409: a concurrent conditional write won.
      const status = statusOf(error);
      if (status === 412 || status === 409) return false;
      throw error;
    }
  }

  async complete(
    kind: TdhUploadKind,
    block: number,
    url: string
  ): Promise<void> {
    await getS3().send(
      new PutObjectCommand({
        Bucket: this.requireBucket(),
        Key: this.describe(kind, block),
        Body: JSON.stringify({
          kind,
          block,
          url,
          completedAt: new Date().toISOString()
        }),
        ContentType: 'application/json'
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
