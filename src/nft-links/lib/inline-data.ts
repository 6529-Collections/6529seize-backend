// Inline token metadata is untrusted, like a remote metadata response. Bound
// decoding before allocating buffers; do not send data URIs to the HTTP client.
export const MAX_INLINE_DATA_BYTES = 2_000_000;
// The original media URI is persisted in nft_links.media_uri (MySQL TEXT).
export const MAX_INLINE_IMAGE_URI_LENGTH = 65_535;

function splitDataUri(uri: string) {
  const comma = uri.indexOf(',');
  if (comma < 0 || comma > 128) return undefined;
  const [mimeType, ...parameters] = uri
    .slice(5, comma)
    .toLowerCase()
    .split(';');
  return { mimeType, parameters, payload: uri.slice(comma + 1) };
}

export function isInlineDataUri(uri: string): boolean {
  return /^data:/i.test(uri);
}

function decodeBase64(payload: string, maxBytes: number): Buffer | undefined {
  if (
    payload.length > 4 * Math.ceil(maxBytes / 3) ||
    !/^[a-z\d+/]*={0,2}$/i.test(payload)
  ) {
    return undefined;
  }
  const bytes = Buffer.from(payload, 'base64');
  // Buffer.from is permissive. Reject truncated/invalid input rather than
  // silently changing an immutable on-chain payload.
  if (
    bytes.length > maxBytes ||
    bytes.toString('base64').replace(/=+$/, '') !== payload.replace(/=+$/, '')
  ) {
    return undefined;
  }
  return bytes;
}

function parseJson(text: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > MAX_INLINE_DATA_BYTES) {
    throw new RangeError('Inline NFT metadata exceeds byte limit');
  }
  return JSON.parse(text);
}

export function readInlineMetadata(uri: string): unknown {
  if (!isInlineDataUri(uri) || uri.length > MAX_INLINE_DATA_BYTES * 3 + 128) {
    return undefined;
  }
  const data = splitDataUri(uri);
  if (
    data?.mimeType !== 'application/json' ||
    data.parameters.some(
      (parameter) => !['utf8', 'charset=utf-8', 'base64'].includes(parameter)
    )
  ) {
    return undefined;
  }
  try {
    if (data.parameters.includes('base64')) {
      const bytes = decodeBase64(data.payload, MAX_INLINE_DATA_BYTES);
      return bytes ? parseJson(bytes.toString('utf8')) : undefined;
    }
    // Many contracts return literal JSON. Parse that first so percent escapes
    // inside nested image data or descriptions retain their original meaning.
    try {
      return parseJson(data.payload);
    } catch {
      return parseJson(decodeURIComponent(data.payload));
    }
  } catch {
    return undefined;
  }
}

const RASTER_SIGNATURES = {
  'image/png': (bytes: Buffer) =>
    bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': (bytes: Buffer) =>
    bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
  'image/gif': (bytes: Buffer) =>
    ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')),
  'image/webp': (bytes: Buffer) =>
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
};

export function readInlineRasterImage(
  uri: string,
  maxBytes = MAX_INLINE_DATA_BYTES
): { bytes: Buffer; contentType: string } | undefined {
  if (
    !isInlineDataUri(uri) ||
    uri.length > MAX_INLINE_IMAGE_URI_LENGTH ||
    uri.length >
      4 * Math.ceil(Math.min(maxBytes, MAX_INLINE_DATA_BYTES) / 3) + 128
  ) {
    return undefined;
  }
  const data = splitDataUri(uri);
  if (
    !data ||
    data.parameters.length !== 1 ||
    data.parameters[0] !== 'base64' ||
    !Object.prototype.hasOwnProperty.call(RASTER_SIGNATURES, data.mimeType)
  ) {
    return undefined;
  }
  const bytes = decodeBase64(
    data.payload,
    Math.min(maxBytes, MAX_INLINE_DATA_BYTES)
  );
  const matches =
    RASTER_SIGNATURES[data.mimeType as keyof typeof RASTER_SIGNATURES];
  return bytes && matches(bytes)
    ? { bytes, contentType: data.mimeType }
    : undefined;
}
