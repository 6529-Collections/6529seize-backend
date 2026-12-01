import { Logger } from '../logging';
import * as sentryContext from '../sentry.context';
import { env } from '../env';
import { Time } from '../time';
import {
  CreateJobCommand,
  GetJobTemplateCommand,
  MediaConvertClient
} from '@aws-sdk/client-mediaconvert';
import {
  buildDropVideoJobSettings,
  maxVideoConversionSecondsFrom
} from './video-job-settings';
import { createHash } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import { hasDeviceVideoPoster } from './has-device-poster';
import { getDeviceVideoPosterKey } from '../media/chat-video-poster';
import {
  admitVideoConversion,
  videoConversionLimitsFrom
} from './video-conversion-admission';

const logger = Logger.get('DROP_VIDEO_CONVERSION_INVOKER_LOOP');
// All configuration comes from the function's own environment (see
// serverless.yaml). This Lambda loads no shared secret, so it carries no
// dependency on any environment's prod/lambdas secret.
const conversionLimits = videoConversionLimitsFrom(process.env);

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function sizeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

// The bucket region is stable for this Lambda process, so one client serves
// warm runs (admission checks and device posters).
let bucketS3: S3Client | undefined;

function getBucketS3(region: string): S3Client {
  if (!bucketS3) {
    bucketS3 = new S3Client({ region });
  }
  return bucketS3;
}

export const handler = sentryContext.wrapLambdaHandler(async (event) => {
  const start = Time.now();
  logger.info(`[RUNNING]`);
  try {
    const endpoint = env.getStringOrThrow('MC_ENDPOINT');
    const roleArn = env.getStringOrThrow('MC_ROLE_ARN');
    const template = env.getStringOrThrow('MC_DROPS_VIDEO_TEMPLATE_NAME');
    const bucket = env.getStringOrThrow('S3_BUCKET');
    const bucketRegion = env.getStringOrThrow('BUCKET_REGION');
    // The upload API stores video/quicktime as .mov or .qt.
    const exts = ['mp4', 'mov', 'qt', 'avi', 'webm'];
    const key = event.detail.object.key;
    if (
      !key.startsWith('drops/') ||
      key.includes('/hls/') ||
      key.includes('/mp4/')
    )
      return;
    const ext = key.split('.').pop()!.toLowerCase();
    if (!exts.includes(ext)) return; // ignore pictures, etc.

    const admission = await admitVideoConversion({
      s3: getBucketS3(bucketRegion),
      bucket,
      key,
      eventEtag: stringOrNull(event.detail.object.etag),
      eventSize: sizeOrNull(event.detail.object.size),
      eventId: stringOrNull(event.id),
      limits: conversionLimits,
      now: Date.now()
    });
    if (!admission.convert) {
      logger.warn(
        `[VIDEO_CONVERSION_SKIPPED] ${admission.reason} ${JSON.stringify({
          key,
          ...admission.detail
        })}`
      );
      return;
    }

    const maxDurationSeconds = maxVideoConversionSecondsFrom(process.env);
    if (
      maxDurationSeconds === null &&
      process.env.MAX_VIDEO_CONVERSION_SECONDS?.trim()
    ) {
      logger.warn(
        `[VIDEO_CONVERSION_CAP_IGNORED] MAX_VIDEO_CONVERSION_SECONDS is not a positive whole number`
      );
    }
    const mc = new MediaConvertClient({ region: bucketRegion, endpoint });
    const fileInput = `s3://${bucket}/${key}`;
    // UploadMediaService generates a random upload UUID path and slugged name.
    // S3 keys are opaque; do not normalize or decode them into a different key.
    const clientRequestToken =
      typeof event.id === 'string'
        ? createHash('sha256')
            .update(JSON.stringify([bucket, key, event.id]))
            .digest('hex')
        : undefined;
    // Expand the template before adding an output: do not rely on merging
    // differently sized OutputGroups arrays or replace its video/audio codecs.
    const { JobTemplate: jobTemplate } = await mc.send(
      new GetJobTemplateCommand({ Name: template })
    );
    if (!jobTemplate?.Settings) {
      throw new Error(`Drop video template ${template} has no settings`);
    }
    logger.info(`Invoking video conversion for ${fileInput}`);
    const hasDevicePoster =
      getDeviceVideoPosterKey(key) !== undefined &&
      (await hasDeviceVideoPoster(getBucketS3(bucketRegion), bucket, key));
    await mc.send(
      new CreateJobCommand({
        ClientRequestToken: clientRequestToken,
        Role: roleArn,
        JobTemplate: template,
        Settings: buildDropVideoJobSettings(
          jobTemplate.Settings,
          bucket,
          key,
          !hasDevicePoster,
          { maxDurationSeconds }
        )
      })
    );
    logger.info(`Video conversion successfully invoked for ${fileInput}`);
  } finally {
    logger.info(`[FINISHED IN ${start.diffFromNow().formatAsDuration()}]`);
  }
});
