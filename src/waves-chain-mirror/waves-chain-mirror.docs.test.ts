import { AbiCoder, keccak256, toUtf8Bytes } from 'ethers';
import { createHash } from 'node:crypto';
import {
  canonicalDocBytes,
  entryManifestDoc,
  pollDoc
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  checkEntryManifest,
  checkPollDocument,
  DOC_CLASS,
  docCid,
  MAX_MANIFEST_BYTES,
  MAX_POLL_DOCUMENT_BYTES,
  docCommitment,
  nonceWordOf,
  StoredDocuments
} from './waves-chain-mirror.docs';

const D = `0x${'d1'.repeat(32)}`;
const W = `0x${'0e'.repeat(32)}`;
const A = `0x${'a1'.repeat(32)}`;
const E = `0x${'e1'.repeat(32)}`;
const NONCE = `0x${'5a'.repeat(16)}`;

function manifest(overrides: Record<string, unknown> = {}) {
  return entryManifestDoc({
    nonce: NONCE,
    decision: D,
    wave: W,
    author: A,
    createdAt: 1_764_000_000_000,
    fields: { title: 'An entry', parts: [{ content: 'hello', media: [] }] },
    ...overrides
  });
}

const subject = (doc: ReturnType<typeof manifest>) => ({
  entryId: E,
  decisionId: D,
  author: A,
  manifestHash: doc.manifestHash,
  contentCid: doc.contentCid
});

describe('waves chain mirror documents', () => {
  it("computes the CID and the chain's document commitment as the frontend does", () => {
    const bytes = canonicalDocBytes({ b: 1, a: 'x' });
    expect(Buffer.from(bytes).toString('utf8')).toBe('{"a":"x","b":1}\n');
    expect(docCid(bytes)).toBe(
      `0x01551220${createHash('sha256').update(bytes).digest('hex')}`
    );
    const nonceWord = nonceWordOf(NONCE)!;
    expect(nonceWord).toBe(`${NONCE}${'00'.repeat(16)}`);
    // abi.encode(TAG, uint8, bytes32, bytes32), hashed: H(name, fields).
    const expected = keccak256(
      AbiCoder.defaultAbiCoder().encode(
        ['bytes32', 'uint8', 'bytes32', 'bytes32'],
        [
          keccak256(toUtf8Bytes('6529.OffchainDoc.v1')),
          8,
          nonceWord,
          keccak256(bytes)
        ]
      )
    );
    expect(docCommitment(DOC_CLASS.ENTRY_MANIFEST, nonceWord, bytes)).toBe(
      expected
    );
  });

  it('accepts a manifest whose CID, commitment, decision and author check', () => {
    const doc = manifest();
    const check = checkEntryManifest(doc.bytes, subject(doc));
    expect(check).toEqual({
      ok: true,
      manifest: {
        nonce: NONCE,
        decision: D,
        wave: W,
        author: A,
        createdAt: 1_764_000_000_000,
        consent: null,
        fields: { title: 'An entry', parts: [{ content: 'hello', media: [] }] }
      }
    });
  });

  it('refuses a manifest that does not check, saying why', () => {
    const doc = manifest();
    const other = manifest({ fields: { title: 'Another' } });
    const reason = (bytes: Uint8Array, s: Record<string, unknown> = {}) => {
      const check = checkEntryManifest(bytes, { ...subject(doc), ...s });
      return check.ok ? 'ok' : check.reason;
    };
    expect(reason(other.bytes)).toBe('cid_mismatch');
    expect(reason(doc.bytes, { manifestHash: other.manifestHash })).toBe(
      'commitment_mismatch'
    );
    expect(reason(doc.bytes, { decisionId: E })).toBe('decision_mismatch');
    expect(reason(doc.bytes, { author: E })).toBe('author_mismatch');
    expect(reason(doc.bytes, { contentCid: null })).toBe(
      'no_manifest_reference'
    );
    expect(reason(doc.bytes, { contentCid: '0x0102' })).toBe('bad_content_cid');
    const notJson = new TextEncoder().encode('not json\n');
    expect(
      checkEntryManifest(notJson, {
        ...subject(doc),
        contentCid: docCid(notJson)
      })
    ).toEqual({ ok: false, reason: 'not_json' });
    const wrongKind = manifest({ kind: 'wave' });
    expect(checkEntryManifest(wrongKind.bytes, subject(wrongKind))).toEqual({
      ok: false,
      reason: 'not_an_entry_manifest'
    });
    const badNonce = manifest({ nonce: '0x12' });
    expect(checkEntryManifest(badNonce.bytes, subject(badNonce))).toEqual({
      ok: false,
      reason: 'bad_nonce'
    });
  });

  it('reads documents from chain_docs first, keeping fetched ones only when asked', async () => {
    const doc = manifest();
    const cache = {
      findDocument: jest.fn().mockResolvedValue(null),
      saveDocument: jest.fn().mockResolvedValue(undefined)
    };
    const gateway = {
      getDocument: jest.fn().mockResolvedValue(Buffer.from(doc.bytes))
    };
    const reportOnly = new StoredDocuments(cache, gateway, false);
    expect(await reportOnly.get(doc.contentCid, 8)).toEqual(doc.bytes);
    expect(cache.saveDocument).not.toHaveBeenCalled();

    const writing = new StoredDocuments(cache, gateway, true);
    await writing.get(doc.contentCid, 8);
    expect(cache.saveDocument).toHaveBeenCalledWith(
      doc.contentCid,
      8,
      doc.bytes
    );

    gateway.getDocument.mockClear();
    cache.findDocument.mockResolvedValue(doc.bytes);
    expect(await writing.get(doc.contentCid, 8)).toEqual(doc.bytes);
    expect(gateway.getDocument).not.toHaveBeenCalled();

    // A manifest over its class's size is not kept (its check refuses it).
    const large = canonicalDocBytes({ text: 'x'.repeat(MAX_MANIFEST_BYTES) });
    const largeCid = docCid(large);
    cache.findDocument.mockResolvedValueOnce(null);
    cache.saveDocument.mockClear();
    gateway.getDocument.mockResolvedValueOnce(Buffer.from(large));
    expect(await writing.get(largeCid, 8)).toEqual(large);
    expect(cache.saveDocument).not.toHaveBeenCalled();
    expect(
      checkEntryManifest(large, {
        entryId: E,
        decisionId: D,
        author: A,
        manifestHash: doc.manifestHash,
        contentCid: largeCid
      })
    ).toEqual({ ok: false, reason: 'manifest_too_large' });

    // Bytes that don't match the CID are not used, from either place.
    cache.findDocument.mockResolvedValue(new Uint8Array([1, 2, 3]));
    gateway.getDocument.mockResolvedValue(Buffer.from('other'));
    expect(await writing.get(doc.contentCid, 8)).toBeNull();
    gateway.getDocument.mockResolvedValue(null);
    expect(await writing.get(doc.contentCid, 8)).toBeNull();
  });

  describe('poll documents', () => {
    const made = (overrides: Partial<Parameters<typeof pollDoc>[0]> = {}) =>
      pollDoc({
        nonce: NONCE,
        wave: W,
        author: A,
        options: ['Yes', 'No', 'Maybe'],
        ...overrides
      });
    const pollOf = (
      doc: ReturnType<typeof made>,
      overrides: Record<string, unknown> = {}
    ) => ({
      documentCid: doc.documentCid,
      optionsHash: doc.optionsHash,
      waveId: W,
      optionCount: 3,
      maxChoices: 1,
      ...overrides
    });

    it('keeps a fetched poll document only once its check passed', async () => {
      const doc = made();
      const cache = {
        findDocument: jest.fn().mockResolvedValue(null),
        saveDocument: jest.fn().mockResolvedValue(undefined)
      };
      const gateway = {
        getDocument: jest.fn().mockResolvedValue(Buffer.from(doc.bytes))
      };
      const writing = new StoredDocuments(cache, gateway, true);
      expect(await writing.get(doc.documentCid, DOC_CLASS.POLL)).toEqual(
        doc.bytes
      );
      // Anyone who posts can name one: not copied unchecked.
      expect(cache.saveDocument).not.toHaveBeenCalled();
      await writing.keepChecked(doc.documentCid, DOC_CLASS.POLL, doc.bytes);
      expect(cache.saveDocument).toHaveBeenCalledWith(
        doc.documentCid,
        DOC_CLASS.POLL,
        doc.bytes
      );
      // Not twice, not bytes of another CID, not when only reporting.
      cache.saveDocument.mockClear();
      await writing.keepChecked(doc.documentCid, DOC_CLASS.POLL, doc.bytes);
      await new StoredDocuments(cache, gateway, true).keepChecked(
        doc.documentCid,
        DOC_CLASS.POLL,
        new Uint8Array([1, 2, 3])
      );
      await new StoredDocuments(cache, gateway, false).keepChecked(
        doc.documentCid,
        DOC_CLASS.POLL,
        doc.bytes
      );
      expect(cache.saveDocument).not.toHaveBeenCalled();
      // Whether it is stored is never read again.
      expect(cache.findDocument).toHaveBeenCalledTimes(1);
    });

    it('keeps no poll document chain_docs holds, and replaces a copy that does not match its CID', async () => {
      const doc = made();
      const gateway = {
        getDocument: jest.fn().mockResolvedValue(Buffer.from(doc.bytes))
      };
      const held = {
        findDocument: jest.fn().mockResolvedValue(doc.bytes),
        saveDocument: jest.fn().mockResolvedValue(undefined)
      };
      const fromCache = new StoredDocuments(held, gateway, true);
      expect(await fromCache.get(doc.documentCid, DOC_CLASS.POLL)).toEqual(
        doc.bytes
      );
      await fromCache.keepChecked(doc.documentCid, DOC_CLASS.POLL, doc.bytes);
      expect(held.saveDocument).not.toHaveBeenCalled();
      expect(gateway.getDocument).not.toHaveBeenCalled();

      const spoiled = {
        findDocument: jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
        saveDocument: jest.fn().mockResolvedValue(undefined)
      };
      const replacing = new StoredDocuments(spoiled, gateway, true);
      expect(await replacing.get(doc.documentCid, DOC_CLASS.POLL)).toEqual(
        doc.bytes
      );
      await replacing.keepChecked(doc.documentCid, DOC_CLASS.POLL, doc.bytes);
      expect(spoiled.saveDocument).toHaveBeenCalledWith(
        doc.documentCid,
        DOC_CLASS.POLL,
        doc.bytes
      );
    });

    it('takes a document made as the website makes it, and reads its fields', () => {
      const doc = made({ anonymous: true });
      expect(checkPollDocument(doc.bytes, pollOf(doc))).toEqual({
        ok: true,
        document: {
          nonce: NONCE,
          wave: W,
          author: A,
          options: ['Yes', 'No', 'Maybe'],
          multichoice: false,
          anonymous: true,
          createdAt: 1_764_000_000_000
        }
      });
      const many = made({ multichoice: true });
      expect(
        checkPollDocument(many.bytes, pollOf(many, { maxChoices: 3 })).ok
      ).toBe(true);
      // Ids in upper case are the same ids.
      expect(
        checkPollDocument(
          doc.bytes,
          pollOf(doc, {
            waveId: W.toUpperCase().replace('0X', '0x'),
            optionsHash: doc.optionsHash.toUpperCase().replace('0X', '0x')
          })
        ).ok
      ).toBe(true);
    });

    it('takes the document the frontend makes for its pinned example', () => {
      // The frontend's own vector for this poll: its bytes, its CID and its
      // options hash, computed there.
      const bytes = new Uint8Array(
        Buffer.from(
          '{"anonymous":true,"author":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","created_at":1764000000000,"kind":"poll","multichoice":false,"nonce":"0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a","options":["Red","Blue","Green"],"question":"Which one?","v":1,"wave":"0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"}\n',
          'utf8'
        )
      );
      const documentCid =
        '0x01551220c9b6ae894cd0f306dc2171648ce64f403bf62217773267ebef81dcef93d1c47f';
      const optionsHash =
        '0x0d1356fe15197c401c8999e021a92b243d4ea1290acd28e8003136fbd0d76b1b';
      const wave = `0x${'a1'.repeat(32)}`;
      expect(docCid(bytes)).toBe(documentCid);
      expect(
        checkPollDocument(bytes, {
          documentCid,
          optionsHash,
          waveId: wave,
          optionCount: 3,
          maxChoices: 1
        })
      ).toEqual({
        ok: true,
        document: {
          nonce: `0x${'5a'.repeat(16)}`,
          wave,
          author: `0x${'aa'.repeat(32)}`,
          options: ['Red', 'Blue', 'Green'],
          multichoice: false,
          anonymous: true,
          createdAt: 1_764_000_000_000
        }
      });
    });

    it("refuses one that does not match its poll or 6529.io's choices", () => {
      const doc = made();
      const reason = (bytes: Uint8Array, poll: ReturnType<typeof pollOf>) => {
        const check = checkPollDocument(bytes, poll);
        return check.ok ? 'ok' : check.reason;
      };
      // Another document's CID.
      const other = made({ question: 'Other?' });
      expect(
        reason(doc.bytes, pollOf(doc, { documentCid: other.documentCid }))
      ).toBe('cid_mismatch');
      expect(reason(doc.bytes, pollOf(doc, { documentCid: 'nope' }))).toBe(
        'bad_document_cid'
      );
      // Committed as another class (an entry manifest's).
      const class8 = made({ docClass: DOC_CLASS.ENTRY_MANIFEST });
      expect(reason(class8.bytes, pollOf(class8))).toBe('commitment_mismatch');
      // Another poll's commitment.
      expect(
        reason(doc.bytes, pollOf(doc, { optionsHash: other.optionsHash }))
      ).toBe('commitment_mismatch');
      expect(reason(doc.bytes, pollOf(doc, { optionsHash: null }))).toBe(
        'no_options_hash'
      );
      // Another wave.
      expect(reason(doc.bytes, pollOf(doc, { waveId: D }))).toBe(
        'wave_mismatch'
      );
      // The chain's count of choices, or its most choices, otherwise.
      expect(reason(doc.bytes, pollOf(doc, { optionCount: 2 }))).toBe(
        'option_count_mismatch'
      );
      expect(reason(doc.bytes, pollOf(doc, { maxChoices: 2 }))).toBe(
        'max_choices_mismatch'
      );
      const many = made({ multichoice: true });
      expect(reason(many.bytes, pollOf(many, { maxChoices: 1 }))).toBe(
        'max_choices_mismatch'
      );
      // Choices 6529.io doesn't take.
      for (const [options, why] of [
        [['Yes', ' No', 'Maybe'], 'bad_option'],
        [['Yes', '', 'Maybe'], 'bad_option'],
        [['Yes', 'x'.repeat(501), 'Maybe'], 'bad_option'],
        [['Yes', 'Yes', 'Maybe'], 'repeated_option']
      ] as const) {
        const bad = made({ options: [...options] });
        expect(reason(bad.bytes, pollOf(bad))).toBe(why);
      }
      // Not a poll document, or one without its envelope.
      const entry = made({ extra: { kind: 'entry' } });
      expect(reason(entry.bytes, pollOf(entry))).toBe('not_a_poll_document');
      // An author id too short to be one.
      const shortId = made({ author: '0x12' });
      expect(reason(shortId.bytes, pollOf(shortId))).toBe('bad_author');
      const noNonce = made({ nonce: 'none' });
      expect(reason(noNonce.bytes, pollOf(noNonce))).toBe('bad_nonce');
      const json = canonicalDocBytes(['poll']);
      expect(reason(json, pollOf(doc, { documentCid: docCid(json) }))).toBe(
        'not_an_object'
      );
    });

    it('refuses one too large before reading it, and one whose fields are the wrong type', () => {
      const reason = (bytes: Uint8Array, poll: ReturnType<typeof pollOf>) => {
        const check = checkPollDocument(bytes, poll);
        return check.ok ? 'ok' : check.reason;
      };
      // Over 256 KiB: refused before its CID is read or its bytes hashed.
      const large = made({ question: 'x'.repeat(MAX_POLL_DOCUMENT_BYTES) });
      expect(large.bytes.length).toBeGreaterThan(MAX_POLL_DOCUMENT_BYTES);
      expect(reason(large.bytes, pollOf(large))).toBe('document_too_large');
      expect(reason(large.bytes, pollOf(large, { documentCid: 'nope' }))).toBe(
        'document_too_large'
      );
      // Bytes its CID names, but not JSON.
      const text = new TextEncoder().encode('not json\n');
      expect(reason(text, pollOf(made(), { documentCid: docCid(text) }))).toBe(
        'not_json'
      );
      // A field of the wrong type.
      for (const [extra, why] of [
        [{ multichoice: 'yes' }, 'bad_multichoice'],
        [{ anonymous: 1 }, 'bad_anonymous'],
        [{ question: 7 }, 'bad_question'],
        [{ created_at: 'soon' }, 'bad_envelope']
      ] as const) {
        const bad = made({ extra: { ...extra } });
        expect(reason(bad.bytes, pollOf(bad))).toBe(why);
      }
    });
  });
});
