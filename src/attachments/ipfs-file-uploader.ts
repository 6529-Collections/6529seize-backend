import { IPFS_FIXED_PROFILE_CHUNK_BYTES } from '@/decentralized-media/ipfs-fixed-profile-cid';
import { Logger } from '@/logging';

type IpfsDirectoryFile = {
  fileName: string;
  fileBuffer: Buffer;
  contentType: string;
};

const DEFAULT_DIRECTORY_UPLOAD_PATH =
  '/api/v0/add?pin=true&wrap-with-directory=true';

/**
 * Bounds one add, response included, so a stalled IPFS node fails the caller
 * (which can retry) instead of holding it until its own timeout.
 */
export const IPFS_UPLOAD_TIMEOUT_MS = 120_000;

function getDirectoryUploadPath(): string {
  return process.env.IPFS_API_UPLOAD_PATH ?? DEFAULT_DIRECTORY_UPLOAD_PATH;
}

// Single files use the configured add path without the wrapping directory.
function getFileUploadPath(): string {
  const directoryPath = getDirectoryUploadPath();
  const queryStart = directoryPath.indexOf('?');
  if (queryStart < 0) {
    return directoryPath;
  }
  const params = new URLSearchParams(directoryPath.slice(queryStart + 1));
  params.delete('wrap-with-directory');
  const query = params.toString();
  const path = directoryPath.slice(0, queryStart);
  return query ? `${path}?${query}` : path;
}

/**
 * The add path of the fixed CID profile (ipfs-fixed-profile-cid.ts): CIDv1,
 * raw leaves and 262,144-byte chunks. kubo's defaults give the rest of the
 * profile: sha2-256 and the balanced layout with 174 links per node.
 */
function getFixedCidProfileUploadPath(): string {
  const filePath = getFileUploadPath();
  const queryStart = filePath.indexOf('?');
  const path = queryStart < 0 ? filePath : filePath.slice(0, queryStart);
  const params = new URLSearchParams(
    queryStart < 0 ? '' : filePath.slice(queryStart + 1)
  );
  params.set('pin', 'true');
  params.set('cid-version', '1');
  params.set('raw-leaves', 'true');
  params.set('chunker', `size-${IPFS_FIXED_PROFILE_CHUNK_BYTES}`);
  return `${path}?${params.toString()}`;
}

function uploadUrl(value: string, base?: URL): URL {
  try {
    const target = new URL(value, base);
    if (target.protocol === 'http:' || target.protocol === 'https:') {
      return target;
    }
  } catch {
    // Do not include an endpoint or Location with userinfo in the error.
  }
  throw new Error('Invalid IPFS upload URL');
}

// Native fetch rejects URL credentials. Accept them from the configured
// endpoint only, then keep the header within that exact origin.
function uploadHeaders(url: URL): Headers | undefined {
  if (!url.username && !url.password) return undefined;
  try {
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const basic = Buffer.from(`${user}:${password}`).toString('base64');
    return new Headers({ Authorization: `Basic ${basic}` });
  } catch {
    throw new Error('Invalid IPFS endpoint encoding');
  } finally {
    url.username = '';
    url.password = '';
  }
}

// Reissue a redirected POST so fetch generates a matching boundary for each
// form. Keep one deadline for the whole add, including the response body.
async function postMultipart(
  endpoint: string,
  form: FormData,
  signal: AbortSignal
): Promise<Response> {
  let url = uploadUrl(endpoint);
  const headers = uploadHeaders(url);
  let post = true;
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url.href, {
      headers,
      method: post ? 'POST' : 'GET',
      body: post ? form : undefined,
      redirect: 'manual',
      signal
    });
    const location = response.headers.get('location');
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    await response.body?.cancel();
    if (redirects >= 20) {
      throw new Error('Too many IPFS upload redirects');
    }
    const target = uploadUrl(location, url);
    if (target.username || target.password) {
      throw new Error('Unexpected IPFS redirect userinfo');
    }
    if (target.origin !== url.origin) {
      throw new Error('IPFS upload redirected to a different origin');
    }
    if ([301, 302, 303].includes(response.status)) {
      post = false;
    }
    url = target;
  }
}

export class IpfsFileUploader {
  private readonly logger = Logger.get(this.constructor.name);

  public async uploadDirectory({
    files
  }: {
    files: IpfsDirectoryFile[];
  }): Promise<{
    cid: string;
    url: string;
    files: Record<string, string>;
  }> {
    const cid = await this.add(files, getDirectoryUploadPath());
    const rootUrl = `ipfs://${cid}`;
    const fileUrls = files.reduce(
      (acc, file) => {
        acc[file.fileName] = `${rootUrl}/${encodeURIComponent(file.fileName)}`;
        return acc;
      },
      {} as Record<string, string>
    );
    this.logger.info(`Uploaded attachment bundle to IPFS cid=${cid}`);
    return {
      cid,
      url: rootUrl,
      files: fileUrls
    };
  }

  /**
   * Adds and pins one file on its own, without a wrapping directory. The add
   * response then has a single entry, the file itself, whose hash is the CID.
   */
  public async uploadFile(file: IpfsDirectoryFile): Promise<{
    cid: string;
    url: string;
  }> {
    const cid = await this.add([file], getFileUploadPath());
    this.logger.info(`Uploaded file to IPFS cid=${cid}`);
    return { cid, url: `ipfs://${cid}` };
  }

  /**
   * Adds and pins one file on its own under the fixed CID profile, so its CID
   * is the one `ipfsFixedProfileCid` computes from the same bytes. The caller
   * compares the two: a node set up with other import defaults answers with
   * another CID.
   */
  public async uploadFileWithFixedCidProfile(file: IpfsDirectoryFile): Promise<{
    cid: string;
    url: string;
  }> {
    const cid = await this.add([file], getFixedCidProfileUploadPath());
    this.logger.info(
      `Uploaded file to IPFS under the fixed profile cid=${cid}`
    );
    return { cid, url: `ipfs://${cid}` };
  }

  private async add(
    files: IpfsDirectoryFile[],
    uploadPath: string
  ): Promise<string> {
    const apiEndpoint = process.env.IPFS_API_ENDPOINT;
    if (!apiEndpoint) {
      throw new Error('IPFS_API_ENDPOINT not configured');
    }

    const form = new FormData();
    for (const file of files) {
      // Blob already snapshots the bytes. Do not copy a large upload twice.
      const bytes = file.fileBuffer;
      const view =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Uint8Array.from(bytes);
      const part = new Blob([view], { type: file.contentType });
      form.append('file', part, file.fileName);
    }

    const response = await postMultipart(
      `${apiEndpoint.replace(/\/$/, '')}${uploadPath}`,
      form,
      AbortSignal.timeout(IPFS_UPLOAD_TIMEOUT_MS)
    );

    const body = await response.text();
    if (!response.ok) {
      throw new Error(
        `IPFS upload failed with status ${response.status}: ${body.slice(0, 500)}`
      );
    }

    return this.extractRootCid(this.extractItems(body));
  }

  private extractItems(responseBody: string): Record<string, unknown>[] {
    return responseBody
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((it): it is Record<string, unknown> => it !== null);
  }

  private extractRootCid(items: Record<string, unknown>[]): string {
    const reversedItems = [...items].reverse();
    for (const candidate of reversedItems) {
      const cid = candidate.Hash ?? candidate.cid ?? candidate.Cid;
      if (typeof cid === 'string' && cid.trim()) {
        return cid.trim();
      }
    }
    throw new Error(`Unable to extract CID from IPFS response`);
  }
}

export const ipfsFileUploader = new IpfsFileUploader();
