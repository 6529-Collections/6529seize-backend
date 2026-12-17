import { Logger } from '@/logging';
import {
  ChainGatewayError,
  type ChainGatewayClient
} from '@/chain-gateway/chain-gateway.client';
import { choicesOf } from '@/waves-chain-index/waves-chain-index.events';
import {
  checkPollDocument,
  DOC_CLASS,
  DocumentSource,
  PollDocumentCheck
} from './waves-chain-mirror.docs';
import { PlanCounter } from './waves-chain-mirror.plan-support';
import { waveIdOf } from './waves-chain-mirror.waves';

const logger = Logger.get('WAVES_CHAIN_MIRROR_POLLS');

/**
 * Polls made on the 6529 chain (POLL_CREATE), in 6529.io's poll tables.
 *
 * The chain's Poll holds no question, choices or creator: only optionsHash,
 * the commitment to a poll document (class 11). The website writes the poll
 * first, then posts its chat message on 6529.io with two reserved metadata
 * rows: the poll id and the document's CID (src/drops/chain-poll-pointer.ts).
 * Each run:
 * 1. links: for each poll made on the chain with no drop_polls row (closing
 *    in the last LINK_WINDOW_MS or later), the messages in its wave naming
 *    it, oldest first. A message is linked when it is a chat message with no
 *    poll, its document matches the poll (checkPollDocument) and the
 *    document's author is the message's author (the identity mirror's
 *    principal map): only a message's author can put metadata on it, and
 *    only the poll's maker committed to the document, so a pointer copied
 *    onto someone else's message links nothing. The poll is written into
 *    drop_polls (id = the chain's poll id) and drop_poll_options, once.
 *    A message that waits (its document or its author's identity not read
 *    yet) doesn't hold up the ones after it: only one document matches the
 *    poll's commitment, so any message that can link names the same one.
 *    A message whose document no store holds DOCUMENT_GRACE_MS after it was
 *    posted is refused: the website stores the document before the poll is
 *    signed. A run reads each document once, and stops reading a poll's
 *    messages when its time is up; one poll's failure doesn't stop the
 *    others.
 * 2. keeps drop_poll_votes of linked polls equal to the chain's ballots: for
 *    the polls this run's POLL_BALLOT events name, those it just linked, and
 *    on a full pass every linked one closing in the last VOTES_WINDOW_MS or
 *    later. A ballot is keyed by TDH cluster on the chain; its identity is
 *    its transaction's principal (GET /v1/tx/{id}'s row, gateway 0.31.13 or
 *    later), shown under that identity's profile, the latest ballot standing
 *    when one identity answered for two clusters. A ballot whose identity
 *    can't be read yet waits (counted). The counts 6529.io shows for these
 *    polls are the chain's tallies (drop-polls.db.ts), so a waiting ballot
 *    is missing from the list of who answered, never from the counts.
 *
 * A message that can never be linked to the poll it names is counted and
 * logged once a process, not checked again. Without `write` nothing is
 * written: the counter says what would be.
 */

/** Polls made on the chain are linked while they close this recently, or later. */
export const LINK_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** A full pass reads the ballots again of linked polls closing this recently, or later. */
export const VOTES_WINDOW_MS = 24 * 3600 * 1000;
/** Polls made on the chain a run tries to link, at most. */
const LINK_PAGE = 100;
/** POLL_BALLOT_SET's operation code. */
export const POLL_BALLOT_SET_OP_TYPE = 0x0608;
/** Transactions whose principal is looked up at once. */
const TX_READS = 8;
/** Final answers kept in a process, at most. */
const ACTORS_KEPT = 50_000;
/** Refused messages remembered in a process, at most. */
const REFUSED_KEPT = 10_000;
/**
 * A message whose poll document no store holds this long after it was
 * posted is refused.
 */
export const DOCUMENT_GRACE_MS = 15 * 60 * 1000;

const CHAIN_ID = /^0x[0-9a-f]{64}$/;
/** A raw sha2-256 CIDv1 in hex, as a message's document is named. */
const DOCUMENT_CID = /^0x01551220[0-9a-f]{64}$/;

/** A poll made on the chain, from chain_polls. */
export interface ChainPollRow {
  readonly pollId: string;
  /** The chain's wave id. */
  readonly waveId: string;
  /** The wave's 6529.io id when it was imported (chain_waves.legacy_id). */
  readonly waveLegacyId: string | null;
  readonly optionsHash: string | null;
  readonly optionCount: number;
  readonly maxChoices: number;
  readonly closeTime: number;
  readonly onlyPosters: boolean;
}

/** A message that names a poll in its reserved metadata. */
export interface PollMessage {
  readonly dropId: string;
  readonly authorId: string;
  readonly dropType: string;
  /** Its chain_poll_document row; null when it has none. */
  readonly documentCid: string | null;
  /** It already has a poll of 6529.io's own. */
  readonly hasPoll: boolean;
  /** When it was posted, ms. */
  readonly createdAt: number;
}

/** The rows a linked poll is written as. */
export interface PollLink {
  readonly pollId: string;
  readonly waveId: string;
  readonly dropId: string;
  readonly closingTime: number;
  readonly multichoice: boolean;
  readonly anonymous: boolean;
  readonly onlyDroppersCanRespond: boolean;
  readonly options: readonly {
    readonly option_no: number;
    readonly option_string: string;
  }[];
}

/** A poll made on the chain that 6529.io has linked. */
export interface LinkedPoll {
  readonly pollId: string;
  readonly waveId: string;
  readonly dropId: string;
  readonly optionCount: number;
}

/** A POLL_BALLOT event of the chain index's log. */
export interface BallotEventRow {
  readonly height: number;
  readonly seq: number;
  readonly blockTime: number;
  /** The ballot's TDH cluster. */
  readonly cid: string;
  readonly selection: number;
  /** The transaction that set it; null when the log doesn't say. */
  readonly txId: string | null;
}

export interface PollVoteRow {
  readonly voterId: string;
  readonly optionNo: number;
  readonly voteTime: number;
}

export interface VoteChanges {
  /** Voters whose rows go: gone, or answering otherwise now. */
  readonly deleteVoters: readonly string[];
  readonly deleteRows: number;
  readonly insert: readonly PollVoteRow[];
}

export interface PollProgress {
  readonly nextLink: string | null;
  readonly pending: readonly string[];
}

/** What the poll step reads and writes (waves-chain-mirror.polls.db.ts). */
export interface PollsStore {
  loadPollProgress(network: string): Promise<PollProgress>;
  savePollProgress(
    network: string,
    progress: PollProgress,
    now: number
  ): Promise<void>;
  unlinkedChainPolls(closingAfter: number): Promise<ChainPollRow[]>;
  /** Messages in a 6529.io wave naming the poll, oldest first. */
  pollMessages(pollId: string, waveId: string): Promise<PollMessage[]>;
  /** Writes a poll and its options once; false when it or the message has one. */
  linkPoll(link: PollLink): Promise<boolean>;
  /** Linked chain polls: these ids, or (null) every one closing after `closingAfter`. */
  linkedChainPolls(
    pollIds: readonly string[] | null,
    closingAfter: number
  ): Promise<LinkedPoll[]>;
  /** The poll's POLL_BALLOT events, in the log's order. */
  ballotEvents(pollId: string): Promise<BallotEventRow[]>;
  pollVotes(pollId: string): Promise<PollVoteRow[]>;
  /** Makes the poll's votes `votes`, under its row's lock. */
  replacePollVotes(
    poll: LinkedPoll,
    votes: readonly PollVoteRow[]
  ): Promise<VoteChanges>;
}

export interface PollsReport {
  linked: number;
  refused: number;
  refreshed: number;
  failed: number;
  /** Polls waiting for time, transactions or profiles. */
  left: number;
}

export function emptyPollsReport(): PollsReport {
  return { linked: 0, refused: 0, refreshed: 0, failed: 0, left: 0 };
}

/** How a message's link to the poll it names goes. */
export type LinkOutcome =
  | { readonly kind: 'link'; readonly link: PollLink }
  | { readonly kind: 'wait'; readonly reason: string }
  | { readonly kind: 'refuse'; readonly reason: string };

/** The 6529.io id of the poll's wave, as the mirror writes waves. */
export function pollWaveIdOf(poll: ChainPollRow): string {
  return waveIdOf({ waveId: poll.waveId, legacyId: poll.waveLegacyId });
}

/**
 * Whether `message` links to `poll`: `check` is its document's check
 * (null: no document yet), `authorProfileId` the profile of the document's
 * author (undefined: the identity mirror has none yet).
 */
export function planLink(
  poll: ChainPollRow,
  message: PollMessage,
  check: PollDocumentCheck | null,
  authorProfileId: string | null | undefined
): LinkOutcome {
  if (message.dropType !== 'CHAT') return refuse('not_chat');
  if (message.hasPoll) return refuse('message_has_poll');
  if (!message.documentCid) return refuse('no_document');
  if (!DOCUMENT_CID.test(message.documentCid)) {
    return refuse('bad_document_cid');
  }
  if (!check) return { kind: 'wait', reason: 'poll_document' };
  if (!check.ok) return refuse(check.reason);
  if (authorProfileId === undefined) {
    return { kind: 'wait', reason: 'poll_author' };
  }
  if (authorProfileId !== message.authorId) return refuse('author_mismatch');
  const doc = check.document;
  return {
    kind: 'link',
    link: {
      pollId: poll.pollId,
      waveId: pollWaveIdOf(poll),
      dropId: message.dropId,
      closingTime: poll.closeTime,
      multichoice: doc.multichoice,
      anonymous: doc.anonymous,
      onlyDroppersCanRespond: poll.onlyPosters,
      options: doc.options.map((option, i) => ({
        option_no: i + 1,
        option_string: option
      }))
    }
  };
}

function refuse(reason: string): LinkOutcome {
  return { kind: 'refuse', reason };
}

function latestBallots(events: readonly BallotEventRow[]): BallotEventRow[] {
  const latest = new Map<string, BallotEventRow>();
  for (const event of events) {
    const was = latest.get(event.cid);
    if (!was || isLater(event, was)) latest.set(event.cid, event);
  }
  return Array.from(latest.values());
}

/**
 * The votes 6529.io shows for a poll's ballots: each cluster's latest
 * ballot, under the profile of its transaction's principal; one identity's
 * latest ballot stands over its others. `principalOf` gives a transaction's
 * principal (undefined: not known), `profileOf` a principal's profile.
 * Choices past the poll's count are left out. `unresolved` counts the
 * clusters whose ballot has no profile yet.
 */
export function votesOfBallots(
  events: readonly BallotEventRow[],
  optionCount: number,
  principalOf: (txId: string) => string | null | undefined,
  profileOf: (principal: string) => string | undefined
): { readonly votes: PollVoteRow[]; readonly unresolved: number } {
  const byProfile = new Map<string, BallotEventRow>();
  let unresolved = 0;
  for (const event of latestBallots(events)) {
    const principal = event.txId ? principalOf(event.txId) : undefined;
    const profile = principal ? profileOf(principal) : undefined;
    if (!profile) {
      // A cluster that answered nothing (selection 0) needs no identity.
      if (event.selection !== 0) unresolved++;
      continue;
    }
    const was = byProfile.get(profile);
    if (!was || isLater(event, was)) byProfile.set(profile, event);
  }
  const votes: PollVoteRow[] = [];
  for (const [voterId, event] of Array.from(byProfile.entries())) {
    for (const option of choicesOf(event.selection)) {
      if (option >= optionCount) continue;
      votes.push({
        voterId,
        optionNo: option + 1,
        voteTime: event.blockTime
      });
    }
  }
  votes.sort(
    (a, b) => compareText(a.voterId, b.voterId) || a.optionNo - b.optionNo
  );
  return { votes, unresolved };
}

function isLater(a: BallotEventRow, b: BallotEventRow): boolean {
  return a.height > b.height || (a.height === b.height && a.seq > b.seq);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * What makes `current` into `desired`: a voter whose choices differ, or
 * who is gone, loses its rows; a voter whose choices differ, or who is
 * new, gets the desired ones. A voter answering as before keeps its rows
 * (and their time).
 */
export function voteChanges(
  current: readonly PollVoteRow[],
  desired: readonly PollVoteRow[]
): VoteChanges {
  const choices = (rows: readonly PollVoteRow[]) => {
    const out = new Map<string, number[]>();
    for (const row of rows) {
      const list = out.get(row.voterId) ?? [];
      list.push(row.optionNo);
      out.set(row.voterId, list);
    }
    for (const list of Array.from(out.values())) list.sort((a, b) => a - b);
    return out;
  };
  const was = choices(current);
  const want = choices(desired);
  const same = (voter: string) =>
    (was.get(voter) ?? []).join(',') === (want.get(voter) ?? []).join(',');
  const deleteVoters = Array.from(was.keys())
    .filter((voter) => !same(voter))
    .sort(compareText);
  const deleted = new Set(deleteVoters);
  return {
    deleteVoters,
    deleteRows: current.filter((row) => deleted.has(row.voterId)).length,
    insert: desired.filter((row) => !same(row.voterId))
  };
}

/**
 * The principal behind a ballot's transaction, from the gateway's row of
 * it (GET /v1/tx/{id}, release 0.31.13 or later). Final answers are kept in
 * the process: a final transaction's principal never changes.
 */
export class BallotActors {
  private readonly known = new Map<string, string | null>();

  constructor(
    private readonly gateway: Pick<ChainGatewayClient, 'getTx'>,
    private readonly kept: number = ACTORS_KEPT
  ) {}

  /**
   * The principal of a final POLL_BALLOT_SET; null when the transaction
   * has none and never will (failed, another operation, principal zero);
   * undefined when it can't be read yet (not held by the node that
   * answered, not final, or a gateway that gives no row). Another gateway
   * error throws.
   */
  async principalOf(txId: string): Promise<string | null | undefined> {
    const key = txId.toLowerCase();
    if (this.known.has(key)) return this.known.get(key);
    let tx: Awaited<ReturnType<ChainGatewayClient['getTx']>>;
    try {
      tx = await this.gateway.getTx(key);
    } catch (error) {
      // Another node may hold it: asked again on a later run.
      if (error instanceof ChainGatewayError && error.code === 'not_held') {
        return undefined;
      }
      throw error;
    }
    const row = tx?.row;
    if (!row) return undefined;
    if (row.state === 'failed') return this.keep(key, null);
    if (row.state !== 'final') return undefined;
    if (Number(row.opType) !== POLL_BALLOT_SET_OP_TYPE) {
      return this.keep(key, null);
    }
    const principal =
      typeof row.principal === 'string' ? row.principal.toLowerCase() : null;
    return this.keep(
      key,
      principal && CHAIN_ID.test(principal) ? principal : null
    );
  }

  private keep(key: string, principal: string | null): string | null {
    // Full: the oldest answer goes, so a poll read over several runs keeps
    // the answers its earlier runs read.
    if (this.known.size >= this.kept) {
      const oldest = this.known.keys().next();
      if (!oldest.done) this.known.delete(oldest.value);
    }
    this.known.set(key, principal);
    return principal;
  }
}

/** Runs `fn` over `items`, at most `limit` at once. */
async function eachLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  let failed = false;
  let failure: unknown;
  const worker = async () => {
    while (!failed && next < items.length) {
      try {
        await fn(items[next++]);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  if (failed) throw failure;
}

export class WavesChainPollsMirror {
  /** Messages that can never link to the poll they name, in this process. */
  private readonly refused = new Set<string>();

  constructor(
    private readonly store: PollsStore,
    private readonly principals: (
      ids: readonly string[]
    ) => Promise<Map<string, string>>,
    private readonly actors: BallotActors,
    private readonly clock: () => number
  ) {}

  async run(input: {
    readonly network?: string | null;
    readonly write: boolean;
    readonly documents: DocumentSource;
    readonly counter: PlanCounter;
    readonly outOfTime: () => boolean;
    /** The polls this run's POLL_BALLOT events name. */
    readonly touched: ReadonlySet<string>;
    /** A full pass: every linked poll's ballots are read again. */
    readonly full: boolean;
  }): Promise<PollsReport> {
    const report = emptyPollsReport();
    const now = this.clock();
    const network = input.network ?? '';
    const previous = input.write
      ? await this.store.loadPollProgress(network)
      : { nextLink: null, pending: [] };
    const unlinked = await this.store.unlinkedChainPolls(now - LINK_WINDOW_MS);
    const start = Math.max(
      0,
      unlinked.findIndex((p) => p.pollId === previous.nextLink)
    );
    const page = unlinked.slice(
      start,
      input.write ? start + LINK_PAGE : undefined
    );
    const ids = new Set([...previous.pending, ...Array.from(input.touched)]);
    const polls = await this.linkedPolls(ids, input.full, now);
    // Keep a durable work list before linking. If the run stops after writing
    // a link but before its first refresh, the next run can still find it.
    const pending = new Set([
      ...Array.from(ids).filter((id) => polls.has(id)),
      ...Array.from(polls.keys())
    ]);
    const planned = new Set<string>();
    if (input.write && (pending.size || page.length)) {
      await this.store.savePollProgress(
        network,
        {
          nextLink: previous.nextLink,
          pending: [...Array.from(pending), ...page.map((poll) => poll.pollId)]
        },
        now
      );
    }
    const { links, attempted } = await this.linkPage(page, input, report, now);
    for (const poll of links) {
      polls.set(poll.pollId, poll);
      pending.add(poll.pollId);
      if (!input.write) planned.add(poll.pollId);
    }
    await this.refreshVotes(input, report, polls, pending, planned);
    const nextLink = unlinked[start + attempted]?.pollId ?? null;
    if (
      input.write &&
      (previous.pending.length ||
        previous.nextLink ||
        polls.size ||
        page.length)
    ) {
      await this.store.savePollProgress(
        network,
        { nextLink, pending: Array.from(pending) },
        now
      );
    }
    return report;
  }

  private async linkedPolls(
    ids: ReadonlySet<string>,
    full: boolean,
    now: number
  ) {
    const polls = new Map<string, LinkedPoll>();
    if (full) {
      for (const poll of await this.store.linkedChainPolls(
        null,
        now - VOTES_WINDOW_MS
      )) {
        polls.set(poll.pollId, poll);
      }
    }
    const named = Array.from(ids).filter((id) => !polls.has(id));
    if (named.length) {
      for (const poll of await this.store.linkedChainPolls(named, 0)) {
        polls.set(poll.pollId, poll);
      }
    }
    return polls;
  }

  private async linkPage(
    page: readonly ChainPollRow[],
    input: {
      write: boolean;
      documents: DocumentSource;
      counter: PlanCounter;
      outOfTime: () => boolean;
    },
    report: PollsReport,
    now: number
  ) {
    const links: LinkedPoll[] = [];
    const linkInput = { ...input, documents: onceEach(input.documents) };
    let attempted = 0;
    for (const poll of page) {
      if (input.outOfTime()) break;
      attempted++;
      try {
        const link = await this.linkOne(poll, linkInput, report, now);
        if (!link) continue;
        links.push({
          pollId: link.pollId,
          waveId: link.waveId,
          dropId: link.dropId,
          optionCount: link.options.length
        });
      } catch (error) {
        report.failed++;
        logger.error(
          `[WAVES CHAIN MIRROR] [POLL ${poll.pollId}] link failed: ${error}`
        );
      }
    }
    return { links, attempted };
  }

  private async refreshVotes(
    input: { write: boolean; counter: PlanCounter; outOfTime: () => boolean },
    report: PollsReport,
    polls: ReadonlyMap<string, LinkedPoll>,
    pending: Set<string>,
    planned: ReadonlySet<string>
  ) {
    for (const id of Array.from(pending)) {
      if (input.outOfTime()) {
        report.left++;
        continue;
      }
      const poll = polls.get(id)!;
      pending.delete(id);
      try {
        const done = await this.mirrorVotes(
          poll,
          input.write,
          input.counter,
          input.outOfTime,
          planned.has(id)
        );
        if (done) {
          report.refreshed++;
          continue;
        }
        report.left++;
      } catch (error) {
        report.failed++;
        logger.error(
          `[WAVES CHAIN MIRROR] [POLL ${poll.pollId}] ballots failed: ${error}`
        );
      }
      // Retry timeouts and failures after polls that did not get a turn.
      pending.add(id);
    }
  }

  /** Links one poll to the first message that can link. */
  private async linkOne(
    poll: ChainPollRow,
    input: {
      readonly write: boolean;
      readonly documents: DocumentSource;
      readonly counter: PlanCounter;
      readonly outOfTime: () => boolean;
    },
    report: PollsReport,
    now: number
  ): Promise<PollLink | null> {
    // A chain_polls row without its commitment yet: no message can match.
    if (!poll.optionsHash) {
      input.counter.wait('poll_options_hash');
      return null;
    }
    const messages = await this.store.pollMessages(
      poll.pollId,
      pollWaveIdOf(poll)
    );
    const open = messages.filter((m) => !this.refused.has(refusedKey(poll, m)));
    if (!open.length) {
      input.counter.wait('poll_message');
      return null;
    }
    let waiting: string | null = null;
    for (const message of open) {
      // Each message may cost a document read: the rest wait for the next
      // run once this one's time is up.
      if (input.outOfTime()) {
        waiting = 'poll_time';
        break;
      }
      const outcome = await this.outcomeOf(poll, message, input.documents, now);
      if (outcome.kind === 'refuse') {
        this.refuse(poll, message, outcome.reason);
        report.refused++;
        input.counter.note(`poll_${outcome.reason}`);
        continue;
      }
      if (outcome.kind === 'wait') {
        // A later message may still link: any that can names the same
        // document, by the same author.
        waiting ??= outcome.reason;
        continue;
      }
      const written = input.write
        ? await this.store.linkPoll(outcome.link)
        : true;
      if (!written) {
        // Linked meanwhile, or the message got a poll of its own.
        input.counter.note('poll_link_taken');
        return null;
      }
      input.counter.change('drop_polls', 'insert');
      input.counter.change(
        'drop_poll_options',
        'insert',
        outcome.link.options.length
      );
      report.linked++;
      return outcome.link;
    }
    if (waiting) input.counter.wait(waiting);
    return null;
  }

  private async outcomeOf(
    poll: ChainPollRow,
    message: PollMessage,
    documents: DocumentSource,
    now: number
  ): Promise<LinkOutcome> {
    const early = planLink(poll, message, null, undefined);
    if (early.kind === 'refuse') return early;
    let bytes: Uint8Array | null;
    try {
      bytes = await documents.get(message.documentCid!, DOC_CLASS.POLL);
    } catch (error) {
      logger.warn(
        `[WAVES CHAIN MIRROR] [POLL ${poll.pollId}] document ${message.documentCid} not read: ${error}`
      );
      return { kind: 'wait', reason: 'poll_document' };
    }
    if (!bytes) {
      // No store holds it: past the grace, none will.
      return now - message.createdAt >= DOCUMENT_GRACE_MS
        ? refuse('document_missing')
        : { kind: 'wait', reason: 'poll_document' };
    }
    const check = checkPollDocument(bytes, {
      documentCid: message.documentCid!,
      optionsHash: poll.optionsHash ?? '',
      waveId: poll.waveId,
      optionCount: poll.optionCount,
      maxChoices: poll.maxChoices
    });
    if (!check.ok) return planLink(poll, message, check, undefined);
    try {
      await documents.keepChecked?.(
        message.documentCid!,
        DOC_CLASS.POLL,
        bytes
      );
    } catch (error) {
      // The copy saves a later read; the link doesn't need it.
      logger.warn(
        `[WAVES CHAIN MIRROR] [POLL ${poll.pollId}] document ${message.documentCid} not kept: ${error}`
      );
    }
    const profiles = await this.principals([check.document.author]);
    return planLink(poll, message, check, profiles.get(check.document.author));
  }

  private refuse(poll: ChainPollRow, message: PollMessage, reason: string) {
    if (this.refused.size >= REFUSED_KEPT) this.refused.clear();
    this.refused.add(refusedKey(poll, message));
    logger.warn(
      `[WAVES CHAIN MIRROR] [POLL ${poll.pollId}] message ${message.dropId} not linked: ${reason}`
    );
  }

  /**
   * Replaces a linked poll's votes with those its ballots give. False when
   * the step ran out of time before every ballot's signer was read: then
   * nothing is written, as votes from part of the ballots would drop the
   * rest. The next run retries the poll using any cached signer results.
   */
  private async mirrorVotes(
    poll: LinkedPoll,
    write: boolean,
    counter: PlanCounter,
    outOfTime: () => boolean,
    planned: boolean
  ): Promise<boolean> {
    const events = latestBallots(await this.store.ballotEvents(poll.pollId));
    const txIds = Array.from(
      new Set(
        events
          .map((event) => event.txId)
          .filter((txId): txId is string => txId !== null)
      )
    );
    const principals = new Map<string, string | null | undefined>();
    await eachLimit(txIds, TX_READS, async (txId) => {
      if (outOfTime()) return;
      principals.set(txId, await this.actors.principalOf(txId));
    });
    if (outOfTime() || principals.size < txIds.length) return false;
    // A later withdrawal may belong to a profile that also voted in another
    // cluster. Until we know the signer, keep the last coherent vote set.
    if (Array.from(principals.values()).includes(undefined)) {
      counter.wait('ballot_transaction');
      return false;
    }
    const known = Array.from(principals.values()).filter(
      (p): p is string => typeof p === 'string'
    );
    const profiles = known.length
      ? await this.principals(Array.from(new Set(known)))
      : new Map<string, string>();
    if (outOfTime()) return false;
    if (known.some((principal) => !profiles.has(principal))) {
      counter.wait('ballot_identity');
      return false;
    }
    const { votes, unresolved } = votesOfBallots(
      events,
      poll.optionCount,
      (txId) => principals.get(txId),
      (principal) => profiles.get(principal)
    );
    counter.wait('ballot_identity', unresolved);
    const changes = write
      ? await this.store.replacePollVotes(poll, votes)
      : voteChanges(
          planned ? [] : await this.store.pollVotes(poll.pollId),
          votes
        );
    counter.change('drop_poll_votes', 'delete', changes.deleteRows);
    counter.change('drop_poll_votes', 'insert', changes.insert.length);
    return true;
  }
}

function refusedKey(poll: ChainPollRow, message: PollMessage): string {
  return `${poll.pollId}|${message.dropId}`;
}

/**
 * `documents`, reading each CID once: many messages naming one document,
 * or one bogus CID, cost one read a run. A failed read fails each asker.
 */
export function onceEach(documents: DocumentSource): DocumentSource {
  const reads = new Map<string, Promise<Uint8Array | null>>();
  return {
    get: (cid, docClass) => {
      const key = `${docClass}|${cid.toLowerCase()}`;
      let read = reads.get(key);
      if (!read) {
        read = documents.get(cid, docClass);
        reads.set(key, read);
      }
      return read;
    },
    keepChecked: documents.keepChecked?.bind(documents)
  };
}
