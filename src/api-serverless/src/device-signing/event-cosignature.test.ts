import { generateKeyPairSync, sign } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  eventCosigningBytes,
  EventCosignature,
  EventPurpose,
  EventToCosign,
  verifyEventCosignature
} from './event-cosignature';

const ed = generateKeyPairSync('ed25519');
const edKey = ed.publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32);
const pq = ml_dsa65.keygen();
const id = Buffer.alloc(32, 1);
const event: EventToCosign = {
  purpose: 'social',
  deviceKey: '0x' + edKey.toString('hex'),
  grantId: '0x' + '02'.repeat(32),
  eventId: '0x' + id.toString('hex'),
  signature: '0x' + sign(null, id, ed.privateKey).toString('hex')
};
const binding = {
  purpose: event.purpose,
  grantId: event.grantId,
  deviceKey: event.deviceKey,
  publicKey: pq.publicKey
};

function cosign(input: EventToCosign): EventCosignature {
  return {
    version: 1,
    algorithm: 'ML-DSA-65',
    signature: ml_dsa65.sign(eventCosigningBytes(input), pq.secretKey)
  };
}

describe('signed event co-signature v1', () => {
  const proof = cosign(event);
  it.each<EventPurpose>(['social', 'bot', 'record'])(
    'checks the exact bytes and both signatures for %s',
    (purpose) => {
      const input = { ...event, purpose };
      const code = { social: 1, bot: 2, record: 3 }[purpose];
      expect(eventCosigningBytes(input)).toEqual(
        Buffer.concat([
          Buffer.from('6529 signed event v1\0'),
          Buffer.from([code]),
          Buffer.alloc(32, 2),
          edKey,
          id,
          Buffer.from(input.signature.slice(2), 'hex')
        ])
      );
      expect(
        verifyEventCosignature(input, { ...binding, purpose }, cosign(input))
      ).toBe(true);
    }
  );

  it('keeps the binding and purpose independent of submitted proof data', () => {
    expect(
      verifyEventCosignature(
        { ...event, purpose: 'record' },
        { ...binding, purpose: 'record' },
        proof
      )
    ).toBe(false);
    expect(
      verifyEventCosignature(
        event,
        { ...binding, grantId: event.eventId },
        proof
      )
    ).toBe(false);
    expect(
      verifyEventCosignature(
        event,
        { ...binding, publicKey: ml_dsa65.keygen().publicKey },
        proof
      )
    ).toBe(false);
  });

  it('requires both signatures even when a legacy event is well formed', () => {
    expect(verifyEventCosignature(event, binding, null)).toBe(false);
    const signature = proof.signature.slice();
    signature[0] ^= 1;
    expect(
      verifyEventCosignature(event, binding, { ...proof, signature })
    ).toBe(false);
    const other = { ...event, eventId: event.grantId };
    expect(() => eventCosigningBytes(other)).toThrow('Invalid signed event');
    expect(verifyEventCosignature(other, binding, proof)).toBe(false);
  });
});
