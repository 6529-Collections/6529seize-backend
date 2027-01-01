import { readLimitedResponse } from '@/http/read-limited-response';
import { ProfileClassification } from '@/entities/IProfile';
import { profilesDb } from '@/profiles/profiles.db';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import {
  decodeProfileDoc,
  toProfileDocFields
} from '@/identity-chain-mirror/profile-doc';
import { isBioStatement } from '@/identity-chain-mirror/profile-doc-checks';
import { pictureCidOf } from './identity-content-intake';
import { USER_CONTENT_MEDIA_RESOLVER_ORIGIN } from '@/decentralized-media/decentralized-media';
import { appFeatures } from '@/app-features';
import { MAX_IMAGE_BYTES, rawCidOf } from './raw-cid';
import {
  closedScreeningGate,
  ScreeningGate,
  ScreeningRequest,
  ScreeningVerdict
} from './screening-gate';

function configuredUrl(
  value: string | undefined,
  allowHttp = false
): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search) return null;
    if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:'))
      return null;
    return url.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function pinEndpoint(): string | null {
  return configuredUrl(process.env.IPFS_API_ENDPOINT, true);
}

// The pinning router accepts adds only. Reads use a separately approved gateway.
export function imageGateway(): string | null {
  return configuredUrl(
    process.env.IDENTITY_CONTENT_IMAGE_GATEWAY ??
      USER_CONTENT_MEDIA_RESOLVER_ORIGIN
  );
}

export function publishesDenylist(): boolean {
  return (
    appFeatures.isIdentityContentApiEnabled() &&
    appFeatures.isIdentityContentDenylistEnabled()
  );
}

export function uploadCapabilities() {
  const enabled =
    publishesDenylist() &&
    appFeatures.isIdentityContentUploadsEnabled() &&
    !!imageGateway() &&
    !!pinEndpoint();
  return { images: enabled, documents: enabled };
}

const provider = 'profile-format-and-bio-v1';
const refused: ScreeningVerdict = { verdict: 'refuse', provider };
const approved: ScreeningVerdict = { verdict: 'pass', provider };

// The intake already checked the container and rejected identifying metadata.
// Decode every frame before publishing. Limit the aggregate RGBA output to 64 MiB.
async function screenImage(
  request: ScreeningRequest
): Promise<ScreeningVerdict> {
  const { default: sharp } = await import('sharp');
  try {
    const image = sharp(request.bytes, {
      animated: true,
      failOn: 'warning',
      limitInputPixels: 16_777_216
    }).timeout({ seconds: 4 });
    const meta = await image.metadata();
    if (
      'image/' + meta.format !== request.contentType ||
      !meta.width ||
      !meta.height ||
      meta.width * meta.height > 16_777_216
    )
      return refused;
    await image
      .toColourspace('srgb')
      .ensureAlpha()
      .raw({ depth: 'uchar' })
      .toBuffer();
    return approved;
  } catch {
    return refused;
  }
}

async function screenDocument(
  request: ScreeningRequest
): Promise<ScreeningVerdict> {
  const fields = decodeProfileDoc(request.bytes);
  // Raw image references were checked against screened uploads in the intake.
  // Keep the mirror's existing media host and URL checks for other values.
  for (const key of ['avatar', 'banner1', 'banner2']) {
    const value = fields[key];
    if (value && pictureCidOf(value)) delete fields[key];
  }
  const problems: string[] = [];
  const profile = toProfileDocFields(fields, problems);
  if (problems.length) return refused;
  const bios = profile.statements.filter(isBioStatement);
  if (!bios.length) return approved;
  if (bios.length > 1 || bios[0].value.trim().length > 500) return refused;
  const owner = await profilesDb.getProfileById(request.profileId);
  if (!owner) return refused;
  const review = await abusivenessCheckService.checkBio({
    profile_id: request.profileId,
    handle: owner.handle,
    profile_type: owner.classification ?? ProfileClassification.PSEUDONYM,
    text: bios[0].value
  });
  return review.status === 'ALLOWED' ? approved : refused;
}

export function screeningGate(): ScreeningGate {
  if (!uploadCapabilities().images) return closedScreeningGate;
  return {
    screen: (request) =>
      request.kind === 'image' ? screenImage(request) : screenDocument(request)
  };
}

// At most eight immutable image blocks per worker. A hit never replaces
// the per-request DB checks for a takedown.
const images = new Map<string, Buffer>();

/** Only called after the DB confirms a screened, pinned image. */
export async function readPinnedImage(
  endpoint: string,
  cid: string
): Promise<Buffer | null> {
  try {
    const key = endpoint + '/' + cid;
    const cached = images.get(key);
    if (cached) return cached;
    const response = await fetch(
      endpoint + '/ipfs/' + encodeURIComponent(cid) + '?format=raw',
      {
        method: 'GET',
        headers: { Accept: 'application/vnd.ipld.raw' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000)
      }
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      return null;
    }
    const bytes = await readLimitedResponse(response, MAX_IMAGE_BYTES);
    if (rawCidOf(bytes) !== cid) return null;
    if (images.size >= 8) {
      const first = images.keys().next();
      if (!first.done) images.delete(first.value);
    }
    images.set(key, bytes);
    return bytes;
  } catch {
    return null;
  }
}
