import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import { encodeTestProfileDoc } from '@/tests/fixtures/profile-cms-chain.fixture';
import { PinOutcome, RawBlock } from './ipfs-add-pinner';
import { pinProfileDocs } from './pin-profile-docs';
import { MAX_PROFILE_DOC_BYTES, rawCidOf } from './raw-cid';

// Made-up identities and documents.
const PRINCIPAL = `0x${'c3'.repeat(32)}`;

function doc(fields: Record<string, string>): { cid: string; bytes: Buffer } {
  const bytes = encodeTestProfileDoc({
    principal: PRINCIPAL,
    version: 1,
    fields
  });
  return { cid: rawCidOf(bytes), bytes };
}

function store(entries: { cid: string; bytes: Buffer }[]) {
  const byCid = new Map(entries.map((it) => [it.cid, it.bytes]));
  return { get: jest.fn(async (cid: string) => byCid.get(cid) ?? null) };
}

function recordingPinner() {
  const sent: RawBlock[] = [];
  return {
    sent,
    pin: jest.fn(async (blocks: readonly RawBlock[]): Promise<PinOutcome[]> => {
      sent.push(...blocks);
      return blocks.map((it) => ({ cid: it.cid, status: 'pinned' as const }));
    })
  };
}

describe('pinProfileDocs', () => {
  const picture = rawCidOf(Buffer.from('a made-up picture'));
  const about = doc({
    bio: 'Made-up About text.',
    banner1: '#112233',
    banner2: '#445566',
    'statement.SOCIAL_MEDIA_ACCOUNT.X.0': 'https://x.example/someone'
  });
  const withPicture = doc({ avatar: picture, banner1: '#000000' });

  it("pins each document's exact bytes under its own CID", async () => {
    const pinner = recordingPinner();
    const report = await pinProfileDocs([about.cid, withPicture.cid], {
      source: store([about, withPicture]),
      pinner
    });

    expect(pinner.sent).toEqual([about, withPicture]);
    expect(report).toMatchObject({
      asked: 2,
      fetched: 2,
      pinned: 2,
      undecodable: 0,
      problems: []
    });
    // The picture a document names is counted, not pinned here.
    expect(report.namedInside).toEqual({ avatar: 1 });
  });

  it('takes the chain hex form and asks for each CID once', async () => {
    const pinner = recordingPinner();
    const source = store([about]);
    const hex = `0x01551220${require('node:crypto')
      .createHash('sha256')
      .update(about.bytes)
      .digest('hex')}`;

    const report = await pinProfileDocs([hex, about.cid], { source, pinner });

    expect(source.get).toHaveBeenCalledTimes(1);
    expect(source.get).toHaveBeenCalledWith(about.cid);
    expect(report.pinned).toBe(1);
  });

  it('pins nothing on a dry run', async () => {
    const report = await pinProfileDocs([about.cid], {
      source: store([about]),
      pinner: null
    });
    expect(report).toMatchObject({ fetched: 1, pinned: 0 });
  });

  it('leaves out and names what it cannot pin', async () => {
    const big = Buffer.alloc(MAX_PROFILE_DOC_BYTES + 1, 0x20);
    const tooLarge = { cid: rawCidOf(big), bytes: big };
    const mismatched = rawCidOf(Buffer.from('bytes the store mangles'));
    const blocked = doc({ bio: 'A document on the block list.' });
    const missing = rawCidOf(Buffer.from('a document no store holds'));
    const source = {
      get: jest.fn(async (cid: string) => {
        if (cid === mismatched) {
          throw new ChainGatewayError(
            'the document does not match its CID',
            200,
            'cid_mismatch',
            '/v1/docs'
          );
        }
        if (cid === tooLarge.cid) return tooLarge.bytes;
        if (cid === blocked.cid) return blocked.bytes;
        return null;
      })
    };
    const pinner = recordingPinner();

    const report = await pinProfileDocs(
      [
        tooLarge.cid,
        mismatched,
        blocked.cid,
        missing,
        'QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH'
      ],
      { source, pinner, isBlocked: (cid) => cid === blocked.cid }
    );

    expect(pinner.sent).toEqual([]);
    expect(source.get).not.toHaveBeenCalledWith(blocked.cid);
    expect(report).toMatchObject({
      asked: 5,
      tooLarge: 1,
      mismatched: 1,
      blocked: 1,
      missing: 1,
      notRawCid: 1,
      pinned: 0
    });
    expect(
      report.problems.map((it) => it.cid).sort((a, b) => a.localeCompare(b))
    ).toEqual(
      [
        tooLarge.cid,
        mismatched,
        missing,
        'QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH'
      ].sort((a, b) => a.localeCompare(b))
    );
    const kindOf = (cid: string) =>
      report.problems.find((it) => it.cid === cid)?.kind;
    expect(kindOf(tooLarge.cid)).toBe('tooLarge');
    expect(kindOf(missing)).toBe('missing');
    expect(kindOf('QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH')).toBe(
      'notRawCid'
    );
    expect(
      report.problems.filter((it) => it.kind === 'mismatched')
    ).toHaveLength(1);
  });

  describe('bytes that are not a profile document', () => {
    const json = {
      cid: rawCidOf(Buffer.from('{"bio":"made-up json"}')),
      bytes: Buffer.from('{"bio":"made-up json"}')
    };
    const png = {
      cid: rawCidOf(Buffer.from('89504e470d0a1a0a00', 'hex')),
      bytes: Buffer.from('89504e470d0a1a0a00', 'hex')
    };

    it('refuses them by default and pins only the documents', async () => {
      const pinner = recordingPinner();
      const report = await pinProfileDocs([json.cid, about.cid, png.cid], {
        source: store([json, about, png]),
        pinner
      });
      expect(pinner.sent.map((it) => it.cid)).toEqual([about.cid]);
      expect(report).toMatchObject({ undecodable: 2, pinned: 1 });
      expect(report.problems).toEqual([
        {
          cid: json.cid,
          kind: 'undecodable',
          reason: 'not a CE ProfileDoc.v1'
        },
        { cid: png.cid, kind: 'undecodable', reason: 'not a CE ProfileDoc.v1' }
      ]);
    });

    it('pins them only when allowed', async () => {
      const pinner = recordingPinner();
      const report = await pinProfileDocs([json.cid, png.cid, about.cid], {
        source: store([json, png, about]),
        pinner,
        allowUndecodable: true
      });
      expect(pinner.sent.map((it) => it.cid)).toEqual([
        json.cid,
        png.cid,
        about.cid
      ]);
      // The older JSON form still decodes loosely; the PNG bytes don't.
      expect(report).toMatchObject({ undecodable: 1, pinned: 3 });
      expect(report.problems).toEqual([]);
    });

    it('never reads or pins a blocked CID, allowed or not', async () => {
      for (const allowUndecodable of [false, true]) {
        const pinner = recordingPinner();
        const source = store([json, png, about]);
        const report = await pinProfileDocs([json.cid, png.cid, about.cid], {
          source,
          pinner,
          allowUndecodable,
          isBlocked: (cid) => cid === png.cid || cid === about.cid
        });
        expect(source.get).not.toHaveBeenCalledWith(png.cid);
        expect(source.get).not.toHaveBeenCalledWith(about.cid);
        expect(pinner.sent.map((it) => it.cid)).toEqual(
          allowUndecodable ? [json.cid] : []
        );
        expect(report).toMatchObject({ blocked: 2 });
      }
    });
  });

  it('starts no fetch past its deadline and passes the add its own', async () => {
    const pinner = recordingPinner();
    const source = store([about]);
    const report = await pinProfileDocs([about.cid], {
      source,
      pinner,
      fetchUntilMs: 1_000,
      addUntilMs: 2_000,
      now: () => 1_000
    });
    expect(source.get).not.toHaveBeenCalled();
    expect(pinner.pin).not.toHaveBeenCalled();
    expect(report).toMatchObject({ deferred: 1, failed: 0 });
    expect(report.problems[0]).toMatchObject({ kind: 'deferred' });

    await pinProfileDocs([about.cid], {
      source,
      pinner,
      fetchUntilMs: 5_000,
      addUntilMs: 9_000,
      now: () => 1_000
    });
    expect(pinner.pin).toHaveBeenCalledWith(
      expect.any(Array),
      undefined,
      9_000
    );
  });

  it('tells an add that failed as a whole, or was not sent in time, from one file', async () => {
    const other = doc({ bio: 'Another made-up text.' });
    const pinner = {
      pin: jest.fn(async (blocks: readonly RawBlock[]) =>
        blocks.map(
          (it, i): PinOutcome => ({
            cid: it.cid,
            status: 'failed',
            reason: 'made-up',
            batch: i === 0 ? 'failed' : 'no_time'
          })
        )
      )
    };
    const report = await pinProfileDocs([about.cid, other.cid], {
      source: store([about, other]),
      pinner
    });
    expect(report.problems.map((it) => it.kind)).toEqual([
      'unavailable',
      'deferred'
    ]);
    expect(report).toMatchObject({ failed: 1, deferred: 1 });
  });

  it('counts a failed add and a failed read', async () => {
    const source = {
      get: jest.fn(async (cid: string) => {
        if (cid === about.cid) return about.bytes;
        throw new Error('socket hang up');
      })
    };
    const pinner = {
      pin: jest.fn(async (blocks: readonly RawBlock[]) =>
        blocks.map((it) => ({
          cid: it.cid,
          status: 'failed' as const,
          reason: 'HTTP 500'
        }))
      )
    };
    const report = await pinProfileDocs([about.cid, withPicture.cid], {
      source,
      pinner
    });
    expect(report).toMatchObject({ fetched: 1, failed: 2, pinned: 0 });
  });

  it('pins group by group', async () => {
    const docs = [1, 2, 3, 4, 5].map((n) => doc({ bio: `Made-up text ${n}` }));
    const pinner = recordingPinner();
    const progress: number[] = [];
    await pinProfileDocs(
      docs.map((it) => it.cid),
      {
        source: store(docs),
        pinner,
        groupSize: 2,
        onProgress: (report) => progress.push(report.pinned)
      }
    );
    expect(pinner.pin).toHaveBeenCalledTimes(3);
    expect(progress).toEqual([2, 4, 5]);
  });
});
