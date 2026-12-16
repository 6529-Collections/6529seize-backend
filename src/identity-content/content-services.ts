import fetch from 'node-fetch';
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
  return configuredUrl(process.env.IDENTITY_CONTENT_IMAGE_GATEWAY);
}

export function publishesDenylist(): boolean {
  return (
    appFeatures.isIdentityContentApiEnabled() &&
    appFeatures.isIdentityContentDenylistEnabled()
  );
}

interface Provider {
  endpoint: string;
  token: string;
}

function provider(): Provider | null {
  if (
    !publishesDenylist() ||
    !appFeatures.isIdentityContentPinningEnabled() ||
    !appFeatures.isIdentityContentUploadsEnabled() ||
    !imageGateway() ||
    !pinEndpoint()
  )
    return null;
  const endpoint = configuredUrl(process.env.IDENTITY_CONTENT_SCREENING_URL);
  const token = process.env.IDENTITY_CONTENT_SCREENING_TOKEN?.trim();
  return endpoint && token ? { endpoint, token } : null;
}

export function uploadCapabilities() {
  const enabled = provider() !== null;
  return { images: enabled, documents: enabled };
}

// Only a decision for this exact upload can authorize the pin. Do not send
// the uploader's site identifier or retain provider response text.
async function screen(
  config: Provider,
  request: ScreeningRequest
): Promise<ScreeningVerdict> {
  const unavailable = {
    verdict: 'unavailable',
    reason: 'no_decision'
  } as const;
  try {
    const response = await fetch(config.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      size: 4096,
      headers: {
        Authorization: 'Bearer ' + config.token,
        'Content-Type': request.contentType,
        'X-Content-Cid': request.cid,
        'X-Content-Kind': request.kind
      },
      body: request.bytes
    });
    if (response.status !== 200) return unavailable;
    const decision: unknown = await response.json();
    if (
      !decision ||
      typeof decision !== 'object' ||
      !('cid' in decision) ||
      decision.cid !== request.cid ||
      !('kind' in decision) ||
      decision.kind !== request.kind ||
      !('verdict' in decision)
    )
      return unavailable;
    const verdict = decision.verdict;
    if (verdict !== 'pass' && verdict !== 'refuse' && verdict !== 'hold')
      return unavailable;
    return { verdict, provider: 'identity-screening' };
  } catch {
    return unavailable;
  }
}

export function screeningGate(): ScreeningGate {
  const config = provider();
  return config
    ? { screen: (request) => screen(config, request) }
    : closedScreeningGate;
}

/** Only called after the DB confirms a screened, pinned image. */
export async function readPinnedImage(
  endpoint: string,
  cid: string
): Promise<Buffer | null> {
  try {
    const response = await fetch(
      endpoint + '/ipfs/' + encodeURIComponent(cid) + '?format=raw',
      {
        method: 'GET',
        headers: { Accept: 'application/vnd.ipld.raw' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        size: MAX_IMAGE_BYTES
      }
    );
    if (response.status !== 200) return null;
    const bytes = await response.buffer();
    return rawCidOf(bytes) === cid ? bytes : null;
  } catch {
    return null;
  }
}
