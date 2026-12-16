import { Request, Response } from 'express';
import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiIdentityContentBlock } from '@/api/generated/models/ApiIdentityContentBlock';
import {
  ApiIdentityContentUploadResult,
  ApiIdentityContentUploadResultStatusEnum
} from '@/api/generated/models/ApiIdentityContentUploadResult';
import {
  AddIdentityContentBlockRequest,
  GetIdentityContentBlocksRequest,
  GetIdentityContentCapabilitiesRequest,
  GetIdentityContentCapabilitiesResponse,
  GetIdentityContentDenylistRequest,
  GetIdentityContentImageRequest,
  RemoveIdentityContentBlockRequest,
  UploadIdentityContentDocumentRequest,
  UploadIdentityContentImageRequest
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { appFeatures } from '@/app-features';
import { assertModerationDeveloper } from '@/content-moderation/moderation-developer-access';
import {
  IDENTITY_CONTENT_BLOCK_REASONS,
  IdentityContentBlockEntity
} from '@/entities/IIdentityContent';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { identityContentDb } from '@/identity-content/identity-content.db';
import {
  IdentityContentIntake,
  INTAKE_IMAGE_TYPES,
  IntakeAnswer
} from '@/identity-content/identity-content-intake';
import { IpfsAddPinner } from '@/identity-content/ipfs-add-pinner';
import { rawCidText } from '@/identity-content/raw-cid';
import { exportBlockList } from '@/identity-content/block-list-export';
import {
  imageGateway,
  pinEndpoint,
  publishesDenylist,
  readPinnedImage,
  screeningGate,
  uploadCapabilities
} from '@/identity-content/content-services';
import { RequestContext } from '@/request.context';
import { Timer } from '@/time';

/** One add from the API: well inside the gateway's 29 s, never retried. */
const API_ADD_TIMEOUT_MS = 15_000;

/** What each intake refusal says; the code is the key in upper case. */
const INTAKE_ERRORS: Record<string, string> = {
  bad_type: 'The file must be a PNG, JPEG, WebP or GIF image of that type',
  empty: 'The file is empty',
  too_large: 'The file is too large',
  bad_image: 'The image could not be read',
  metadata: 'The image still carries metadata',
  not_a_profile_doc: 'The file is not a profile document',
  not_your_identity: 'The document is for another identity',
  unscreened_image:
    'The document names pictures that have not passed screening',
  refused: 'Screening refused the content',
  blocked: 'The content is on the block list',
  too_many: 'Too many uploads in the last hour',
  screening_unavailable:
    'Uploads are closed until screening is available; nothing was stored',
  store_unavailable: 'The content could not be stored; nothing was kept'
};

const imageSchema = Joi.object<{ content_type: string; data: string }>({
  content_type: Joi.string()
    .valid(...INTAKE_IMAGE_TYPES)
    .required(),
  data: Joi.string().base64({ paddingRequired: true }).allow('').required()
})
  .unknown(false)
  .required();

const documentSchema = Joi.object<{ data: string }>({
  data: Joi.string().base64({ paddingRequired: true }).allow('').required()
})
  .unknown(false)
  .required();

const blockSchema = Joi.object<{
  cid: string;
  reason: string;
  note?: string | null;
}>({
  cid: Joi.string().trim().max(100).required(),
  reason: Joi.string()
    .valid(...IDENTITY_CONTENT_BLOCK_REASONS)
    .required(),
  note: Joi.string().trim().max(500).allow(null, '').optional()
})
  .unknown(false)
  .required();

async function context(
  req: Request<any, any, any, any, any>
): Promise<RequestContext> {
  if (!appFeatures.isIdentityContentApiEnabled()) {
    throw new CustomApiCompliantException(
      503,
      'Identity content routes are off',
      'IDENTITY_CONTENT_OFF'
    );
  }
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  return {
    timer,
    authenticationContext: await getAuthenticationContext(req, timer)
  };
}

/** The uploader's own profile id; proxies may not upload. */
async function uploader(
  req: Request<any, any, any, any, any>
): Promise<string> {
  const auth = (await context(req)).authenticationContext!;
  const profileId = auth.getActingAsId();
  if (
    !auth.isUserFullyAuthenticated() ||
    auth.isAuthenticatedAsProxy() ||
    !profileId
  ) {
    throw new ForbiddenException('Uploading needs your own profile');
  }
  return profileId;
}

function intake(): IdentityContentIntake {
  const endpoint = pinEndpoint();
  return new IdentityContentIntake({
    db: identityContentDb,
    gate: screeningGate(),
    // A new pinner per upload, so one upload never waits on another's.
    pinner: endpoint
      ? new IpfsAddPinner({
          endpoint,
          timeoutMs: API_ADD_TIMEOUT_MS,
          retryWaitsMs: []
        })
      : null,
    principalOf: (profileId) => identityContentDb.principalOfProfile(profileId)
  });
}

/**
 * The intake's answer as the response: the body for 200 and 202, an API
 * error for the rest.
 */
export function respond(
  req: Request<any, any, any, any, any>,
  answer: IntakeAnswer
): ApiIdentityContentUploadResult {
  if (answer.status === 200) {
    return {
      ...answer.body,
      status: ApiIdentityContentUploadResultStatusEnum.Stored
    };
  }
  if (answer.status === 202) {
    req.res?.status(202);
    return { status: ApiIdentityContentUploadResultStatusEnum.Held };
  }
  const { error, blocks, keys } = answer.body;
  const details: Record<string, string> = {};
  if (blocks?.length) details.blocks = blocks.join(',');
  if (keys?.length) details.keys = keys.join(',');
  throw new CustomApiCompliantException(
    answer.status,
    INTAKE_ERRORS[error] ?? error,
    error.toUpperCase(),
    details
  );
}

export async function handleUploadIdentityContentImage(
  req: UploadIdentityContentImageRequest
): Promise<ApiIdentityContentUploadResult> {
  const profileId = await uploader(req);
  const body = getValidatedByJoiOrThrow(req.body, imageSchema);
  return respond(
    req,
    await intake().submitImage({
      profileId,
      contentType: body.content_type,
      bytes: Buffer.from(body.data, 'base64')
    })
  );
}

export async function handleUploadIdentityContentDocument(
  req: UploadIdentityContentDocumentRequest
): Promise<ApiIdentityContentUploadResult> {
  const profileId = await uploader(req);
  const body = getValidatedByJoiOrThrow(req.body, documentSchema);
  return respond(
    req,
    await intake().submitDoc({
      profileId,
      bytes: Buffer.from(body.data, 'base64')
    })
  );
}

function toApiBlock(row: IdentityContentBlockEntity): ApiIdentityContentBlock {
  return {
    cid: row.cid,
    reason: row.reason,
    note: row.note ?? null,
    added_by: row.added_by,
    added_at: Number(row.added_at),
    removed_by: row.removed_by ?? null,
    removed_at: row.removed_at === null ? null : Number(row.removed_at)
  };
}

function cidOrThrow(value: string): string {
  const cid = rawCidText(value);
  if (!cid) {
    throw new BadRequestException(
      'The CID must be a raw CIDv1 (bafkrei...) or its chain hex (0x01551220...)'
    );
  }
  return cid;
}

async function blockAfter(cid: string): Promise<ApiIdentityContentBlock> {
  const row = await identityContentDb.findBlock(cid);
  if (!row) throw new NotFoundException('The CID is not on the block list');
  return toApiBlock(row);
}

export async function handleGetIdentityContentBlocks(
  req: GetIdentityContentBlocksRequest
): Promise<ApiIdentityContentBlock[]> {
  await assertModerationDeveloper(await context(req));
  return (await identityContentDb.listBlocks()).map(toApiBlock);
}

export async function handleAddIdentityContentBlock(
  req: AddIdentityContentBlockRequest
): Promise<ApiIdentityContentBlock> {
  const moderator = await assertModerationDeveloper(await context(req));
  const body = getValidatedByJoiOrThrow(req.body, blockSchema);
  const cid = cidOrThrow(body.cid);
  const added = await identityContentDb.addBlock({
    cid,
    reason: body.reason,
    note: body.note || null,
    added_by: moderator,
    added_at: Date.now()
  });
  if (!added) {
    throw new CustomApiCompliantException(
      409,
      'The CID is on the block list already',
      'ALREADY_BLOCKED'
    );
  }
  return blockAfter(cid);
}

export async function handleRemoveIdentityContentBlock(
  req: RemoveIdentityContentBlockRequest
): Promise<ApiIdentityContentBlock> {
  const moderator = await assertModerationDeveloper(await context(req));
  const cid = cidOrThrow(req.params.cid);
  if (!(await identityContentDb.removeBlock(cid, moderator, Date.now()))) {
    throw new NotFoundException('The CID is not on the block list');
  }
  return blockAfter(cid);
}

export async function handleGetIdentityContentCapabilities(
  req: GetIdentityContentCapabilitiesRequest
): Promise<GetIdentityContentCapabilitiesResponse> {
  req.res?.setHeader('Cache-Control', 'no-store');
  return uploadCapabilities();
}

function unavailable(): never {
  throw new CustomApiCompliantException(
    503,
    'Identity content unavailable',
    'IDENTITY_CONTENT_UNAVAILABLE'
  );
}

let denylist: { text: string; expires: number } | undefined;
export async function handleGetIdentityContentDenylist(
  _req: GetIdentityContentDenylistRequest,
  res: Response<string>
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (!publishesDenylist()) unavailable();
  const now = Date.now();
  if (!denylist || denylist.expires <= now) {
    const sequence = await identityContentDb.blockSequence();
    const list = exportBlockList(await identityContentDb.activeBlocks(), {
      name: '6529',
      sequence
    });
    denylist = { text: list.bytes.toString('utf8'), expires: now + 15_000 };
  }
  res.type('text/plain').send(denylist.text);
}

async function assertImageAvailable(cid: string): Promise<void> {
  if ((await identityContentDb.blockedOf([cid])).has(cid)) {
    throw new CustomApiCompliantException(
      451,
      INTAKE_ERRORS.blocked,
      'BLOCKED'
    );
  }
  if (!(await identityContentDb.passedUpload(cid))) {
    throw new NotFoundException('No screened image is available');
  }
}

export async function handleGetIdentityContentImage(
  req: GetIdentityContentImageRequest,
  res: Response<Buffer>
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  const endpoint = imageGateway();
  if (!publishesDenylist() || !endpoint) unavailable();
  if (req.query.format !== 'raw')
    throw new BadRequestException('Expected raw image format');
  const cid = cidOrThrow(req.params.cid);
  await assertImageAvailable(cid);
  const bytes = await readPinnedImage(endpoint, cid);
  if (!bytes) unavailable();
  // A moderator may have removed the image during the store read.
  await assertImageAvailable(cid);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type('application/octet-stream').send(bytes);
}
