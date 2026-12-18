import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import type {
  ChainFeedBlock,
  ChainReadStamp
} from '@/chain-gateway/chain-gateway.types';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { prePublicationModerationService } from '@/content-moderation/pre-publication-moderation.service';
import { isAcceptedMediaUrl } from '@/constants/media';
import { dbSupplier } from '@/sql-executor';
import { WavesChainMirrorDb } from '@/waves-chain-mirror/waves-chain-mirror.db';
import {
  checkEntryManifest,
  DOC_CLASS,
  StoredDocuments
} from '@/waves-chain-mirror/waves-chain-mirror.docs';
import {
  entryCheckReads,
  ParticipationEntryChecker
} from '@/waves-chain-mirror/waves-chain-mirror.entry-checks';
import { moderationSubjectId } from '@/waves-chain-mirror/waves-chain-mirror.gate';
import {
  nativeEntryContent,
  participationRulesOf,
  type NativeEntryContent
} from '@/waves-chain-mirror/waves-chain-mirror.native-entries';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { getWaveReadContextProfileId } from '@/api/waves/wave-access.helpers';
import {
  verifiedRankings,
  pendingScore,
  sameHead,
  type PendingCompetition
} from './wave-pending-entries-scores';
import { word } from '@/api/waves/wave-completed-display';
import type { ApiWavePendingEntry } from '@/api/generated/models/ApiWavePendingEntry';
import type { ApiWavePendingEntries } from '@/api/generated/models/ApiWavePendingEntries';
import type { RequestContext } from '@/request.context';
import { COMPETITIONS_TABLE, DROPS_TABLE } from '@/constants';

const mirror = new WavesChainMirrorDb(dbSupplier);
const reads = entryCheckReads(dbSupplier);
const checker = new ParticipationEntryChecker(reads);
const SUBMISSION_CREATE = 0x0604;
const VOTE = 0x0606;
const LOOKBACK = 32;
const MAX_CANDIDATES = 64;
const MAX_FEED_RECORDS = 1024;
// The alias query can include the same list twice. Keep it below the SQL budget.
const DECISIONS_PER_QUERY = 64;

type Creation = { id: string; time: number; decisionId: string };

type Candidate = {
  entryId: string;
  score?: unknown;
  total?: unknown;
  author: string;
  decisionId: string;
  contentCid: string;
  manifestHash: string;
  createdMs: number;
};

function requireView(ok: unknown): asserts ok {
  if (!ok) throw new Error('Incomplete Wave submission view');
}

/** A creation committed in a canonical block. Ordinary votes also touch
 * Entry rows. An edit is never a fresh drop, even on a later block. */
export function createdEntries(blocks: readonly ChainFeedBlock[]) {
  const created = new Map<string, Creation>();
  let scanned = 0;
  const edits = new Set<string>();
  for (const block of blocks) {
    scanned += block.records.length;
    requireView(block.complete === true && scanned <= MAX_FEED_RECORDS);
    for (const row of block.records) {
      const id = row.keyFields?.entryId;
      requireView(word(id));
      if (row.family.toLowerCase() === '0x0617') {
        edits.add(id);
        const next = row.valueFields?.next;
        requireView(word(next));
        edits.add(next);
      } else if (row.value === null) {
        created.delete(id);
      } else if (
        row.family.toLowerCase() === '0x0603' &&
        row.writer?.kind === 'tx' &&
        word(row.writer.txId)
      ) {
        const op = Number(row.writer.opType);
        // A vote may be the last writer in the creation block.
        if (op === VOTE) {
          const ms = row.valueFields?.createdMs;
          if (created.has(id) || (ms != null && Number(ms) !== block.time))
            continue;
        } else if (op !== SUBMISSION_CREATE) {
          continue;
        }
        const decisionId = row.valueFields?.decisionId;
        requireView(word(decisionId));
        const previous = created.get(id);
        requireView(
          !previous ||
            (previous.time === block.time && previous.decisionId === decisionId)
        );
        created.set(id, { id, time: block.time, decisionId });
      }
    }
  }
  edits.forEach((id) => created.delete(id));
  return Array.from(created.values());
}

// Scope the expensive entry and content reads to published Decisions of this
// Wave. The feed is network-wide and can contain unrelated busy Waves.
async function publishedDecisions(
  creators: Creation[],
  waveId: string,
  ctx: RequestContext,
  deadline: number
) {
  const decisions = Array.from(new Set(creators.map((c) => c.decisionId)));
  const allowed = new Map<string, PendingCompetition>();
  for (let i = 0; i < decisions.length; i += DECISIONS_PER_QUERY) {
    requireView(Date.now() < deadline);
    const aliases = await chainIdResolver.toSiteIds(
      'competition',
      decisions.slice(i, i + DECISIONS_PER_QUERY),
      ctx
    );
    if (!aliases.size) continue;
    const rows = await dbSupplier().execute<PendingCompetition>(
      `select id, chain_id, config_version, type, execution_mode, legacy_wave_id,
        participation_config, voting_config, decision_config, presentation_config from ${COMPETITIONS_TABLE}
       where wave_id=:waveId and lifecycle='PUBLISHED' and id in (:ids)`,
      { waveId, ids: Array.from(aliases.values()) }
    );
    const ids = new Map(rows.map((row) => [row.id, row]));
    aliases.forEach((id, decision) => {
      const found = ids.get(id);
      if (found) allowed.set(decision, found);
    });
  }
  return allowed;
}

async function loadCandidate(
  { id, time, decisionId }: Creation,
  stamp: ChainReadStamp
) {
  const a = await gateway.read<Candidate & { status: string; origin: string }>(
    '/v1/entries/' + id,
    {},
    { at: 'head', network: stamp.network }
  );
  requireView(
    a &&
      !a.next &&
      a.read.at === 'head' &&
      a.read.network === stamp.network &&
      a.read.height === stamp.height &&
      a.read.root === stamp.root
  );
  const entry = a.data;
  requireView(
    entry.entryId === id &&
      entry.decisionId === decisionId &&
      word(entry.author)
  );
  if (
    entry.status !== 'active' ||
    entry.origin !== 'native' ||
    entry.createdMs !== time
  )
    return null;
  return { ...entry, fresh: sameHead(stamp, a.read) };
}

async function imageOf(content: NativeEntryContent, author: string) {
  for (const part of content.parts) {
    for (const media of part.media) {
      if (
        !media.mediaUploadId ||
        !/^image\/(?:jpeg|jpg|png|gif|webp)$/.test(media.mimeType) ||
        !isAcceptedMediaUrl(media.url)
      )
        continue;
      const upload = await reads.mediaUpload(media.mediaUploadId);
      if (
        upload?.status === DropMediaUploadStatus.READY &&
        upload.profileId === author &&
        upload.publicUrl === media.url
      )
        return media.url;
    }
  }
  return null;
}

async function permitted(
  entry: Candidate,
  author: string,
  ctx: RequestContext
) {
  const key = moderationSubjectId(entry.entryId);
  const rows = await contentModerationDb.getPresentations(
    [entry.entryId, key].map((id) => ({ id, author_id: author })),
    getWaveReadContextProfileId(ctx.authenticationContext),
    ctx.connection
  );
  return [entry.entryId, key].every((id) => {
    const p = rows[id];
    return (
      p?.moderation.can_view &&
      p.moderation.status === 'VISIBLE' &&
      !p.viewer.author_blocked &&
      !p.viewer.drop_hidden
    );
  });
}

async function preview(
  entry: Candidate,
  competitionId: string,
  waveId: string,
  chainWaveId: string,
  ctx: RequestContext
): Promise<{
  data: ApiWavePendingEntry;
  weights: ReturnType<typeof pendingScore>;
} | null> {
  const context = await mirror.nativeEntryContext(competitionId, [
    entry.entryId
  ]);
  if (
    !context ||
    context.waveId !== waveId ||
    context.existing.has(entry.entryId)
  )
    return null;
  const rules = participationRulesOf(context.participation);
  if (rules.anonymous || context.participation.anonymous_submissions === 'true')
    return null;
  const author = (
    await chainIdResolver.toSiteIds('identity', [entry.author], ctx)
  ).get(entry.author);
  if (!author || !(await permitted(entry, author, ctx))) return null;
  if (
    !word(entry.manifestHash) ||
    !/^0x01551220[0-9a-f]{64}$/.test(entry.contentCid)
  )
    return null;
  const bytes = await new StoredDocuments(mirror, gateway, false).get(
    entry.contentCid,
    DOC_CLASS.ENTRY_MANIFEST
  );
  if (!bytes) return null;
  const checked = checkEntryManifest(bytes, entry);
  if (!checked.ok || checked.manifest.wave !== chainWaveId) return null;
  const content = nativeEntryContent(checked.manifest, { waveId, rules });
  if (!content.ok || content.content.collaboratorIds.length) return null;
  const validated = await checker.check({
    manifest: checked.manifest,
    content: content.content,
    authorProfileId: author,
    context: { ...context, competitionId }
  });
  if (!validated.ok) return null;
  const { title, parts } = validated.content;
  if (
    !(await prePublicationModerationService.canDisplaySubmission({
      operation: 'CREATE',
      dropId: moderationSubjectId(entry.entryId),
      waveId,
      authorProfileId: author,
      title,
      parts
    }))
  )
    return null;
  const text =
    parts
      .map((p) => p.content)
      .filter(Boolean)
      .join('\n') || null;
  const image_url = await imageOf(validated.content, author);
  if (!title && !text && !image_url) return null;
  const author_handle =
    (await reads.profileHandles([author])).get(author) ?? null;
  return {
    weights: pendingScore(entry, context.participation),
    data: {
      competition_id: competitionId,
      chain_id: entry.entryId,
      created_at: entry.createdMs,
      title,
      text,
      image_url,
      author_handle
    }
  };
}

async function batches<T, U>(
  items: readonly T[],
  fn: (item: T) => Promise<U>,
  deadline: number
): Promise<U[]> {
  const result: U[] = [];
  for (let i = 0; i < items.length; i += 4) {
    requireView(Date.now() < deadline);
    result.push(...(await Promise.all(items.slice(i, i + 4).map(fn))));
  }
  return result;
}

/** Never insert these items into the site feed or give them a serial number.
 * Rebuild on each read, including finalized blocks awaiting the site mirror. */
export async function pendingEntries(
  waveId: string,
  ctx: RequestContext,
  publicWave = false
): Promise<ApiWavePendingEntries> {
  const network = expectedChainNetwork();
  requireView(word(network) && isWavesSwitchedOn());
  const deadline = Date.now() + 4500;
  const state = await mirror.loadState();
  requireView(
    state.network === network &&
      !state.fullRunning &&
      !state.lastError &&
      state.indexHeight !== null &&
      state.indexHeight > 0
  );
  const page = await gateway.getCompletedChanges(
    Math.max(1, state.indexHeight - LOOKBACK + 1),
    { network, families: ['0x0603', '0x0617'] }
  );
  const { read } = page;
  requireView(
    page.head &&
      read.network === network &&
      read.at === 'head' &&
      read.height === read.headHeight &&
      read.finalizedHeight >= state.indexHeight &&
      word(read.root)
  );
  const result: ApiWavePendingEntries = {
    wave_id: waveId,
    root: read.root,
    height: read.height,
    data: []
  };
  const creators = createdEntries([...page.blocks, ...page.head]);
  if (!creators.length) return result;
  const chainWave = (
    await chainIdResolver.toChainIds('wave', [waveId], ctx)
  ).get(waveId);
  if (!word(chainWave)) return result;
  const aliases = await publishedDecisions(creators, waveId, ctx, deadline);
  const scoped = creators.filter((c) => aliases.has(c.decisionId));
  requireView(scoped.length <= MAX_CANDIDATES);
  const eligible = (
    await batches(scoped, (c) => loadCandidate(c, read), deadline)
  ).filter((e): e is NonNullable<typeof e> => e !== null);
  if (!eligible.length) return result;
  const held = await mirror.heldEntries(eligible.map((e) => e.entryId));
  const available = eligible.filter((e) => !held.has(e.entryId));
  const candidates = new Map<
    string,
    { decision: string; rating: number; real_time_rating: number }
  >();
  const cards = await batches(
    available,
    async (e) => {
      const card = await preview(
        e,
        aliases.get(e.decisionId)!.id,
        waveId,
        chainWave,
        ctx
      );
      if (!card) return null;
      const { data, weights } = card;
      if (
        publicWave &&
        e.fresh &&
        weights.rating !== undefined &&
        weights.real_time_rating !== undefined
      ) {
        candidates.set(e.entryId, {
          decision: e.decisionId,
          rating: weights.rating,
          real_time_rating: weights.real_time_rating
        });
      }
      return data;
    },
    deadline
  );
  const rendered = cards.filter(
    (card): card is ApiWavePendingEntry => card !== null
  );
  if (!rendered.length) return result;
  const existing = await dbSupplier().execute<{ id: string }>(
    `select id from ${DROPS_TABLE} where id in (:ids)`,
    { ids: rendered.map((c) => c.chain_id) }
  );
  const materialized = new Set(existing.map((e) => e.id));
  result.data = rendered
    .filter((c) => !materialized.has(c.chain_id))
    .sort(
      (a, b) =>
        b.created_at - a.created_at || a.chain_id.localeCompare(b.chain_id)
    );
  const decisions = new Map<string, PendingCompetition>();
  for (const row of result.data) {
    const pair = candidates.get(row.chain_id);
    if (pair) decisions.set(pair.decision, aliases.get(pair.decision)!);
  }
  const allowed = await verifiedRankings(decisions, chainWave, read, deadline);
  for (const row of result.data) {
    const pair = candidates.get(row.chain_id);
    if (pair && allowed.has(pair.decision)) {
      row.rating = pair.rating;
      row.real_time_rating = pair.real_time_rating;
    }
  }
  return result;
}
