import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import {
  DropMediaUploadPurpose,
  DropMediaUploadSource,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import { isAcceptedMediaUrl } from '@/constants/media';
import { legacyIdOf } from '@/waves-chain-mirror/waves-chain-mirror.ids';
import type { WavesChainObjectsDb } from '@/waves-chain-mirror/waves-chain-mirror.objects.db';
import {
  checkedWaveRequest,
  type WaveDocument
} from '@/waves-chain-mirror/waves-chain-mirror.waves';
import type { RequestContext } from '@/request.context';
import { word } from './wave-completed-display';
import { UpdateWaveHubSchema } from './wave-hub.schemas';

type Ref = { groupId: string; version: number };
export interface DisplayPolicy {
  controller: string;
  postGroup?: Ref;
  adminGroup?: Ref;
}
const ZERO = '0x' + '0'.repeat(64);

async function displayGroups(
  p: DisplayPolicy,
  doc: WaveDocument,
  objects: WavesChainObjectsDb,
  ctx: RequestContext
) {
  const admin = p.adminGroup,
    post = p.postGroup;
  if (
    !admin ||
    !post ||
    !word(admin.groupId) ||
    !word(post.groupId) ||
    admin.version !== 0 ||
    post.version !== 0
  )
    return null;
  const groups = {
    visibility: null,
    admin: null as string | null,
    chat: null as string | null
  };
  const ids = Array.from(
    new Set(
      [admin.groupId, ...(doc.chat.enabled ? [post.groupId] : [])].filter(
        (id) => id !== ZERO
      )
    )
  );
  if (!ids.length) return groups;
  const mapped = await chainIdResolver.toSiteIds('group', ids, ctx);
  if (ids.some((id) => !mapped.get(id))) return null;
  const [records, rows] = await Promise.all([
    objects.mirroredGroups(ids),
    objects.groupRows(Array.from(mapped.values()))
  ]);
  for (const id of ids) {
    const site = mapped.get(id)!;
    const group = rows.get(site);
    const record = records.get(id);
    if (
      !group ||
      group.is_direct_message ||
      group.is_private ||
      !group.visible ||
      (record && record.groupId !== site) ||
      (id === site && !record?.version)
    )
      return null;
  }
  groups.admin = mapped.get(admin.groupId) ?? null;
  if (doc.chat.enabled) groups.chat = mapped.get(post.groupId) ?? null;
  return groups;
}

/** Only neutral sanitized image keys created by the Wave multipart path.
 * A URL on the same origin alone could name unrelated media. */
async function verifiedPicture(
  url: string,
  author: string,
  waveId: string,
  ctx: RequestContext
) {
  if (
    !isAcceptedMediaUrl(url) ||
    (!word(author) && legacyIdOf(author) !== author)
  )
    return;
  const path = new URL(url);
  const prefix = '/waves/author_' + author + '/';
  if (!path.pathname.startsWith(prefix) || url !== path.origin + path.pathname)
    return;
  const match = /^([a-f0-9-]{36})\.(jpe?g|png|gif|webp)$/.exec(
    path.pathname.slice(prefix.length)
  );
  if (!match || legacyIdOf(match[1]) !== match[1]) return;
  const upload = await dropMediaUploadsDb.findById(match[1], ctx.connection);
  const mime = match[2] === 'jpg' ? 'jpeg' : match[2];
  if (
    upload &&
    upload.id === match[1] &&
    upload.profile_id === author &&
    upload.source === DropMediaUploadSource.WAVE &&
    upload.purpose === DropMediaUploadPurpose.CHAT &&
    upload.status === DropMediaUploadStatus.READY &&
    upload.sanitizer_enqueued_at &&
    upload.completed_at &&
    upload.declared_mime_type === 'image/' + mime &&
    upload.public_url === url &&
    upload.public_key === path.pathname.slice(1) &&
    (!upload.wave_id || upload.wave_id === waveId) &&
    !upload.drop_id
  )
    return url;
}

/** Called after current-branch visibility, moderation and document integrity
 * checks. Validate the same fields as the mirror, never project the raw doc. */
export async function waveDisplayFields(input: {
  policy: DisplayPolicy;
  doc: WaveDocument;
  author: string;
  waveId: string;
  creating: boolean;
  objects: WavesChainObjectsDb;
  ctx: RequestContext;
}): Promise<{ name?: string; picture?: string }> {
  const { policy, doc, author, waveId, creating, objects, ctx } = input;
  if (!creating) {
    const names = await chainIdResolver.toSiteIds(
      'identity',
      [policy.controller],
      ctx
    );
    if (names.get(policy.controller) !== author) return {};
  }
  const groups = await displayGroups(policy, doc, objects, ctx);
  if (!groups) return {};
  const checked = checkedWaveRequest({
    doc,
    chatEnabled: doc.chat.enabled,
    groups,
    parentWaveId: creating ? doc.parentWave : null
  });
  if (!checked.ok) return {};
  const { name, picture } = checked.request;
  if (
    !name.trim() ||
    /[\u2028-\u202e\u2066-\u2069<>]/.test(name) ||
    Array.from(name).some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    }) ||
    UpdateWaveHubSchema.validate({ name }).error
  )
    return {};
  const image =
    picture &&
    !checked.dropped.includes('picture') &&
    !UpdateWaveHubSchema.validate({ picture }).error
      ? await verifiedPicture(picture, author, waveId, ctx)
      : undefined;
  return image ? { name, picture: image } : { name };
}
