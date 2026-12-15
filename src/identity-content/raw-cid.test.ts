import { createHash } from 'node:crypto';
import fc from 'fast-check';
import {
  bytesMatchRawCid,
  isRawCid,
  MAX_BLOCK_BYTES,
  MAX_PROFILE_DOC_BYTES,
  rawCidOf,
  rawCidText
} from './raw-cid';

// The raw sha2-256 CIDv1 of no bytes, as IPFS tools print it.
const EMPTY_CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

describe('raw CIDs', () => {
  it('names bytes by the raw codec and their sha256', () => {
    expect(rawCidOf(Buffer.alloc(0))).toBe(EMPTY_CID);
    expect(isRawCid(EMPTY_CID)).toBe(true);
  });

  it('reads the chain hex form and base32 text as the same CID', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 256 }), (bytes) => {
        const digest = createHash('sha256').update(bytes).digest('hex');
        const cid = rawCidOf(bytes);
        expect(rawCidText(`0x01551220${digest}`)).toBe(cid);
        expect(rawCidText(`0x01551220${digest.toUpperCase()}`)).toBe(cid);
        expect(rawCidText(cid)).toBe(cid);
        expect(bytesMatchRawCid(cid, bytes)).toBe(true);
      })
    );
  });

  it('refuses other codecs, hashes and forms', () => {
    const digest = '00'.repeat(32);
    // dag-pb (0x70), as an unwrapped `ipfs add` names a file.
    expect(rawCidText(`0x01701220${digest}`)).toBeNull();
    // A CIDv0.
    expect(
      rawCidText('QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH')
    ).toBeNull();
    // Upper-case base32 is not the canonical text.
    expect(rawCidText(EMPTY_CID.toUpperCase())).toBeNull();
    expect(rawCidText('')).toBeNull();
    expect(bytesMatchRawCid(EMPTY_CID, Buffer.from('x'))).toBe(false);
  });

  it('bounds one block and a document', () => {
    expect(MAX_BLOCK_BYTES).toBe(1_048_576);
    expect(MAX_PROFILE_DOC_BYTES).toBe(524_288);
  });
});
