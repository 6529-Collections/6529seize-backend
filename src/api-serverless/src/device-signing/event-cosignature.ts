import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { verifyEd25519EventSignature } from './device-event';

export type EventPurpose = 'social' | 'bot' | 'record';

export interface EventToCosign {
  readonly purpose: EventPurpose;
  readonly eventId: string;
  readonly grantId: string;
  readonly deviceKey: string;
  readonly signature: string;
}

/** Resolve this from the authorized grant, never from a submitted proof. */
export interface EventSigningBinding {
  readonly purpose: EventPurpose;
  readonly grantId: string;
  readonly deviceKey: string;
  readonly publicKey: Uint8Array;
}

export interface EventCosignature {
  readonly algorithm: 'ML-DSA-65';
  readonly version: 1;
  readonly signature: Uint8Array;
}

const PURPOSE = new Map<EventPurpose, number>([
  ['social', 1],
  ['bot', 2],
  ['record', 3]
]);
const DOMAIN = Buffer.from('6529 signed event v1\0', 'ascii');
const HEX32 = /^0x[0-9a-f]{64}$/;

// The existing event ID already commits to the body, grant and sequence.
// Keep it stable for relay replay and drop IDs. Sign the original signature
// too, so both verifiers check the same envelope.
export function eventCosigningBytes(event: EventToCosign): Buffer {
  const purpose = PURPOSE.get(event.purpose);
  if (
    purpose === undefined ||
    !HEX32.test(event.grantId) ||
    !verifyEd25519EventSignature(event)
  ) {
    throw new Error('Invalid signed event');
  }
  return Buffer.concat([
    DOMAIN,
    Buffer.from([purpose]),
    Buffer.from(event.grantId.slice(2), 'hex'),
    Buffer.from(event.deviceKey.slice(2), 'hex'),
    Buffer.from(event.eventId.slice(2), 'hex'),
    Buffer.from(event.signature.slice(2), 'hex')
  ]);
}

/**
 * Qualification only. The caller must reconstruct the event ID and check
 * scope, authorization, revocation and time before resolving the binding.
 * This check never grants authority or falls back to a legacy signature.
 */
export function verifyEventCosignature(
  event: EventToCosign,
  binding: EventSigningBinding,
  proof: EventCosignature | null
): boolean {
  if (
    proof?.version !== 1 ||
    proof.algorithm !== 'ML-DSA-65' ||
    !(proof.signature instanceof Uint8Array) ||
    proof.signature.length !== ml_dsa65.lengths.signature ||
    !(binding.publicKey instanceof Uint8Array) ||
    binding.publicKey.length !== ml_dsa65.lengths.publicKey ||
    binding.grantId !== event.grantId ||
    binding.deviceKey !== event.deviceKey ||
    binding.purpose !== event.purpose
  ) {
    return false;
  }
  try {
    return ml_dsa65.verify(
      proof.signature,
      eventCosigningBytes(event),
      binding.publicKey
    );
  } catch {
    return false;
  }
}
