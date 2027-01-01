import { ApiCreateDropRequest } from '@/api/generated/models/ApiCreateDropRequest';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { NewDropSchema } from '@/api/drops/drop.validator';
import { CLOUDFRONT_LINK } from '@/constants';
import { numbers } from '@/numbers';
import { DropType } from '@/entities/IDrop';
import { EntryManifest } from './waves-chain-mirror.docs';
import { entryVersions, isEditedEntry } from './waves-chain-mirror.edits';
import { isReleasedEntry } from './waves-chain-mirror.entries';
import { nativeEntryRowId } from './waves-chain-mirror.ids';
import { PlanCounter, timeOf } from './waves-chain-mirror.plan-support';
import {
  ChainDecisionState,
  ChainEntryRow,
  MirrorLookups,
  TargetCompetition,
  TargetCompetitionState,
  TargetEntry
} from './waves-chain-mirror.types';

/**
 * Entries made on the chain in an imported decision (drops and
 * competition_entries): a drop with id = the chain entry id, its content
 * from the entry manifest the chain committed to, and its competition entry.
 * An edited entry keeps its first version's drop and entry row, with the
 * latest version's content (waves-chain-mirror.edits.ts).
 *
 * The chain checks hashes, not content. A manifest is used only once it is
 * checked (waves-chain-mirror.docs.ts) and its fields pass 6529.io's
 * create-drop validation (NewDropSchema, the part rules) for this wave;
 * pre-publication moderation runs before the service plans (write runs
 * only). An entry whose manifest fails is held back: the chain counts it,
 * 6529.io shows nothing of it, and the reason is reported. Attachments are
 * left out (they are uploads 6529.io checks against their uploader on the
 * create path).
 *
 * The drop is a COMPETITION drop, as v3 entries are (the legacy views show
 * PARTICIPATORY or WINNER for a wave's primary competition); `created_at` is
 * the entry's `createdMs`; `serial_no` is the insert order, not the chain's.
 */

/** A manifest's entry, as 6529.io's create path would store it. */
export interface NativeEntryContent {
  readonly title: string | null;
  readonly parts: {
    readonly content: string | null;
    readonly quotedDropId: string | null;
    readonly quotedDropPartId: number | null;
    readonly media: {
      readonly url: string;
      readonly mimeType: string;
      readonly mediaUploadId: string | null;
    }[];
  }[];
  readonly metadata: { readonly dataKey: string; readonly dataValue: string }[];
  readonly referencedNfts: {
    readonly contract: string;
    readonly token: string;
    readonly name: string;
  }[];
  readonly mentionedUsers: {
    readonly profileId: string;
    readonly handle: string;
  }[];
  readonly mentionedWaves: {
    readonly waveId: string;
    readonly name: string;
  }[];
  readonly mentionedGroups: string[];
  readonly hideLinkPreview: boolean;
  readonly isAdditionalActionPromised: boolean | null;
  /** Collaborators invited (Main Stage artwork), as the create path takes them. */
  readonly collaboratorIds: readonly string[];
  /** Parts' attachments left out. */
  readonly attachmentsLeftOut: number;
}

/** A decision's participation rules (competitions.participation_config). */
export interface ParticipationRules {
  readonly requiredMetadata: readonly { name: string; type: string | null }[];
  readonly requiredMedia: readonly string[];
  readonly anonymous: boolean;
}

export function participationRulesOf(
  config: Record<string, unknown>
): ParticipationRules {
  const list = (value: unknown): unknown[] => {
    const parsed = typeof value === 'string' ? safeJson(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  };
  return {
    requiredMetadata: list(config.required_metadata).flatMap((item) => {
      const name = (item as Record<string, unknown>)?.name;
      const type = (item as Record<string, unknown>)?.type;
      return typeof name === 'string'
        ? [{ name, type: typeof type === 'string' ? type : null }]
        : [];
    }),
    requiredMedia: list(config.required_media).filter(
      (item): item is string => typeof item === 'string'
    ),
    anonymous: config.anonymous_submissions === true
  };
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const MEDIA_PREFIX: Record<string, string> = {
  IMAGE: 'image/',
  VIDEO: 'video/',
  AUDIO: 'audio/'
};

/** An older platform media URL that names its uploader (anonymous entries). */
function isOwnerIdentifyingPlatformMedia(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === CLOUDFRONT_LINK &&
      /^\/(?:drops|renditions\/drops)\/author_[^/]+\//i.test(
        decodeURIComponent(url.pathname)
      )
    );
  } catch {
    return false;
  }
}

export type NativeEntryLookup =
  | { readonly ok: true; readonly content: NativeEntryContent }
  | { readonly ok: false; readonly reason: string };

/**
 * A checked manifest's entry fields, validated as 6529.io validates a new
 * participatory drop in this competition's wave.
 */
export function nativeEntryContent(
  manifest: EntryManifest,
  competition: Pick<TargetCompetition, 'waveId'> & {
    readonly rules?: ParticipationRules;
  }
): NativeEntryLookup {
  const rules = competition.rules ?? {
    requiredMetadata: [],
    requiredMedia: [],
    anonymous: false
  };
  const fields = manifest.fields;
  if (fields.wave_id !== competition.waveId) {
    return { ok: false, reason: 'wave_mismatch' };
  }
  if (fields.poll !== undefined) return { ok: false, reason: 'poll_in_entry' };
  const { error, value } = NewDropSchema.validate(
    { ...fields, drop_type: ApiDropType.Participatory },
    { abortEarly: true }
  );
  if (error) return { ok: false, reason: 'invalid_content' };
  const drop = value as ApiCreateDropRequest;
  // Decision entries are neither replies nor quotes (assertCompetitionEntryContent).
  if (drop.reply_to || drop.parts.some((part) => part.quoted_drop)) {
    return { ok: false, reason: 'quote_or_reply_in_entry' };
  }
  // Attachments are left out, so a part needs content or media itself.
  if (
    drop.parts.some(
      (part) => !part.content?.trim() && (part.media ?? []).length === 0
    )
  ) {
    return { ok: false, reason: 'empty_part' };
  }
  const metadata = drop.metadata ?? [];
  for (const required of rules.requiredMetadata) {
    const values = metadata.filter((item) => item.data_key === required.name);
    if (!values.length) return { ok: false, reason: 'required_metadata' };
    if (
      required.type === 'NUMBER' &&
      !values.some((item) => numbers.parseIntOrNull(item.data_value) !== null)
    ) {
      return { ok: false, reason: 'required_metadata' };
    }
  }
  const allMedia = drop.parts.flatMap((part) => part.media ?? []);
  for (const required of rules.requiredMedia) {
    const prefix = MEDIA_PREFIX[required];
    if (!prefix || !allMedia.some((m) => m.mime_type.startsWith(prefix))) {
      return { ok: false, reason: 'required_media' };
    }
  }
  if (
    rules.anonymous &&
    allMedia.some((m) => isOwnerIdentifyingPlatformMedia(m.url))
  ) {
    return { ok: false, reason: 'anonymous_media_reupload' };
  }
  let attachmentsLeftOut = 0;
  const parts = drop.parts.map((part) => {
    attachmentsLeftOut += (part.attachments ?? []).length;
    return {
      content: part.content ?? null,
      quotedDropId: part.quoted_drop?.drop_id ?? null,
      quotedDropPartId: part.quoted_drop?.drop_part_id ?? null,
      media: (part.media ?? []).map((media) => ({
        url: media.url,
        mimeType: media.mime_type,
        mediaUploadId: media.media_upload_id ?? null
      }))
    };
  });
  return {
    ok: true,
    content: {
      title: drop.title ?? null,
      parts,
      metadata: (drop.metadata ?? []).map((m) => ({
        dataKey: m.data_key,
        dataValue: m.data_value
      })),
      referencedNfts: Array.from(
        new Map(
          (drop.referenced_nfts ?? []).map((nft) => [
            JSON.stringify([nft.contract, nft.token, nft.name]),
            { contract: nft.contract, token: nft.token, name: nft.name }
          ])
        ).values()
      ),
      mentionedUsers: (drop.mentioned_users ?? []).flatMap((user) =>
        user.mentioned_profile_id
          ? [
              {
                profileId: user.mentioned_profile_id,
                handle: user.handle_in_content
              }
            ]
          : []
      ),
      mentionedWaves: (drop.mentioned_waves ?? []).map((wave) => ({
        waveId: wave.wave_id,
        name: wave.wave_name_in_content
      })),
      mentionedGroups: Array.from(
        new Set((drop.mentioned_groups ?? []).map(String))
      ),
      hideLinkPreview: !!drop.hide_link_preview,
      isAdditionalActionPromised: drop.is_additional_action_promised ?? null,
      collaboratorIds: drop.collaborator_ids ?? [],
      attachmentsLeftOut
    }
  };
}

export interface NativeEntryWrite {
  readonly entryRowId: string;
  readonly dropId: string;
  readonly waveId: string;
  readonly authorId: string;
  readonly createdAt: number;
  readonly configVersion: number;
  readonly content: NativeEntryContent;
  /**
   * The time of the edit that made the version written (the drop's
   * updated_at); null for an entry never edited.
   */
  readonly updatedAt?: number | null;
  /**
   * True when the drop and its entry row exist and show an older version:
   * the drop's content becomes this version's, in place (an edit).
   */
  readonly edit?: boolean;
}

/**
 * The chain entries made on the chain that 6529.io has no row of yet, and
 * the latest versions of edited entries whose drop shows an older version.
 * One the chain withdrew or disqualified before 6529.io had it is never
 * written (6529.io would have deleted it); a winner is written ACTIVE, and
 * the result makes it WINNER. An edited (replaced) version is never written:
 * its drop is the first version's, and shows the latest version.
 */
export function nativeEntriesToWrite(
  chain: ChainDecisionState,
  target: Pick<TargetCompetitionState, 'entries'>
): ChainEntryRow[] {
  const drops = new Map(target.entries.map((e) => [e.dropId.toLowerCase(), e]));
  const versions = entryVersions(chain);
  return chain.entries.filter((e) => {
    if (e.legacyId !== null || isReleasedEntry(e) || isEditedEntry(e)) {
      return false;
    }
    const row = drops.get(versions.rootOf(e.entryId));
    const madeAt = versions.madeAt(e.entryId);
    // An edit whose time is unknown goes on, to wait in the plan.
    return !row || madeAt === undefined || showsOlderVersion(row, madeAt);
  });
}

/** Whether an entry row's drop shows a version older than the latest. */
function showsOlderVersion(
  row: Pick<TargetEntry, 'dropUpdatedAt'>,
  latestMadeAt: number | null | undefined
): boolean {
  return (
    typeof latestMadeAt === 'number' &&
    (row.dropUpdatedAt ?? null) !== latestMadeAt
  );
}

/**
 * The active entries that share their place in the decision's list with
 * another active entry. On the chain no two do: a new entry takes the next
 * place, an edit's new version the place of the entry it replaced, and an
 * entry leaving the list gives its place to the last one. So a shared place
 * means one of the index's rows is behind the chain, such as an entry an
 * edit replaced, not yet read as edited, beside its new version. An entry
 * with no place in its row (one read before the node gave it) takes no
 * part.
 */
export function entriesSharingAPlace(chain: ChainDecisionState): Set<string> {
  const byPlace = new Map<number, string[]>();
  for (const entry of chain.entries) {
    const place = entry.data.listIndex;
    if (entry.status !== 'active' || !Number.isSafeInteger(place)) continue;
    const ids = byPlace.get(place as number) ?? [];
    ids.push(entry.entryId.toLowerCase());
    byPlace.set(place as number, ids);
  }
  const shared = new Set<string>();
  for (const ids of Array.from(byPlace.values())) {
    if (ids.length > 1) ids.forEach((id) => shared.add(id));
  }
  return shared;
}

/**
 * The drops and entries of entries made on the chain. Each written entry
 * joins `entries`, so the plan's votes, board and results take it in the
 * same run.
 */
export function planNativeEntries(input: {
  readonly chain: ChainDecisionState;
  readonly target: TargetCompetitionState;
  readonly lookups: MirrorLookups;
  readonly entries: Map<string, TargetEntry>;
  readonly counter: PlanCounter;
}): NativeEntryWrite[] {
  const { chain, target, lookups, entries, counter } = input;
  const out: NativeEntryWrite[] = [];
  const configVersion = Number(chain.decision.data.configVersion ?? 1) || 1;
  const versions = entryVersions(chain);
  const rows = new Map(target.entries.map((e) => [e.dropId.toLowerCase(), e]));
  const sharing = entriesSharingAPlace(chain);
  for (const entry of nativeEntriesToWrite(chain, target)) {
    const dropId = versions.rootOf(entry.entryId);
    // A new drop waits while a full read after a feed gap is under way: the
    // row of a version it replaced may not be in yet. An edit goes on.
    // Known gap: votes on the entry while it waits get no history row and
    // are not read again, so its board takes the chain's score until its
    // next logged vote (as for any wait on an entry's first drop).
    if (!rows.has(dropId) && lookups.newDropsHeld) {
      counter.wait('native_entry_full_read_after_gap');
      continue;
    }
    // A new drop waits while its entry shares its place: the index has yet
    // to read the rest of the change (an edit's link, say), and a drop made
    // now would stay. An entry whose drop exists goes on.
    if (!rows.has(dropId) && sharing.has(entry.entryId.toLowerCase())) {
      counter.wait('native_entry_place_shared');
      continue;
    }
    const authorId = lookups.profileOf(entry.author);
    if (!authorId) {
      counter.wait('native_entry_author_unmapped');
      continue;
    }
    // The edit that made it, null for a first version. Unknown only for an
    // edit with no time at all: none in the log, no last change.
    const madeAt = versions.madeAt(entry.entryId);
    if (madeAt === undefined) {
      counter.wait('native_entry_edit_without_time');
      continue;
    }
    // An edited entry's latest version: its content is read as a new
    // entry's, and until it can be shown the drop keeps the content it has
    // (its votes reset all the same, as on the chain).
    const found = lookups.nativeEntry(entry.entryId);
    if (!found) {
      counter.wait('native_entry_manifest_missing');
      continue;
    }
    if (!found.ok) {
      counter.wait(`native_entry_held_${found.reason}`);
      continue;
    }
    const createdAt = timeOf(entry.data.createdMs);
    if (createdAt === null) {
      counter.wait('native_entry_without_time');
      continue;
    }
    const row = rows.get(dropId);
    if (row) {
      out.push({
        entryRowId: row.id,
        dropId: row.dropId,
        waveId: target.competition.waveId,
        authorId,
        createdAt: row.submittedAt,
        configVersion: row.configVersion,
        content: found.content,
        updatedAt: madeAt,
        edit: true
      });
      counter.change('drops', 'update');
      continue;
    }
    const write: NativeEntryWrite = {
      entryRowId: nativeEntryRowId(target.competition.id, dropId),
      dropId,
      waveId: target.competition.waveId,
      authorId,
      createdAt,
      configVersion,
      content: found.content,
      updatedAt: madeAt,
      edit: false
    };
    out.push(write);
    counter.change('drops', 'insert');
    counter.change('competition_entries', 'insert');
    counter.wait(
      'native_entry_attachments_left_out',
      found.content.attachmentsLeftOut
    );
    entries.set(entry.entryId, {
      id: write.entryRowId,
      dropId: write.dropId,
      submitterId: authorId,
      status: 'ACTIVE',
      configVersion,
      submittedAt: createdAt,
      withdrawnAt: null,
      disqualifiedAt: null,
      wonAt: null,
      rank: null,
      decisionId: null
    });
  }
  return out;
}

/** The drop row a native entry's write inserts. */
export function nativeEntryDrop(write: NativeEntryWrite) {
  return {
    id: write.dropId,
    author_id: write.authorId,
    drop_type: DropType.COMPETITION,
    wave_id: write.waveId,
    created_at: write.createdAt,
    updated_at: write.updatedAt ?? null,
    title: write.content.title,
    parts_count: write.content.parts.length,
    signature: null,
    is_additional_action_promised: write.content.isAdditionalActionPromised,
    hide_link_preview: write.content.hideLinkPreview,
    collapse_replies: false,
    reply_to_drop_id: null,
    reply_to_part_id: null,
    serial_no: null
  };
}
