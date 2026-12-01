import type {
  Input,
  JobSettings,
  JobTemplateSettings,
  OutputGroup
} from '@aws-sdk/client-mediaconvert';

/** MediaConvert accepts input clips shorter than 12 hours. */
const MAX_INPUT_CLIP_SECONDS = 12 * 60 * 60 - 1;

/**
 * The optional conversion length cap, in whole seconds, from
 * MAX_VIDEO_CONVERSION_SECONDS. Unset (or not a positive whole number) means
 * no cap; a cap is held below MediaConvert's 12-hour clip limit.
 */
export function maxVideoConversionSecondsFrom(
  source: Record<string, string | undefined>
): number | null {
  const configured = source.MAX_VIDEO_CONVERSION_SECONDS?.trim();
  if (!configured) return null;
  const seconds = Number(configured);
  if (!Number.isSafeInteger(seconds) || seconds < 1) return null;
  return Math.min(seconds, MAX_INPUT_CLIP_SECONDS);
}

/** HH:MM:SS:FF, counted from the start of the file. */
function clipEndTimecode(seconds: number): string {
  const parts = [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
    0
  ];
  return parts.map((part) => String(part).padStart(2, '0')).join(':');
}

/**
 * Convert only the first `maxDurationSeconds` of the input. Clip timecodes
 * follow the input timecode source, so count from zero rather than from any
 * timecode embedded by a camera.
 */
function clippedTo(maxDurationSeconds: number | null): Partial<Input> {
  if (maxDurationSeconds === null) return {};
  return {
    TimecodeSource: 'ZEROBASED',
    InputClippings: [{ EndTimecode: clipEndTimecode(maxDurationSeconds) }]
  };
}

function withDestination(group: OutputGroup, destination: string): OutputGroup {
  const settings = group.OutputGroupSettings;
  if (settings?.Type === 'HLS_GROUP_SETTINGS') {
    return {
      ...group,
      OutputGroupSettings: {
        ...settings,
        HlsGroupSettings: {
          ...settings.HlsGroupSettings,
          Destination: `${destination}/hls/`
        }
      }
    };
  }
  if (settings?.Type === 'FILE_GROUP_SETTINGS') {
    return {
      ...group,
      OutputGroupSettings: {
        ...settings,
        FileGroupSettings: {
          ...settings.FileGroupSettings,
          Destination: `${destination}/mp4/`
        }
      }
    };
  }
  throw new Error(
    'Drop video template must contain only HLS and MP4 output groups'
  );
}

export function buildDropVideoJobSettings(
  template: JobTemplateSettings,
  bucket: string,
  key: string,
  generatePoster = true,
  { maxDurationSeconds = null }: { maxDurationSeconds?: number | null } = {}
): JobSettings {
  const groups = template.OutputGroups ?? [];
  const hlsGroups = groups.filter(
    (group) => group.OutputGroupSettings?.Type === 'HLS_GROUP_SETTINGS'
  );
  const mp4Groups = groups.filter(
    (group) => group.OutputGroupSettings?.Type === 'FILE_GROUP_SETTINGS'
  );
  if (groups.length !== 2 || hlsGroups.length !== 1 || mp4Groups.length !== 1) {
    throw new Error(
      'Drop video template must contain only HLS and MP4 output groups, exactly one of each'
    );
  }
  if (!hlsGroups[0].Outputs?.length || !mp4Groups[0].Outputs?.length) {
    throw new Error('Drop video template must define HLS and MP4 outputs');
  }
  const base = key.replace(/\.[^.]+$/i, '');
  const destination = `s3://${bucket}/renditions/${base}`;
  const input = template.Inputs?.[0];
  return {
    ...template,
    Inputs: [
      {
        ...input,
        FileInput: `s3://${bucket}/${key}`,
        VideoSelector: { ...input?.VideoSelector, Rotate: 'AUTO' },
        ...clippedTo(maxDurationSeconds)
      }
    ],
    OutputGroups: groups
      .map((group) => withDestination(group, destination))
      .concat(
        generatePoster
          ? [
              {
                Name: 'Chat poster',
                OutputGroupSettings: {
                  Type: 'FILE_GROUP_SETTINGS',
                  FileGroupSettings: { Destination: `${destination}/poster/` }
                },
                Outputs: [
                  {
                    NameModifier: '_poster',
                    ContainerSettings: { Container: 'RAW' },
                    VideoDescription: {
                      Width: 640,
                      Height: 640,
                      ScalingBehavior: 'FIT_NO_UPSCALE',
                      CodecSettings: {
                        Codec: 'FRAME_CAPTURE',
                        FrameCaptureSettings: {
                          FramerateNumerator: 1,
                          FramerateDenominator: 1,
                          MaxCaptures: 2,
                          Quality: 80
                        }
                      }
                    }
                  }
                ]
              }
            ]
          : []
      )
  };
}
