import * as Joi from 'joi';
import { AuthenticationContext } from '@/auth-context';
import { dropsDb, DropsDb } from '@/drops/drops.db';
import { DeviceGrantEntity } from '@/entities/IDeviceGrant';
import { DropType } from '@/entities/IDrop';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { DeviceSignedEventEntity } from '@/entities/IDeviceSignedEvent';
import { ApiCompliantException, NotFoundException } from '@/exceptions';
import { identitiesDb, IdentitiesDb } from '@/identities/identities.db';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import {
  DeviceGrantScope,
  deserializeDeviceGrantScopes
} from './device-grant-message';
import {
  canonicalizeEventBody,
  CanonicalEventBody,
  computeDeviceEventId,
  DEVICE_EVENT_ANCHOR,
  DEVICE_EVENT_KEY_TYPE,
  DEVICE_EVENT_KIND_VERSION,
  DeviceEventKind,
  verifyEd25519EventSignature
} from './device-event';
import {
  WaveRelayScope,
  waveRelayScope,
  WAVES_ON_CHAIN_FLAG_ENV,
  WAVES_SWITCH_ON_AT_ENV,
  wavesSwitchedOn
} from '@/wave-relay-publish/wave-relay-scope';
import { DeviceSigningDb, deviceSigningDb } from './device-signing.db';

export const DEVICE_SIGNATURE_FIELD = 'device_signature';
export const DEVICE_SIGNATURE_MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
export const INVALID_DEVICE_SIGNATURE_PREFIX = 'Invalid device signature:';

/**
 * From waves' switch-on to the 6529 chain, drops travel peer to peer as
 * device-signed events, so a write without a device signature can't reach
 * the relays. With FEATURE_WAVES_DEVICE_SIGNATURE_REQUIRED=true, from the
 * switch-on (WAVES_SWITCH_ON_AT, or FEATURE_WAVES_ON_CHAIN=true), drop
 * posts, edits, deletes and reactions without one are refused, except in
 * direct messages and every other wave that stays on 6529.io (they stay
 * off the relays: wave-relay-scope.ts). The flag can be set ahead of the
 * switch-on: nothing is refused before it.
 */
export const DEVICE_SIGNATURE_REQUIRED_CODE = 'DEVICE_SIGNATURE_REQUIRED';

/**
 * Read by people on 6529.io and by apps and scripts that call the API, so
 * it names what each needs: a person signs in again, an app or script needs
 * a device grant for the profile.
 */
export const DEVICE_SIGNATURE_REQUIRED_MESSAGE =
  `Writes in waves that moved to the 6529 Network are signed by your device. ` +
  `On 6529.io, sign in again on this device to set it up, then try again. ` +
  `Apps and scripts need a device grant for the profile to sign posts, edits, deletes and reactions in these waves.`;

export const DEVICE_SIGNATURE_REQUIRED_PROXY_MESSAGE =
  `In waves that moved to the 6529 Network, posts are signed by the author's own device, ` +
  `so a proxy can't post, edit, delete or react for them.`;

/**
 * POST /drops/{id}/ratings takes no signature, so no device grant makes a
 * chat-drop rating in a moved wave pass there. The same +1 or -1 can be
 * sent as a device-signed reaction.
 */
export const DEVICE_SIGNATURE_REQUIRED_CHAT_RATING_MESSAGE =
  `Ratings of chat posts in waves that moved to the 6529 Network can't be sent here. ` +
  `Send a +1 or -1 reaction, signed by your device, instead.`;

const requirementLogger = Logger.get('DEVICE_SIGNATURE_REQUIRED');
let warnedNoSwitchOn = false;

/**
 * Whether writes without a device signature are refused now: the flag is
 * on and waves have switched on (wavesSwitchedOn). Read on each request,
 * so a process that started before WAVES_SWITCH_ON_AT refuses from that
 * time on. A wave that stays on 6529.io is never refused (see
 * assertUnsignedWriteAllowed). The flag with no switch-on set at all
 * (neither WAVES_SWITCH_ON_AT nor FEATURE_WAVES_ON_CHAIN) refuses nothing,
 * and says so once; a WAVES_SWITCH_ON_AT that is not a time is logged by
 * wavesSwitchedOn.
 */
export function isDeviceSignatureRequired(
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMillis: number = Date.now()
): boolean {
  if (env.FEATURE_WAVES_DEVICE_SIGNATURE_REQUIRED !== 'true') return false;
  if (
    !warnedNoSwitchOn &&
    env[WAVES_ON_CHAIN_FLAG_ENV] !== 'true' &&
    !env[WAVES_SWITCH_ON_AT_ENV]?.trim()
  ) {
    warnedNoSwitchOn = true;
    requirementLogger.warn(
      `[DEVICE SIGNATURES NOT REQUIRED] FEATURE_WAVES_DEVICE_SIGNATURE_REQUIRED is true, but neither ${WAVES_SWITCH_ON_AT_ENV} nor ${WAVES_ON_CHAIN_FLAG_ENV} is set: nothing is refused until one is`
    );
  }
  return wavesSwitchedOn(env, nowMillis);
}

export class DeviceSignatureRequiredException extends ApiCompliantException {
  constructor(message: string = DEVICE_SIGNATURE_REQUIRED_MESSAGE) {
    super(message, DEVICE_SIGNATURE_REQUIRED_CODE);
  }

  getStatusCode(): number {
    return 403;
  }
}

export class InvalidDeviceSignatureException extends ApiCompliantException {
  constructor(reason: string) {
    super(
      `${INVALID_DEVICE_SIGNATURE_PREFIX} ${reason}`,
      'INVALID_DEVICE_SIGNATURE'
    );
  }

  getStatusCode(): number {
    return 400;
  }
}

/**
 * The event's reservation failed: this event, or its sequence number, was
 * used already. Thrown only after the signature verified.
 */
export class DeviceEventAlreadyUsedException extends InvalidDeviceSignatureException {
  constructor(readonly eventId: string) {
    super('event or sequence number was already used');
  }
}

export interface DeviceSignatureEnvelope {
  readonly grant_id: string;
  readonly seq: number;
  readonly claimed_time: number;
  readonly signature: string;
}

const DeviceSignatureEnvelopeSchema: Joi.ObjectSchema<DeviceSignatureEnvelope> =
  Joi.object<DeviceSignatureEnvelope>({
    grant_id: Joi.string()
      .pattern(/^0x[0-9a-f]{64}$/)
      .required(),
    seq: Joi.number()
      .integer()
      .strict()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .required(),
    claimed_time: Joi.number()
      .integer()
      .strict()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .required(),
    signature: Joi.string()
      .pattern(/^0x[0-9a-f]{128}$/)
      .required()
  })
    .required()
    .unknown(false);

const KIND_SCOPES: Record<DeviceEventKind, DeviceGrantScope> = {
  [DeviceEventKind.POST]: 'post',
  [DeviceEventKind.EDIT]: 'edit',
  [DeviceEventKind.TOMBSTONE]: 'delete',
  [DeviceEventKind.REACT]: 'react'
};

type AuthorSignatureEffect = 'none' | 'set' | 'clear';

// What a successful write does to drop_author_signatures.
const SIGNED_AUTHOR_SIGNATURE_EFFECT: Record<
  DeviceEventKind,
  AuthorSignatureEffect
> = {
  [DeviceEventKind.POST]: 'set',
  [DeviceEventKind.EDIT]: 'set',
  [DeviceEventKind.TOMBSTONE]: 'clear',
  [DeviceEventKind.REACT]: 'none'
};

const UNSIGNED_AUTHOR_SIGNATURE_EFFECT: Record<
  DeviceEventKind,
  AuthorSignatureEffect
> = {
  [DeviceEventKind.POST]: 'none',
  [DeviceEventKind.EDIT]: 'clear',
  [DeviceEventKind.TOMBSTONE]: 'clear',
  [DeviceEventKind.REACT]: 'none'
};

export type SignedWriteContext = RequestContext & {
  readonly authenticationContext: AuthenticationContext;
  /**
   * Set only for an event read from the 6529 relays (src/wave-drop-index),
   * already checked against its grant. See RelayEventTimes.
   */
  readonly relayEvent?: RelayEventTimes;
};

/**
 * A relay event's times and anchor. The grant must be usable both when the
 * event was signed (its claimed time) and when 6529.io first saw it, so a
 * key revoked or expired since cannot post under an earlier time; the
 * claimed time may be up to RELAY_EVENT_MAX_AGE_MS before 6529.io saw it
 * (a device that was offline) and no more than the API's clock skew after.
 */
export interface RelayEventTimes {
  readonly signedAt: number;
  readonly seenAt: number;
  readonly anchor: number;
}

export const RELAY_EVENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface SignedWriteTarget {
  readonly kind: DeviceEventKind;
  readonly waveId: string;
  readonly refs: readonly string[];
  // Value that is canonicalized and hashed; null when the event has no body.
  readonly body: unknown;
}

export interface ReservedDeviceEvent {
  readonly eventId: string;
  readonly grantId: string;
  readonly kind: DeviceEventKind;
  // Server receive time; orders concurrent signed writes on one drop.
  readonly receivedAt: number;
}

export interface StrippedDeviceSignature<T> {
  readonly body: T;
  // undefined when the request carried no device_signature member.
  readonly envelope: unknown;
}

/**
 * Removes device_signature from a parsed request body. The returned body is
 * exactly what the device key signed and what the existing write logic sees.
 */
export function stripDeviceSignature<T>(body: T): StrippedDeviceSignature<T> {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    !(DEVICE_SIGNATURE_FIELD in body)
  ) {
    return { body, envelope: undefined };
  }
  const { [DEVICE_SIGNATURE_FIELD]: envelope, ...rest } = body as Record<
    string,
    unknown
  >;
  return { body: rest as T, envelope };
}

function buildEventRow({
  eventId,
  target,
  grant,
  envelope,
  body,
  profileId,
  receivedAt,
  anchor
}: {
  readonly eventId: string;
  readonly target: SignedWriteTarget;
  readonly grant: DeviceGrantEntity;
  readonly envelope: DeviceSignatureEnvelope;
  readonly body: CanonicalEventBody;
  readonly profileId: string;
  readonly receivedAt: number;
  readonly anchor: number;
}): DeviceSignedEventEntity {
  return {
    id: eventId,
    kind: target.kind,
    kind_version: DEVICE_EVENT_KIND_VERSION,
    wave_id: target.waveId,
    drop_id: null,
    author: grant.wallet,
    profile_id: profileId,
    key_type: DEVICE_EVENT_KEY_TYPE,
    device_key: grant.device_key,
    grant_id: grant.id,
    seq: envelope.seq,
    anchor,
    claimed_time: envelope.claimed_time,
    refs: JSON.stringify(target.refs),
    body: body.canonical,
    body_hash: body.bodyHash,
    body_size: body.bodySize,
    signature: envelope.signature,
    created_at: receivedAt
  };
}

export class DeviceSignedWritesService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly db: DeviceSigningDb,
    private readonly identities: IdentitiesDb,
    private readonly drops: DropsDb,
    private readonly now: () => number = () => Date.now(),
    private readonly waveScope: Pick<
      WaveRelayScope,
      'staysOnSite'
    > = waveRelayScope
  ) {}

  /**
   * POST /drops: the wave and reply target come from the request. A signed
   * write is handed its verified event's id (unsigned: undefined). When the
   * event was used already, `alreadyWritten` may answer with what it wrote
   * (the same post sent twice); else the write is refused.
   */
  async createDrop<T extends { readonly id: string }>(
    {
      envelope,
      waveId,
      replyToDropId,
      body,
      alreadyWritten
    }: {
      readonly envelope: unknown;
      readonly waveId: string;
      readonly replyToDropId: string | null | undefined;
      readonly body: unknown;
      readonly alreadyWritten?: (eventId: string) => Promise<T | null>;
    },
    write: (eventId?: string) => Promise<T>,
    ctx: SignedWriteContext
  ): Promise<T> {
    if (envelope === undefined) {
      if (this.signatureRequired()) {
        await this.assertUnsignedWriteAllowed({ waveId }, ctx);
      }
      return write();
    }
    let reservation: ReservedDeviceEvent;
    try {
      reservation = await this.verifyAndReserve(
        envelope,
        {
          kind: DeviceEventKind.POST,
          waveId,
          refs: replyToDropId ? [replyToDropId] : [],
          body
        },
        ctx
      );
    } catch (error) {
      const written =
        error instanceof DeviceEventAlreadyUsedException && alreadyWritten
          ? await alreadyWritten(error.eventId)
          : null;
      if (written) return written;
      throw error;
    }
    return this.runReserved(
      reservation,
      () => write(reservation.eventId),
      (created) => created.id,
      ctx
    );
  }

  /** Attach a signed post inside the transaction that created the drop. */
  async recordCreatedDropSignature(
    {
      dropId,
      waveId,
      body,
      envelope
    }: {
      readonly dropId: string;
      readonly waveId: string;
      readonly body: unknown;
      readonly envelope: DeviceSignatureEnvelope;
    },
    ctx: SignedWriteContext
  ): Promise<void> {
    if (!ctx.connection) {
      throw new Error(
        'Recording a created drop signature requires its transaction'
      );
    }
    const reservation = await this.verifyAndReserve(
      envelope,
      { kind: DeviceEventKind.POST, waveId, refs: [], body },
      ctx
    );
    await this.finalizeInTransaction(reservation, dropId, ctx);
  }

  /**
   * Edit, delete and reaction writes on an existing drop. The wave is the
   * drop's stored wave; pass it when the caller already loaded it.
   */
  async mutateDrop<T>(
    {
      envelope,
      kind,
      dropId,
      waveId,
      body
    }: {
      readonly envelope: unknown;
      readonly kind: Exclude<DeviceEventKind, DeviceEventKind.POST>;
      readonly dropId: string;
      readonly waveId?: string;
      readonly body: unknown;
    },
    write: () => Promise<T>,
    ctx: SignedWriteContext
  ): Promise<T> {
    if (envelope === undefined) {
      if (this.signatureRequired()) {
        await this.assertUnsignedWriteAllowed({ waveId, dropId }, ctx);
      }
      return this.runUnsigned(kind, dropId, write, ctx);
    }
    const storedWaveId =
      waveId ?? (await this.drops.findWaveIdByDropId(dropId, ctx));
    if (!storedWaveId) {
      if (kind === DeviceEventKind.TOMBSTONE) {
        // Deleting a missing drop is a no-op today; nothing to sign or store.
        return write();
      }
      throw new NotFoundException(`Drop ${dropId} not found`);
    }
    const reservation = await this.verifyAndReserve(
      envelope,
      { kind, waveId: storedWaveId, refs: [dropId], body },
      ctx
    );
    if (SIGNED_AUTHOR_SIGNATURE_EFFECT[kind] !== 'none') {
      // Fail safe: if finalize later fails, the drop reads as not author
      // signed instead of pointing at an event for older content.
      await this.clearAuthorSignatureBeforeAuthorWrite(dropId, ctx);
    }
    return this.runReserved(reservation, write, () => dropId, ctx);
  }

  /**
   * Steps 1-7 of the signed write check. Throws
   * InvalidDeviceSignatureException on any failure; on success the event row
   * is reserved and must be finalized or released by the caller.
   */
  async verifyAndReserve(
    rawEnvelope: unknown,
    target: SignedWriteTarget,
    ctx: SignedWriteContext
  ): Promise<ReservedDeviceEvent> {
    const envelope = this.validateEnvelope(rawEnvelope);
    const { authenticationContext } = ctx;
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new InvalidDeviceSignatureException(
        'not available when acting as a proxy'
      );
    }
    const now = this.now();
    const relay = ctx.relayEvent;
    if (relay) {
      if (relay.signedAt !== envelope.claimed_time) {
        throw new InvalidDeviceSignatureException(
          'relay event time differs from its claimed_time'
        );
      }
      if (
        envelope.claimed_time < relay.seenAt - RELAY_EVENT_MAX_AGE_MS ||
        envelope.claimed_time >
          relay.seenAt + DEVICE_SIGNATURE_MAX_CLOCK_SKEW_MS
      ) {
        throw new InvalidDeviceSignatureException(
          'relay event claimed_time is too far from when it was first seen'
        );
      }
    }
    const grant = await this.loadUsableGrant(
      envelope.grant_id,
      target,
      // A relay event: usable when signed and when first seen.
      relay ? Math.max(relay.signedAt, relay.seenAt) : now,
      ctx,
      relay !== undefined
    );
    const profileId = await this.assertGrantWalletIsActingProfile(grant, ctx);
    if (
      !relay &&
      Math.abs(envelope.claimed_time - now) > DEVICE_SIGNATURE_MAX_CLOCK_SKEW_MS
    ) {
      throw new InvalidDeviceSignatureException(
        'claimed_time is more than 10 minutes from server time'
      );
    }
    const body = this.canonicalizeBody(target.body);
    const eventId = computeDeviceEventId({
      kind: target.kind,
      kindVersion: DEVICE_EVENT_KIND_VERSION,
      wave: target.waveId,
      author: grant.wallet,
      keyType: DEVICE_EVENT_KEY_TYPE,
      deviceKey: grant.device_key,
      authRef: grant.id,
      seq: envelope.seq,
      anchor: relay?.anchor ?? DEVICE_EVENT_ANCHOR,
      claimedTime: envelope.claimed_time,
      refs: target.refs,
      bodyHash: body.bodyHash,
      bodySize: body.bodySize
    });
    if (
      !verifyEd25519EventSignature({
        deviceKey: grant.device_key,
        eventId,
        signature: envelope.signature
      })
    ) {
      throw new InvalidDeviceSignatureException('signature does not verify');
    }
    const event = buildEventRow({
      eventId,
      target,
      grant,
      envelope,
      body,
      profileId,
      receivedAt: now,
      anchor: relay?.anchor ?? DEVICE_EVENT_ANCHOR
    });
    if (!(await this.db.reserveEvent(event, ctx))) {
      throw new DeviceEventAlreadyUsedException(eventId);
    }
    return {
      eventId,
      grantId: grant.id,
      kind: target.kind,
      receivedAt: now
    };
  }

  private validateEnvelope(rawEnvelope: unknown): DeviceSignatureEnvelope {
    const { error, value } =
      DeviceSignatureEnvelopeSchema.validate(rawEnvelope);
    if (error) {
      throw new InvalidDeviceSignatureException(
        `malformed envelope (${error.message})`
      );
    }
    return value;
  }

  private async loadUsableGrant(
    grantId: string,
    target: SignedWriteTarget,
    now: number,
    ctx: RequestContext,
    // A relay event: a grant revoked after `now` (the later of when it was
    // signed and first seen) still covers it.
    revokedOnlyBefore = false
  ): Promise<DeviceGrantEntity> {
    const grant = ctx.connection
      ? await this.db.lockGrant(grantId, ctx)
      : await this.db.findGrantById(grantId, { timer: ctx.timer });
    if (!grant) {
      throw new InvalidDeviceSignatureException('unknown grant');
    }
    if (
      grant.revoked_at !== null &&
      (!revokedOnlyBefore || now > Number(grant.revoked_at))
    ) {
      throw new InvalidDeviceSignatureException('grant was revoked');
    }
    if (Number(grant.expires_at) <= now) {
      throw new InvalidDeviceSignatureException('grant expired');
    }
    const scope = KIND_SCOPES[target.kind];
    if (!deserializeDeviceGrantScopes(grant.scopes).includes(scope)) {
      throw new InvalidDeviceSignatureException(
        `grant does not include the ${scope} scope`
      );
    }
    return grant;
  }

  /**
   * Grants are profile scoped: a grant from any wallet of the acting profile
   * authorizes writes for that profile. Ownership is resolved on every write,
   * so a wallet that leaves the profile's consolidation stops authorizing
   * writes immediately, whatever the grant's expiry.
   */
  private async assertGrantWalletIsActingProfile(
    grant: DeviceGrantEntity,
    ctx: SignedWriteContext
  ): Promise<string> {
    const actingProfileId = ctx.authenticationContext.getActingAsId();
    if (!actingProfileId) {
      throw new InvalidDeviceSignatureException(
        'grant wallet does not belong to the acting profile'
      );
    }
    const grantProfileId = ctx.connection
      ? (
          await this.identities.getIdentityByWallet(
            grant.wallet,
            ctx.connection
          )
        )?.profile_id
      : await this.identities.getProfileIdByWallet(grant.wallet);
    if (grantProfileId !== actingProfileId) {
      throw new InvalidDeviceSignatureException(
        'grant wallet does not belong to the acting profile'
      );
    }
    return actingProfileId;
  }

  private canonicalizeBody(body: unknown): CanonicalEventBody {
    try {
      return canonicalizeEventBody(body);
    } catch {
      throw new InvalidDeviceSignatureException('body cannot be canonicalized');
    }
  }

  private async runReserved<T>(
    reservation: ReservedDeviceEvent,
    write: () => Promise<T>,
    dropIdOf: (result: T) => string,
    ctx: RequestContext
  ): Promise<T> {
    let result: T;
    try {
      result = await write();
    } catch (error) {
      await this.releaseReservation(reservation, ctx);
      throw error;
    }
    await this.finalize(reservation, dropIdOf(result), ctx);
    return result;
  }

  /** isDeviceSignatureRequired at this service's clock, per request. */
  private signatureRequired(): boolean {
    return isDeviceSignatureRequired(process.env, this.now());
  }

  /**
   * Refuses a write without a device signature once they are required,
   * except in a direct message or another wave that stays on 6529.io.
   */
  private async assertUnsignedWriteAllowed(
    target: { readonly waveId?: string; readonly dropId?: string },
    ctx: SignedWriteContext,
    message: string = DEVICE_SIGNATURE_REQUIRED_MESSAGE
  ): Promise<void> {
    // On the writer: a drop or direct message made a moment ago counts.
    const wave = await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const waveId =
          target.waveId ??
          (target.dropId
            ? (await this.drops.findDropById(target.dropId, connection))
                ?.wave_id
            : undefined);
        return waveId
          ? this.drops.findWaveByIdOrNull(waveId, connection)
          : null;
      }
    );
    // A missing drop or wave answers as it does today (not found, or a
    // delete that does nothing); a direct message stays open.
    if (!wave || wave.is_direct_message) {
      return;
    }
    // A wave that stays on 6529.io stays open as today: its drops never go
    // to the relays.
    if (await this.waveScope.staysOnSite(wave.id)) {
      return;
    }
    throw new DeviceSignatureRequiredException(
      ctx.authenticationContext.isAuthenticatedAsProxy()
        ? DEVICE_SIGNATURE_REQUIRED_PROXY_MESSAGE
        : message
    );
  }

  /**
   * A rating of a chat drop is the rater's +1 or -1 reaction, written with
   * no signature: refused in a wave once signatures are required. Ratings
   * of entries are votes, not reactions, and pass.
   */
  async assertUnsignedChatRatingAllowed(
    dropId: string,
    ctx: SignedWriteContext
  ): Promise<void> {
    if (!this.signatureRequired()) {
      return;
    }
    const drop = await this.db.executeNativeQueriesInTransaction((connection) =>
      this.drops.findDropById(dropId, connection)
    );
    if (drop?.drop_type === DropType.CHAT) {
      await this.assertUnsignedWriteAllowed(
        { waveId: drop.wave_id },
        ctx,
        DEVICE_SIGNATURE_REQUIRED_CHAT_RATING_MESSAGE
      );
    }
  }

  private async runUnsigned<T>(
    kind: DeviceEventKind,
    dropId: string,
    write: () => Promise<T>,
    ctx: SignedWriteContext
  ): Promise<T> {
    const clearsSignature = UNSIGNED_AUTHOR_SIGNATURE_EFFECT[kind] === 'clear';
    if (clearsSignature && kind === DeviceEventKind.EDIT) {
      // Never let a failed clear leave edited content marked as author signed.
      await this.clearAuthorSignatureBeforeAuthorWrite(dropId, ctx);
    }
    const result = await write();
    if (clearsSignature) {
      await this.clearAuthorSignatureBestEffort(dropId, ctx);
    }
    return result;
  }

  private async releaseReservation(
    reservation: ReservedDeviceEvent,
    ctx: RequestContext
  ): Promise<void> {
    try {
      await this.db.deleteReservedEvent(reservation.eventId, {
        timer: ctx.timer
      });
    } catch (error) {
      this.logger.error(
        `Failed to release device signed event ${reservation.eventId}`,
        error
      );
    }
  }

  private async finalize(
    reservation: ReservedDeviceEvent,
    dropId: string,
    ctx: RequestContext
  ): Promise<void> {
    try {
      await this.db.executeNativeQueriesInTransaction((connection) =>
        this.finalizeInTransaction(reservation, dropId, {
          timer: ctx.timer,
          connection
        })
      );
    } catch (error) {
      this.logger.error(
        `Failed to finalize device signed event ${reservation.eventId} for drop ${dropId}`,
        error
      );
    }
  }

  private async finalizeInTransaction(
    reservation: ReservedDeviceEvent,
    dropId: string,
    ctx: RequestContext
  ): Promise<void> {
    const effect = SIGNED_AUTHOR_SIGNATURE_EFFECT[reservation.kind];
    await this.db.attachEventToDrop(
      { eventId: reservation.eventId, dropId },
      ctx
    );
    if (effect === 'set') {
      await this.db.upsertDropAuthorSignature(
        {
          dropId,
          eventId: reservation.eventId,
          signedAt: reservation.receivedAt
        },
        ctx
      );
    } else if (effect === 'clear') {
      await this.db.deleteDropAuthorSignature(dropId, ctx);
    }
    await this.db.touchGrantLastUsed(reservation.grantId, this.now(), ctx);
  }

  /**
   * Clears the author signature ahead of the write only when the acting
   * profile is the drop's author. Anyone else has not yet been authorized by
   * the write itself, so their writes clear the signature only after the
   * write succeeds (finalize or the unsigned post-write clear).
   */
  private async clearAuthorSignatureBeforeAuthorWrite(
    dropId: string,
    ctx: SignedWriteContext
  ): Promise<void> {
    const { authenticationContext } = ctx;
    const actingAsId = authenticationContext.getActingAsId();
    if (
      !actingAsId ||
      !authenticationContext.hasRightsTo(
        ProfileProxyActionType.CREATE_DROP_TO_WAVE
      )
    ) {
      return;
    }
    const drop = await this.drops.findDropById(dropId, ctx.connection);
    if (drop?.author_id !== actingAsId) {
      return;
    }
    await this.clearAuthorSignatureBestEffort(dropId, ctx);
  }

  private async clearAuthorSignatureBestEffort(
    dropId: string,
    ctx: RequestContext
  ): Promise<void> {
    try {
      await this.db.deleteDropAuthorSignature(dropId, { timer: ctx.timer });
    } catch (error) {
      this.logger.error(
        `Failed to clear author signature status of drop ${dropId}`,
        error
      );
    }
  }
}

export const deviceSignedWritesService = new DeviceSignedWritesService(
  deviceSigningDb,
  identitiesDb,
  dropsDb
);
