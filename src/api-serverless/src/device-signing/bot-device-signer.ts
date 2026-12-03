import { inspect } from 'node:util';
import { AuthenticationContext } from '@/auth-context';
import type { CreateOrUpdateDropModel } from '@/drops/create-or-update-drop.model';
import type { IdentitiesDb } from '@/identities/identities.db';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import { hasLoneSurrogate } from '@/strings';
import { BotDeviceKey, BotDeviceKeySource, isRecord } from './bot-device-keys';
import { EnvBotDeviceKeySource } from './bot-device-key-settings';
import {
  canonicalizeEventBody,
  computeDeviceEventId,
  DEVICE_EVENT_ANCHOR,
  DEVICE_EVENT_KEY_TYPE,
  DEVICE_EVENT_KIND_VERSION,
  DeviceEventKind
} from './device-event';
import { formatGrantExpiryDateUtc } from './device-grant-message';
import type {
  DeviceSignatureEnvelope,
  DeviceSignedWritesService,
  SignedWriteTarget
} from './device-signed-writes.service';
import type { DeviceSigningDb } from './device-signing.db';

// Signs the drop writes of 6529.io's own bots with their device keys
// (bot-device-grant.ts), so they reach the 6529 relays like any signed
// write. A signed bot write takes the API's signed path: the same checks a
// client-signed write passes, then device_signed_events and
// drop_author_signatures. A bot without a usable key, or whose signing fails
// before its write runs, writes unsigned as before (with a warning). Bots
// that write in-process are never stopped by
// FEATURE_WAVES_DEVICE_SIGNATURE_REQUIRED. The GitHub bot posts through the
// API, which refuses an unsigned post while that flag is on: the webhook
// then answers 503, and the delivery has to be sent again from GitHub's
// delivery log once the bot can sign. A bot write inside a caller's
// transaction is signed after the commit (CommittedDropSignatures).
// The keys come from a BotDeviceKeySource: KMS keys in the bots' own AWS
// account (WAVES_BOT_SIGNER_ROLE_ARN and WAVES_BOT_SIGNER_PARAMETER_PATH), or
// the legacy WAVES_BOT_DEVICE_KEYS seeds (bot-device-keys.ts).
// Log tags such as [BOT DROPS UNSIGNED] are matched by alarms: see
// docs/bot-signer-log-tags.md before changing any tag text.

export {
  BotDeviceKey,
  parseBotDeviceKeys,
  SeedKeySource
} from './bot-device-keys';
export type {
  BotDeviceKeySource,
  ParsedBotDeviceKeys
} from './bot-device-keys';

const RENEW_WARNING_MS = 30 * 24 * 60 * 60 * 1000;
// Relays refuse events at or after a grant's expiresAt, by their own clocks:
// stop signing this long before it.
const EXPIRY_MARGIN_MS = 10 * 60 * 1000;
// Sequence numbers another process of the bot took first: sign again past
// them (skipSequences), up to 254 numbers on.
const MAX_SIGN_ATTEMPTS = 8;
// verifyAndReserve's reason when the event id or (device key, seq) is taken.
const SEQUENCE_TAKEN_REASON = 'event or sequence number was already used';

function hasLoneSurrogateIn(value: unknown): boolean {
  if (typeof value === 'string') {
    return hasLoneSurrogate(value);
  }
  if (Array.isArray(value)) {
    return value.some(hasLoneSurrogateIn);
  }
  return (
    isRecord(value) &&
    Object.entries(value).some(
      ([key, item]) => hasLoneSurrogate(key) || hasLoneSurrogateIn(item)
    )
  );
}

/**
 * The body exactly as it is sent and signed (plain JSON, no undefined), or
 * why it is not signed. The relays refuse text with a lone surrogate (half
 * an emoji) for good, so such a body is written unsigned instead.
 */
function signableBody(value: unknown): { readonly body: unknown } | string {
  let body: unknown;
  try {
    body = JSON.parse(JSON.stringify(value ?? null));
    canonicalizeEventBody(body);
  } catch {
    return 'the body is not plain JSON';
  }
  return hasLoneSurrogateIn(body)
    ? 'the body holds half an emoji (a lone surrogate), which relays refuse'
    : { body };
}

/**
 * A drop a bot writes through CreateOrUpdateDropUseCase, as the POST /drops
 * request body that would create it: what its signed event commits to.
 */
export function signedBodyOfDropModel(
  model: CreateOrUpdateDropModel
): Record<string, unknown> {
  return {
    wave_id: model.wave_id,
    title: model.title,
    drop_type: model.drop_type,
    reply_to: model.reply_to,
    parts: model.parts.map((part) => ({
      content: part.content,
      quoted_drop: part.quoted_drop,
      media: part.media.map(({ url, mime_type }) => ({ url, mime_type })),
      ...(part.attachments?.length
        ? {
            attachments: part.attachments.map(({ attachment_id }) => ({
              attachment_id
            }))
          }
        : {})
    })),
    referenced_nfts: model.referenced_nfts,
    mentioned_users: model.mentioned_users.map(({ handle }) => ({
      handle_in_content: handle
    })),
    mentioned_waves: model.mentioned_waves,
    mentioned_groups: model.mentioned_groups,
    metadata: model.metadata,
    signature: model.signature,
    ...(model.hide_link_preview === undefined
      ? {}
      : { hide_link_preview: model.hide_link_preview })
  };
}

export interface BotDeviceSignerDeps {
  readonly writes: Pick<DeviceSignedWritesService, 'createDrop' | 'mutateDrop'>;
  readonly grants: Pick<DeviceSigningDb, 'insertGrant'>;
  readonly identities: Pick<IdentitiesDb, 'getProfileIdByWallet'>;
}

// Loaded on first use, not at import: these modules reach most of the drops
// code, which the bots' own modules are part of.
async function loadDefaultDeps(): Promise<BotDeviceSignerDeps> {
  const [{ deviceSignedWritesService }, { deviceSigningDb }, { identitiesDb }] =
    await Promise.all([
      import('./device-signed-writes.service'),
      import('./device-signing.db'),
      import('@/identities/identities.db')
    ]);
  return {
    writes: deviceSignedWritesService,
    grants: deviceSigningDb,
    identities: identitiesDb
  };
}

type SignedWrite<T> = (
  writes: BotDeviceSignerDeps['writes'],
  envelope: DeviceSignatureEnvelope,
  body: unknown,
  botCtx: RequestContext & { authenticationContext: AuthenticationContext },
  write: () => Promise<T>
) => Promise<T>;

export class BotDeviceSigner {
  private readonly logger = Logger.get(this.constructor.name);
  private readonly warned = new Set<string>();
  private readonly storedGrants = new Map<string, Promise<string | null>>();
  private deps: Promise<BotDeviceSignerDeps> | null = null;
  private lastSeq = 0;

  constructor(
    private readonly loadDeps: () => Promise<BotDeviceSignerDeps> = loadDefaultDeps,
    /** Where the keys come from: by default as the settings choose. */
    private readonly keySource: BotDeviceKeySource = new EnvBotDeviceKeySource(),
    private readonly now: () => number = () => Date.now()
  ) {}

  toJSON(): string {
    return 'BotDeviceSigner';
  }

  [inspect.custom](): string {
    return 'BotDeviceSigner';
  }

  /**
   * Posts a drop as a bot: signed when the bot has a usable device key,
   * unsigned as before when not. `body` is the POST /drops request body the
   * post commits to.
   */
  async createDrop<T extends { readonly id: string }>(
    botProfileId: string | null,
    {
      waveId,
      replyToDropId,
      body
    }: {
      readonly waveId: string;
      readonly replyToDropId: string | null;
      readonly body: unknown;
    },
    write: () => Promise<T>,
    ctx: RequestContext
  ): Promise<T> {
    return this.signedOrUnsigned(
      botProfileId,
      {
        kind: DeviceEventKind.POST,
        waveId,
        refs: replyToDropId ? [replyToDropId] : [],
        body
      },
      (writes, envelope, signedBody, botCtx, tracked) =>
        writes.createDrop(
          { envelope, waveId, replyToDropId, body: signedBody },
          tracked,
          botCtx
        ),
      write,
      ctx
    );
  }

  /** An edit, delete or reaction by a bot, signed as createDrop is. */
  async mutateDrop<T>(
    botProfileId: string | null,
    {
      kind,
      dropId,
      waveId,
      body
    }: {
      readonly kind: Exclude<DeviceEventKind, DeviceEventKind.POST>;
      readonly dropId: string;
      readonly waveId: string;
      readonly body: unknown;
    },
    write: () => Promise<T>,
    ctx: RequestContext
  ): Promise<T> {
    return this.signedOrUnsigned(
      botProfileId,
      { kind, waveId, refs: [dropId], body },
      (writes, envelope, signedBody, botCtx, tracked) =>
        writes.mutateDrop(
          { envelope, kind, dropId, waveId, body: signedBody },
          tracked,
          botCtx
        ),
      write,
      ctx
    );
  }

  /**
   * Signs a post a bot wrote inside a transaction that has committed since
   * (see CommittedDropSignatures). The event is stored only now, after the
   * drop exists. Best effort: a failure is logged, never thrown.
   */
  async signCommittedDrop(
    botProfileId: string | null,
    {
      dropId,
      waveId,
      replyToDropId,
      body
    }: {
      readonly dropId: string;
      readonly waveId: string;
      readonly replyToDropId: string | null;
      readonly body: unknown;
    },
    ctx: RequestContext = {}
  ): Promise<void> {
    try {
      await this.createDrop(
        botProfileId,
        { waveId, replyToDropId, body },
        async () => ({ id: dropId }),
        { timer: ctx.timer }
      );
    } catch (error) {
      this.logger.warn(
        `[BOT DROP LEFT UNSIGNED] [DROP ${dropId}] ${(error as Error)?.message ?? error}`
      );
      this.alarmIfListed(
        botProfileId,
        `[DROP ${dropId}] ${(error as Error)?.message ?? error}`
      );
    }
  }

  /**
   * For a bot that writes through the HTTP API: the device_signature of a
   * request body (`target.body`, sent exactly as given), or undefined when
   * the bot writes unsigned.
   */
  async envelopeFor(
    botProfileId: string | null,
    target: SignedWriteTarget
  ): Promise<DeviceSignatureEnvelope | undefined> {
    const key = await this.usableKey(botProfileId);
    if (!key) {
      return undefined;
    }
    const prepared = signableBody(target.body);
    if (typeof prepared === 'string') {
      this.logger.warn(
        `[BOT DROP WRITTEN UNSIGNED] [PROFILE ${key.profileId}] ${prepared}`
      );
      this.alarmIfListed(key.profileId, `[GRANT ${key.grant.id}] ${prepared}`);
      return undefined;
    }
    try {
      return await this.envelope(key, { ...target, body: prepared.body });
    } catch (error) {
      const reason = `[GRANT ${key.grant.id}] [${(error as Error)?.message ?? error}]`;
      this.logger.warn(
        `[BOT DROP WRITTEN UNSIGNED] [PROFILE ${key.profileId}] ${reason}`
      );
      this.alarmIfListed(key.profileId, reason);
      return undefined;
    }
  }

  /**
   * The profile of a bot known by its wallet. Null when no bot has a key
   * (without reading the database) or when the lookup fails (logged).
   */
  async profileIdOfWallet(wallet: string): Promise<string | null> {
    if (!this.keySource.mayHaveKeys()) {
      return null;
    }
    try {
      const { identities } = await this.dependencies();
      return await identities.getProfileIdByWallet(wallet.toLowerCase());
    } catch (error) {
      const reason = `[WALLET ${wallet}] the bot's profile could not be read: ${(error as Error)?.message ?? error}`;
      if (this.keySource.listsBots()) {
        this.logger.warn(`[BOT DROPS UNSIGNED] ${reason}`);
      } else {
        this.warnOnce('wallet lookup', `[BOT SIGNER OFF] ${reason}`);
      }
      return null;
    }
  }

  private dependencies(): Promise<BotDeviceSignerDeps> {
    this.deps ??= this.loadDeps().catch((error) => {
      this.deps = null;
      throw error;
    });
    return this.deps;
  }

  private async signedOrUnsigned<T>(
    botProfileId: string | null,
    target: SignedWriteTarget,
    signedWrite: SignedWrite<T>,
    write: () => Promise<T>,
    ctx: RequestContext
  ): Promise<T> {
    if (ctx.connection) {
      // The event would be stored on other connections before the caller's
      // transaction commits, and stay behind if it rolls back.
      this.warnOnce(
        'in transaction',
        `[BOT DROP WRITTEN UNSIGNED] a bot write ran inside a caller's transaction; sign it after the commit with CommittedDropSignatures`
      );
      this.alarmIfListed(
        botProfileId,
        "written inside a caller's transaction; sign it after the commit with CommittedDropSignatures"
      );
      return write();
    }
    const key = await this.usableKey(botProfileId);
    if (!key) {
      return write();
    }
    const prepared = signableBody(target.body);
    if (typeof prepared === 'string') {
      this.logger.warn(
        `[BOT DROP WRITTEN UNSIGNED] [PROFILE ${key.profileId}] ${prepared}`
      );
      this.alarmIfListed(key.profileId, `[GRANT ${key.grant.id}] ${prepared}`);
      return write();
    }
    const botCtx = {
      timer: ctx.timer,
      authenticationContext: AuthenticationContext.fromProfileId(key.profileId)
    };
    for (let attempt = 1; ; attempt++) {
      let wrote = false;
      const tracked = () => {
        wrote = true;
        return write();
      };
      let envelope: DeviceSignatureEnvelope | null = null;
      try {
        const { writes } = await this.dependencies();
        envelope = await this.envelope(key, {
          ...target,
          body: prepared.body
        });
        return await signedWrite(
          writes,
          envelope,
          prepared.body,
          botCtx,
          tracked
        );
      } catch (error) {
        // The write's own errors are the caller's. Anything before it (a
        // refusal, a database error in the checks) leaves it to run unsigned.
        if (wrote) {
          throw error;
        }
        if (envelope && isSequenceTaken(error) && attempt < MAX_SIGN_ATTEMPTS) {
          this.skipSequences(envelope.seq, attempt);
          continue;
        }
        const reason = `[GRANT ${key.grant.id}] [${(error as Error)?.message ?? error}]`;
        this.logger.warn(
          `[BOT DROP WRITTEN UNSIGNED] [PROFILE ${key.profileId}] ${reason}`
        );
        this.alarmIfListed(key.profileId, reason);
        return write();
      }
    }
  }

  /**
   * After a sequence number another process of the bot took first: the next
   * try lands 2, 4, 8 ... further on, past a burst of that process's numbers.
   */
  private skipSequences(taken: number, attempt: number): void {
    this.lastSeq = Math.max(this.lastSeq, taken + 2 ** attempt - 1);
  }

  private async usableKey(
    botProfileId: string | null
  ): Promise<BotDeviceKey | null> {
    const key = await this.keyOf(botProfileId);
    if (!key) {
      return null;
    }
    // Every write the failed store leaves unsigned is reported, also writes
    // that waited on the same store.
    const problem = await this.ensureGrantStored(key);
    if (problem !== null) {
      this.dropUnsigned(
        key.profileId,
        `store ${key.grant.id}`,
        `[GRANT ${key.grant.id}] the device grant could not be stored: ${problem}`
      );
      return null;
    }
    return key;
  }

  private async keyOf(
    botProfileId: string | null
  ): Promise<BotDeviceKey | null> {
    if (botProfileId === null) {
      // No key can be this bot's: nothing is loaded.
      this.dropUnsigned(
        null,
        'profile null',
        `no device key in ${this.keySource.label}, so this bot's drops don't reach the 6529 relays`
      );
      return null;
    }
    if (!this.keySource.mayHaveKey(botProfileId)) {
      // Not a bot that signs (WAVES_BOT_SIGNER_PROFILE_IDS): no AWS call.
      this.dropUnsigned(
        botProfileId,
        `profile ${botProfileId}`,
        `not one of the bots that sign with ${this.keySource.label}, so this bot's drops don't reach the 6529 relays`
      );
      return null;
    }
    const keys = await this.keySource.keys();
    if (!keys.size) {
      this.dropUnsigned(
        botProfileId,
        'none',
        `[${this.keySource.label} has no keys] 6529.io's bots write drops without a device signature, so their drops don't reach the 6529 relays`
      );
      return null;
    }
    // Profile ids are UUIDs: KMS records are keyed in lower case.
    const key = keys.get(botProfileId) ?? keys.get(botProfileId.toLowerCase());
    if (!key) {
      this.dropUnsigned(
        botProfileId,
        `profile ${botProfileId}`,
        `no device key in ${this.keySource.label}, so this bot's drops don't reach the 6529 relays`
      );
      return null;
    }
    const expiresAt = Number(key.grant.expires_at);
    const now = this.now();
    const expiry = formatGrantExpiryDateUtc(Math.floor(expiresAt / 1000));
    if (expiresAt - EXPIRY_MARGIN_MS <= now) {
      this.dropUnsigned(
        key.profileId,
        `expired ${key.grant.id}`,
        `[GRANT ${key.grant.id}] the device grant expired (or expires within 10 minutes) on ${expiry}; make a new one with 6529 run waves:bot-device-grant`
      );
      return null;
    }
    if (now < Number(key.grant.issued_at)) {
      this.dropUnsigned(
        key.profileId,
        `early ${key.grant.id}`,
        `[GRANT ${key.grant.id}] the device grant starts at ${new Date(Number(key.grant.issued_at)).toISOString()}, after this clock's time`
      );
      return null;
    }
    if (expiresAt - now <= RENEW_WARNING_MS) {
      // Once a day (UTC) per grant, so a long-lived process says it again.
      this.warnOnce(
        `renew ${key.grant.id} ${new Date(now).toISOString().slice(0, 10)}`,
        `[BOT DEVICE GRANT EXPIRING] [PROFILE ${key.profileId}] [GRANT ${key.grant.id}] the device grant expires on ${expiry}; make a new one with 6529 run waves:bot-device-grant`
      );
    }
    return key;
  }

  /**
   * A listed bot's drop goes out unsigned: [BOT DROPS UNSIGNED] with the
   * reason, on every such write (an alarm). True when it was logged.
   */
  private alarmIfListed(profileId: string | null, reason: string): boolean {
    if (profileId === null || !this.keySource.listed(profileId)) {
      return false;
    }
    this.logger.warn(`[BOT DROPS UNSIGNED] [PROFILE ${profileId}] ${reason}`);
    return true;
  }

  /**
   * A drop goes out unsigned before signing starts: the alarm for a listed
   * bot, else [BOT SIGNER OFF] (routine: no KMS settings, a bot that does
   * not sign, the legacy seeds), once per topic.
   *
   * @internal Public only for CommittedDropSignatures.
   */
  dropUnsigned(profileId: string | null, topic: string, reason: string): void {
    if (!this.alarmIfListed(profileId, reason)) {
      this.warnOnce(
        topic,
        `[BOT SIGNER OFF] [PROFILE ${profileId ?? 'unknown'}] ${reason}`
      );
    }
  }

  private warnOnce(topic: string, message: string): void {
    if (!this.warned.has(topic)) {
      this.warned.add(topic);
      this.logger.warn(message);
    }
  }

  /**
   * Stores the bot's grant in device_grants once per process, as a sign-in
   * stores a browser's, so a signed write and the relays find its proof.
   * Idempotent on the grant id: a grant stored or revoked earlier stays so.
   */
  /** Null once stored, else why not. */
  private ensureGrantStored(key: BotDeviceKey): Promise<string | null> {
    let stored = this.storedGrants.get(key.grant.id);
    if (!stored) {
      stored = this.storeGrant(key);
      this.storedGrants.set(key.grant.id, stored);
    }
    return stored;
  }

  private async storeGrant(key: BotDeviceKey): Promise<string | null> {
    try {
      const { grants } = await this.dependencies();
      await grants.insertGrant(key.grant, {});
      return null;
    } catch (error) {
      // Tried again on the next write.
      this.storedGrants.delete(key.grant.id);
      return String((error as Error)?.message ?? error);
    }
  }

  /**
   * The signed envelope of a write. Signing (a KMS call for a KMS key) may
   * throw: callers call this before the write runs, so it then runs
   * unsigned.
   */
  private async envelope(
    key: BotDeviceKey,
    target: SignedWriteTarget
  ): Promise<DeviceSignatureEnvelope> {
    const claimedTime = this.now();
    // As a browser picks it: never below the clock, never repeated here.
    this.lastSeq = Math.max(this.lastSeq + 1, claimedTime);
    const seq = this.lastSeq;
    const body = canonicalizeEventBody(target.body);
    const eventId = computeDeviceEventId({
      kind: target.kind,
      kindVersion: DEVICE_EVENT_KIND_VERSION,
      wave: target.waveId,
      author: key.grant.wallet,
      keyType: DEVICE_EVENT_KEY_TYPE,
      deviceKey: key.grant.device_key,
      authRef: key.grant.id,
      seq,
      anchor: DEVICE_EVENT_ANCHOR,
      claimedTime,
      refs: target.refs,
      bodyHash: body.bodyHash,
      bodySize: body.bodySize
    });
    return {
      grant_id: key.grant.id,
      seq,
      claimed_time: claimedTime,
      signature: await key.sign(eventId)
    };
  }
}

function isSequenceTaken(error: unknown): boolean {
  return String((error as Error)?.message ?? '').endsWith(
    SEQUENCE_TAKEN_REASON
  );
}

export const botDeviceSigner = new BotDeviceSigner();

/** A bot post written inside a transaction, to sign once it committed. */
export interface CommittedDrop {
  readonly botProfileId: string | null;
  readonly dropId: string;
  readonly waveId: string;
  readonly replyToDropId: string | null;
  /** The POST /drops request body the post commits to. */
  readonly body: unknown;
}

/**
 * Bot posts written inside a transaction, signed after it commits: add each
 * post inside the transaction, then call signCommitted() once it committed.
 * A transaction that rolls back never reaches that call, so no event is
 * stored for a drop that never existed, and every event is stored after its
 * drop is visible.
 */
export class CommittedDropSignatures {
  private readonly logger = Logger.get(this.constructor.name);
  private readonly drops: CommittedDrop[] = [];

  constructor(private readonly signer: BotDeviceSigner = botDeviceSigner) {}

  add(drop: CommittedDrop): void {
    this.drops.push(drop);
  }

  /** `ctx` is the caller's own context, outside the committed transaction. */
  async signCommitted(ctx: RequestContext = {}): Promise<void> {
    const drops = this.drops.splice(0);
    if (ctx.connection && drops.length) {
      // Still inside an outer transaction, whose commit is not known here.
      for (const drop of drops) {
        this.signer.dropUnsigned(
          drop.botProfileId,
          'outer transaction',
          `[DROP ${drop.dropId}] written inside an outer transaction, so it stays unsigned`
        );
      }
      return;
    }
    for (const drop of drops) {
      await this.signer.signCommittedDrop(drop.botProfileId, drop, ctx);
    }
  }
}
