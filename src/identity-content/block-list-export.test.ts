import { createHash } from 'node:crypto';
import { cidPath } from '@/chain-gateway/chain-gateway.client';
import {
  base58btc,
  BLOCK_LIST_MAX_BYTES,
  blockListRule,
  byCodeUnits,
  exportBlockList,
  readBlockList
} from './block-list-export';
import { rawCidOf } from './raw-cid';

// A double hash worked out by hand from the IPIP-383 rule: this content
// multihash (its CIDv0) gives this `//` rule.
const SAMPLE_DIGEST =
  '69b215e433bc6c5e537dd21d597fe5c95f5c0bc08be8992cf3c8a11762f40248';
const SAMPLE_V0 = 'QmVTF1yEejXd9iMgoRTFDxBv7HAz9kuZcQNBzHrceuK9HR';
const SAMPLE_RULE = '//QmX9dhRcQcKUw3Ws8485T5a9dtjrSCQaUAHnG4iK9i4ceM';
const sampleCid = cidPath(`0x01551220${SAMPLE_DIGEST}`);

const a = rawCidOf(Buffer.from('made-up blocked content a'));
const b = rawCidOf(Buffer.from('made-up blocked content b'));

describe('base58btc', () => {
  it('writes a multihash as its CIDv0, and leading zero bytes as 1s', () => {
    expect(base58btc(Buffer.from(`1220${SAMPLE_DIGEST}`, 'hex'))).toBe(
      SAMPLE_V0
    );
    expect(base58btc(Buffer.from([0, 0, 1]))).toBe('112');
    expect(base58btc(Buffer.from([]))).toBe('');
  });
});

describe('blockListRule', () => {
  it('writes the IPIP-383 double hash of the content', () => {
    expect(sampleCid).toMatch(/^bafkrei/);
    expect(blockListRule(sampleCid, 'double_hash')).toBe(SAMPLE_RULE);
  });

  it('writes the raw form, from base32 or chain hex alike', () => {
    expect(blockListRule(sampleCid, 'raw')).toBe(`/ipfs/${sampleCid}`);
    expect(blockListRule(`0x01551220${SAMPLE_DIGEST}`, 'double_hash')).toBe(
      SAMPLE_RULE
    );
  });

  it('refuses anything but a raw sha2-256 CID', () => {
    for (const cid of [
      SAMPLE_V0,
      'bafybeihmb7fmu4a2m3xdzpzcjqhabgx52z5bsfyvywb7kmlzkeiumcbwfy',
      '/ipfs/' + sampleCid,
      ''
    ]) {
      expect(() => blockListRule(cid, 'double_hash')).toThrow(
        'not a raw sha2-256 CID'
      );
    }
  });
});

describe('byCodeUnits', () => {
  it('orders by UTF-16 code units, as a sort with no compare does, never by locale', () => {
    const eAcute = String.fromCharCode(0xe9);
    const aUmlaut = String.fromCharCode(0xe4);
    const ligature = String.fromCharCode(0xfb00);
    // One code point above U+FFFF: two code units, the first 0xd83d.
    const emoji = String.fromCharCode(0xd83d, 0xde00);
    const words = [
      'b',
      'B',
      'a',
      'Z',
      '_',
      '1',
      eAcute,
      'e',
      aUmlaut,
      ligature,
      emoji,
      'z'
    ];
    const sorted = [...words].sort(byCodeUnits);
    expect(sorted).toEqual([
      '1',
      'B',
      'Z',
      '_',
      'a',
      'b',
      'e',
      'z',
      aUmlaut,
      eAcute,
      emoji,
      ligature
    ]);
    expect(sorted).toEqual([...words].sort());
    expect(sorted).not.toEqual(
      [...words].sort((x, y) => x.localeCompare(y, 'en'))
    );
    expect(byCodeUnits('a', 'a')).toBe(0);
  });
});

describe('exportBlockList', () => {
  const header = { name: 'made-up list', sequence: 7 };

  it('writes the header, then each rule once, sorted, with LF and no BOM', () => {
    const file = exportBlockList(
      [{ cid: b }, { cid: a }, { cid: sampleCid }, { cid: a }],
      header,
      'raw'
    );
    const rules = [a, b, sampleCid].map((cid) => `/ipfs/${cid}`).sort();
    expect(file.bytes.toString('utf8')).toBe(
      ['version: 1', 'name: made-up list', 'sequence: 7', '---', ...rules]
        .map((line) => `${line}\n`)
        .join('')
    );
    expect(file.rules).toBe(3);
    expect(file.bytes[0]).toBe('v'.charCodeAt(0));
    expect(file.bytes.includes('\r')).toBe(false);
    expect(file.sha256).toBe(
      createHash('sha256').update(file.bytes).digest('hex')
    );
  });

  it('writes double hashes by default', () => {
    const text = exportBlockList([{ cid: sampleCid }], header).bytes.toString(
      'utf8'
    );
    expect(text.split('\n').slice(4)).toEqual([SAMPLE_RULE, '']);
    expect(text).not.toContain(sampleCid);
  });

  it('carries no reason, note or name of who blocked it, even when the row has them', () => {
    const rows = [
      {
        cid: a,
        reason: 'copyright',
        note: 'a made-up moderation note',
        added_by: 'made-up-moderator-id',
        added_at: 1
      },
      { cid: b, reason: 'privacy', note: null, added_by: 'x', added_at: 2 }
    ];
    for (const form of ['double_hash', 'raw'] as const) {
      const text = exportBlockList(rows, header, form).bytes.toString('utf8');
      expect(text).not.toContain('reason');
      expect(text).not.toContain('copyright');
      expect(text).not.toContain('privacy');
      expect(text).not.toContain('made-up moderation note');
      expect(text).not.toContain('made-up-moderator-id');
      expect(text).not.toMatch(/^[!#]/m);
      for (const rule of text.split('\n').slice(4, -1)) {
        expect(rule).toMatch(
          form === 'raw'
            ? /^\/ipfs\/bafkrei[a-z2-7]{52}$/
            : /^\/\/Qm[1-9A-HJ-NP-Za-km-z]{44}$/
        );
      }
    }
  });

  it('writes an empty list as its header alone', () => {
    expect(exportBlockList([], header).bytes.toString('utf8')).toBe(
      'version: 1\nname: made-up list\nsequence: 7\n---\n'
    );
  });

  it('refuses a name or sequence a node would misread', () => {
    for (const name of [
      '',
      ' list',
      'list ',
      'a: b',
      'a\nb',
      '"quoted"',
      'x'.repeat(101)
    ]) {
      expect(() => exportBlockList([], { name, sequence: 1 })).toThrow(
        'list name'
      );
    }
    for (const sequence of [-1, 1.5, Number.NaN, 2 ** 53]) {
      expect(() => exportBlockList([], { name: 'list', sequence })).toThrow(
        'whole number'
      );
    }
  });

  it('stays within what a node reads', () => {
    expect(BLOCK_LIST_MAX_BYTES).toBe(8 * 1024 * 1024);
    const many = Array.from({ length: 2_000 }, (_, i) => ({
      cid: rawCidOf(Buffer.from(`made-up ${i}`))
    }));
    const file = exportBlockList(many, header);
    expect(file.rules).toBe(2_000);
    expect(file.bytes.length).toBeLessThan(BLOCK_LIST_MAX_BYTES);
  });
});

describe('readBlockList', () => {
  const header = { name: 'made-up list', sequence: 1 };
  const other = rawCidOf(Buffer.from('made-up content not on the list'));

  it('reads back what the exporter writes, in either form', () => {
    for (const form of ['double_hash', 'raw'] as const) {
      const text = exportBlockList(
        [{ cid: a }, { cid: b }],
        header,
        form
      ).bytes.toString('utf8');
      const list = readBlockList(text);
      expect(list.rules).toBe(2);
      expect(list.isBlocked(a)).toBe(true);
      expect(list.isBlocked(b)).toBe(true);
      expect(list.isBlocked(other)).toBe(false);
    }
  });

  it('reads an empty list as blocking nothing', () => {
    const list = readBlockList(
      exportBlockList([], header).bytes.toString('utf8')
    );
    expect(list.rules).toBe(0);
    expect(list.isBlocked(a)).toBe(false);
  });

  it('takes a hint, a comment, a CRLF line end and the /* form', () => {
    const list = readBlockList(
      `version: 1\r\n---\r\n# a comment\r\n/ipfs/${a}/* reason:abuse\r\n`
    );
    expect(list.rules).toBe(1);
    expect(list.isBlocked(a)).toBe(true);
  });

  it('fails closed on any line it does not read', () => {
    for (const line of [
      `!/ipfs/${a}`,
      '/ipns/made-up.example',
      `/ipfs/${a}/a/path`,
      'bafybeihmb7fmu4a2m3xdzpzcjqhabgx52z5bsfyvywb7kmlzkeiumcbwfy',
      '/ipfs/QmVTF1yEejXd9iMgoRTFDxBv7HAz9kuZcQNBzHrceuK9HR',
      `//${'ab'.repeat(32)}`,
      'version: 1'
    ]) {
      expect(() => readBlockList(`version: 1\n---\n${line}\n`)).toThrow(
        'block list line 3'
      );
    }
    expect(() =>
      readBlockList(
        `${String.fromCharCode(0xfeff)}version: 1\n---\n/ipfs/${a}\n`
      )
    ).toThrow('byte order mark');
  });

  it('never reads an empty or cut file as a list that blocks nothing', () => {
    expect(() => readBlockList('')).toThrow('no `---` line');
    expect(() => readBlockList('\n')).toThrow('no `---` line');
    // Rules with no header at all.
    expect(() => readBlockList(`/ipfs/${a}\n`)).toThrow('no `---` line');
    // A header cut before its `---` line.
    expect(() => readBlockList('version: 1\nname: made-up list\n')).toThrow(
      'no `---` line'
    );
    // No version line, another version, or two.
    for (const head of [
      '',
      'name: made-up list\n',
      'version: 2\n',
      'version: 1\nversion: 1\n'
    ]) {
      expect(() => readBlockList(`${head}---\n/ipfs/${a}\n`)).toThrow(
        'one `version: 1` line'
      );
    }
  });
});
