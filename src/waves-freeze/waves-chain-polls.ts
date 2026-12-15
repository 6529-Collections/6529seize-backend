import { appFeatures } from '@/app-features';
import { readEnvelopeHead } from '@/chain-relay/chain-envelope';
import { chainPollPointerOf } from '@/drops/chain-poll-pointer';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import { Time } from '@/time';
import {
  isWavesFrozen,
  isWavesSwitchedOn,
  movingWaveRefusal,
  WAVES_FROZEN_STATUS
} from '@/waves-freeze/waves-freeze';
import { wavesScopeService } from '@/waves-scope/waves-scope.service';

/**
 * Polls made on the 6529 chain show on 6529.io only once the waves chain
 * mirror writes them into 6529.io's poll tables. Until then, from the
 * switch-on, 6529.io makes no new poll in a wave that moved to the chain,
 * and relays no POLL_CREATE, so no poll is made that 6529.io can't show.
 * FEATURE_WAVES_CHAIN_POLLS=true says the mirror's poll step is live, and
 * lifts both. A wave that stays on 6529.io takes polls as before.
 *
 * 6529.io can't stop a POLL_CREATE sent to the chain another way: to the
 * gateway's own POST /v1/submit, or to a node. Such a poll is on the chain
 * but not on 6529.io until the mirror's poll step is live.
 *
 * Same HTTP status as the waves freeze's refusals (423), with its own code.
 */
export const WAVES_POLLS_PAUSED_CODE = 'WAVES_POLLS_PAUSED';

export const WAVES_POLLS_PAUSED_MESSAGE = `New polls in this wave aren't open yet.`;

/** POLL_CREATE's operation code at rule version 7. */
export const POLL_CREATE_OP_TYPE = 0x0607;

export class WavesPollsPausedException extends CustomApiCompliantException {
  constructor() {
    super(
      WAVES_FROZEN_STATUS,
      WAVES_POLLS_PAUSED_MESSAGE,
      WAVES_POLLS_PAUSED_CODE
    );
  }
}

/**
 * Whether new polls in moved waves are paused now: waves have switched on
 * (WAVES_SWITCH_ON_AT or FEATURE_WAVES_ON_CHAIN), and
 * FEATURE_WAVES_CHAIN_POLLS is not on.
 */
export function isChainPollCreationPaused(
  nowMillis: number = Time.currentMillis()
): boolean {
  return isWavesSwitchedOn(nowMillis) && !appFeatures.isWavesChainPollsLive();
}

/**
 * Throws when 6529.io can't make a poll in this wave now. In a wave that
 * moves: WavesPollsPausedException while new polls are paused (from the
 * switch-on), else the freeze's refusal while waves are frozen
 * (movingWaveRefusal: WAVES_ON_CHAIN once switched on). A wave that stays
 * passes. The wave's side is read once, from the primary or the
 * transaction's connection.
 */
export async function assertPollCreationOpen(
  waveId: string | null | undefined,
  ctx: RequestContext
): Promise<void> {
  const paused = isChainPollCreationPaused();
  if (!paused && !isWavesFrozen()) return;
  if (await wavesScopeService.waveStays(waveId, ctx)) return;
  if (paused) throw new WavesPollsPausedException();
  throw movingWaveRefusal();
}

/**
 * Throws WavesPollsPausedException for a POLL_CREATE (`unsigned` or
 * `signed` bytes, 0x hex) while new polls are paused. Every wave a
 * POLL_CREATE names is on the chain, so it is one that moved. Bytes that
 * are no transaction pass here; the chain refuses them.
 */
export function assertRelayedPollCreationOpen(hex: string): void {
  if (!isChainPollCreationPaused()) return;
  if (readEnvelopeHead(hex)?.opType === POLL_CREATE_OP_TYPE) {
    throw new WavesPollsPausedException();
  }
}

export const CHAIN_POLL_POINTER_MALFORMED_MESSAGE =
  "This message's link to its poll on the 6529 Network isn't valid.";
export const CHAIN_POLL_POINTER_CLOSED_MESSAGE =
  "Polls made on the 6529 Network can't be posted here yet.";
export const CHAIN_POLL_POINTER_NOT_CHAT_MESSAGE =
  'Only a chat message can carry a poll.';
export const CHAIN_POLL_POINTER_WITH_POLL_MESSAGE =
  'A message can carry only one poll.';
export const CHAIN_POLL_POINTER_STAYING_WAVE_MESSAGE =
  "This wave isn't on the 6529 Network, so its polls are made here.";
export const CHAIN_POLL_POINTER_ON_EDIT_MESSAGE =
  'A poll made on the 6529 Network can only be added when the message is posted.';

/**
 * The 400 for a message naming a chain poll before 6529.io takes them:
 * FEATURE_WAVES_CHAIN_POLLS off, or waves not switched on yet. Unlike the
 * other refusals, it passes once both are on, so the relay applier waits on
 * it and doesn't refuse the event for good.
 */
export class ChainPollsNotOpenException extends BadRequestException {
  constructor() {
    super(CHAIN_POLL_POINTER_CLOSED_MESSAGE);
  }
}

/**
 * Whether 6529.io takes messages naming chain polls: FEATURE_WAVES_CHAIN_POLLS
 * on and waves switched on.
 */
export function chainPollsOpen(): boolean {
  return appFeatures.isWavesChainPollsLive() && isWavesSwitchedOn();
}

/**
 * Throws a 400 for a new message whose metadata names a poll made on the
 * 6529 chain (src/drops/chain-poll-pointer.ts) unless it may: the rows
 * well formed, FEATURE_WAVES_CHAIN_POLLS on and waves switched on, a chat
 * message with no poll of 6529.io's own, in a wave that moved (not a
 * staying wave or a direct message). A message with no such rows passes.
 * The waves chain mirror checks the rest (the poll, its document and its
 * author) before it shows the poll.
 */
export async function assertChainPollPointerAllowed(
  request: {
    readonly wave_id: string;
    readonly drop_type?: string | null;
    readonly poll?: unknown;
    readonly metadata?:
      | readonly { readonly data_key: string; readonly data_value: string }[]
      | null;
  },
  ctx: RequestContext
): Promise<void> {
  const read = chainPollPointerOf(request.metadata ?? []);
  if (read.kind === 'none') return;
  if (read.kind === 'malformed') {
    throw new BadRequestException(CHAIN_POLL_POINTER_MALFORMED_MESSAGE);
  }
  if (!chainPollsOpen()) {
    throw new ChainPollsNotOpenException();
  }
  if ((request.drop_type ?? 'CHAT') !== 'CHAT') {
    throw new BadRequestException(CHAIN_POLL_POINTER_NOT_CHAT_MESSAGE);
  }
  if (request.poll) {
    throw new BadRequestException(CHAIN_POLL_POINTER_WITH_POLL_MESSAGE);
  }
  if (await wavesScopeService.waveStays(request.wave_id, ctx)) {
    throw new BadRequestException(CHAIN_POLL_POINTER_STAYING_WAVE_MESSAGE);
  }
}

/** Throws a 400 for an edit whose metadata names a poll made on the chain. */
export function assertNoChainPollPointerOnEdit(
  metadata:
    | readonly { readonly data_key: string; readonly data_value: string }[]
    | null
    | undefined
): void {
  if (chainPollPointerOf(metadata ?? []).kind !== 'none') {
    throw new BadRequestException(CHAIN_POLL_POINTER_ON_EDIT_MESSAGE);
  }
}
