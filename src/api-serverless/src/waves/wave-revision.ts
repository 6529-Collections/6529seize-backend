import { waveDisplayFields, type DisplayPolicy } from './wave-revision-display';
import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import type { ChainReadStamp } from '@/chain-gateway/chain-gateway.types';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { prePublicationModerationService } from '@/content-moderation/pre-publication-moderation.service';
import { dbSupplier } from '@/sql-executor';
import { WavesChainMirrorDb } from '@/waves-chain-mirror/waves-chain-mirror.db';
import { WavesChainObjectsDb } from '@/waves-chain-mirror/waves-chain-mirror.objects.db';
import {
  DOC_CLASS,
  StoredDocuments
} from '@/waves-chain-mirror/waves-chain-mirror.docs';
import {
  legacyIdOf,
  waveDescriptionDropId
} from '@/waves-chain-mirror/waves-chain-mirror.ids';
import {
  checkedWaveRequest,
  parseWaveDocument
} from '@/waves-chain-mirror/waves-chain-mirror.waves';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { getWaveReadContextProfileId } from './wave-access.helpers';
import { wavesApiDb } from './waves.api.db';
import { assertWaveVisible } from './wave-rep.handlers';
import { word } from './wave-completed-display';
import {
  ApiCompletedWaveSiteStateEnum as SiteState,
  type ApiCompletedWave
} from '@/api/generated/models/ApiCompletedWave';
import type { RequestContext } from '@/request.context';
import { NotFoundException } from '@/exceptions';

const mirror = new WavesChainMirrorDb(dbSupplier);
const objects = new WavesChainObjectsDb(dbSupplier);
const ZERO = '0x' + '0'.repeat(64);
interface Policy extends DisplayPolicy {
  waveId: string;
  legacyId: string | null;
  origin: string;
  status: string;
  type: string;
  membersOnly: boolean;
  readGroup: { groupId: string; version: number };
  metadataCid: string;
  policyVersion: number;
}

function available(ok: unknown): asserts ok {
  if (!ok) throw new NotFoundException('Wave unavailable');
}
function coherent(ok: unknown): asserts ok {
  if (!ok) throw new Error('Incomplete Wave revision');
}

async function head<T>(path: string, network: string, stamp?: ChainReadStamp) {
  const reply = await gateway.read<T>(path, {}, { at: 'head', network });
  available(reply);
  const read = reply.read;
  coherent(
    !reply.next &&
      read.at === 'head' &&
      word(read.root) &&
      read.network === network &&
      Number.isSafeInteger(read.height) &&
      read.height > 0 &&
      read.height === read.headHeight &&
      read.finalizedHeight <= read.height &&
      (!stamp || (read.root === stamp.root && read.height === stamp.height))
  );
  return reply;
}
async function publicPolicy(
  id: string,
  network: string,
  stamp?: ChainReadStamp
) {
  const result = await head<Policy>('/v1/waves/' + id, network, stamp);
  const p = result.data;
  available(
    p.waveId === id &&
      p.type === 'chat' &&
      p.status === 'open' &&
      p.membersOnly === false &&
      p.readGroup?.groupId === ZERO &&
      p.readGroup.version === 0 &&
      p.controller !== ZERO &&
      word(p.controller) &&
      Number.isSafeInteger(p.policyVersion) &&
      p.policyVersion > 0 &&
      ((p.origin === 'native' && p.legacyId === null) ||
        (p.origin === 'legacy' && legacyIdOf(p.legacyId) !== null))
  );
  return result;
}

async function resolve(id: string, ctx: RequestContext) {
  if (word(id) && id !== ZERO) return id;
  available(legacyIdOf(id) === id);
  const mapped = (await chainIdResolver.toChainIds('wave', [id], ctx)).get(id);
  available(word(mapped) && mapped !== ZERO);
  return mapped;
}

async function checkParent(
  id: string,
  creator: string | null,
  read: ChainReadStamp,
  ctx: RequestContext
) {
  const parent = await assertWaveVisible(id, ctx);
  available(
    parent.id === id &&
      !parent.is_direct_message &&
      parent.visibility_group_id === null &&
      parent.parent_wave_id === null
  );
  const chain = await resolve(id, ctx);
  const { data } = await publicPolicy(chain, read.network, read);
  available((data.legacyId ?? chain) === id);
  if (creator) {
    // Confirm the relationship, never grant management or access from this answer.
    const rights = await head<{
      waveId: string;
      principalId: string;
      isManager: boolean;
    }>('/v1/waves/' + chain + '/rights/' + creator, read.network, read);
    available(
      rights.data.waveId === chain &&
        rights.data.principalId === creator &&
        rights.data.isManager === true
    );
  }
}

async function checkCreation(
  p: Policy,
  read: ChainReadStamp,
  indexHeight: number,
  ctx: RequestContext
) {
  // A missing site row alone is not evidence of creation. Require the first
  // immutable policy write on this branch, never resurrect an old deleted Wave.
  available(p.origin === 'native' && p.policyVersion === 1);
  const page = await gateway.getCompletedChanges(
    Math.max(1, indexHeight - 31),
    { network: read.network, families: ['0x0502'] }
  );
  coherent(
    page.head &&
      page.read.root === read.root &&
      page.read.height === read.height &&
      page.read.network === read.network &&
      page.read.at === 'head'
  );
  available(
    [...page.blocks, ...page.head].some(
      (block) =>
        block.complete &&
        block.records.some(
          (r) =>
            r.family === '0x0502' &&
            r.keyFields?.waveId === p.waveId &&
            Number(r.keyFields.version) === 1 &&
            r.value &&
            r.writer?.kind === 'tx' &&
            word(r.writer.txId) &&
            Number(r.writer.opType) === 0x0501
        )
    )
  );
  const author = (
    await chainIdResolver.toSiteIds('identity', [p.controller], ctx)
  ).get(p.controller);
  available(author);
  return author;
}

async function moderation(dropId: string, author: string, ctx: RequestContext) {
  available(!(await objects.descriptionHold(dropId)));
  const rows = await contentModerationDb.getPresentations(
    [{ id: dropId, author_id: author }],
    getWaveReadContextProfileId(ctx.authenticationContext),
    ctx.connection
  );
  const row = rows[dropId];
  available(
    row?.moderation.can_view &&
      row.moderation.status === 'VISIBLE' &&
      !row.viewer.author_blocked &&
      !row.viewer.drop_hidden
  );
}

async function documentOf(cid: string) {
  available(/^0x01551220[0-9a-f]{64}$/.test(cid));
  const bytes = await new StoredDocuments(mirror, gateway, false).get(
    cid,
    DOC_CLASS.WAVE
  );
  available(bytes);
  const parsed = parseWaveDocument(bytes);
  available(parsed.ok);
  // Do not let a malformed parent silently parse as top-level.
  const raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  available(
    raw.parent_wave == null ||
      (typeof raw.parent_wave === 'string' &&
        raw.parent_wave.length > 0 &&
        parsed.doc.parentWave === raw.parent_wave)
  );
  const doc = parsed.doc;
  const validated = checkedWaveRequest({
    doc,
    chatEnabled: doc.chat.enabled,
    parentWaveId: doc.parentWave,
    groups: { visibility: null, admin: null, chat: null }
  });
  available(validated.ok);
  return doc;
}

/** A revision receipt only. No unmoderated name, picture, description,
 * controller, group or permission is projected into the site Wave. */
export async function completedWave(
  id: string,
  ctx: RequestContext
): Promise<ApiCompletedWave> {
  const network = expectedChainNetwork();
  coherent(word(network) && isWavesSwitchedOn());
  const chain = await resolve(id, ctx);
  const { data: p, read } = await publicPolicy(chain, network);
  const siteId = p.legacyId ?? chain;
  available(id === chain || siteId === id);
  const site = await wavesApiDb.findWaveById(siteId, ctx.connection);
  if (site) {
    available(
      site.id === siteId &&
        !site.is_direct_message &&
        site.visibility_group_id === null
    );
    await assertWaveVisible(siteId, ctx);
  }
  const [state, headStatus, records] = await Promise.all([
    mirror.loadState(),
    gateway.getHead(),
    objects.mirroredWaves([chain])
  ]);
  coherent(
    state.network === network &&
      !state.fullRunning &&
      !state.lastError &&
      state.indexHeight !== null &&
      state.indexHeight > 0 &&
      read.finalizedHeight >= state.indexHeight &&
      headStatus.ready &&
      headStatus.network === network &&
      read.finalizedHeight >= headStatus.finalizedHeight
  );
  const record = records.get(chain);
  available(!record || (!record.held && record.waveId === siteId));
  let status = SiteState.Creating;
  const dropId = site?.description_drop_id ?? waveDescriptionDropId(chain);
  if (!site) available(!record);
  const author =
    site?.created_by ?? (await checkCreation(p, read, state.indexHeight, ctx));
  available(author && dropId);
  await moderation(dropId, author, ctx);
  if (site) {
    // written is the exact waveWrittenKey tuple persisted by the mirror.
    const written: unknown = record?.written
      ? JSON.parse(record.written)
      : null;
    coherent(
      written === null || (Array.isArray(written) && written.length === 7)
    );
    const previous = written ? written[0] : p.origin === 'legacy' ? 1 : null;
    if (written && previous === p.policyVersion) {
      coherent(
        written[1] === p.metadataCid &&
          written[2] === p.controller &&
          written[3] === p.status &&
          written[4] === null
      );
    }
    coherent(
      Number.isSafeInteger(previous) &&
        previous > 0 &&
        previous <= p.policyVersion
    );
    status =
      previous === p.policyVersion ? SiteState.Current : SiteState.Updating;
    if (site.parent_wave_id)
      await checkParent(site.parent_wave_id, null, read, ctx);
  }
  let display = {};
  if (status !== SiteState.Current) {
    const doc = await documentOf(p.metadataCid);
    if (!site && doc.parentWave)
      await checkParent(doc.parentWave, p.controller, read, ctx);
    available(
      await prePublicationModerationService.canDisplaySubmission({
        operation: 'CREATE',
        dropId,
        waveId: siteId,
        authorProfileId: author,
        title: doc.name,
        parts: doc.description
      })
    );
    display = await waveDisplayFields({
      policy: p,
      doc,
      author,
      waveId: siteId,
      creating: !site,
      objects,
      ctx
    });
  }
  // getHead() may carry a monotonic height floor through a valid rollback.
  // Compare a fresh uncached policy stamp, including the same-height fork case.
  const latest = await head<Policy>('/v1/waves/' + chain, network, read);
  coherent(latest.read.finalizedHeight >= read.finalizedHeight);
  return {
    ...display,
    wave_id: siteId,
    chain_id: chain,
    root: read.root,
    height: read.height,
    policy_version: p.policyVersion,
    site_state: status
  };
}
