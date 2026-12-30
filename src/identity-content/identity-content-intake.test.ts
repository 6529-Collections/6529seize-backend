import { identifyingPng } from '@/media/metadata-strip/fixtures/identifying-image-fixtures';
import { stripMetadataLosslessly } from '@/media/metadata-strip/lossless-metadata-strip';
import { encodeTestProfileDoc } from '@/tests/fixtures/profile-cms-chain.fixture';
import {
  ceDocPrincipal,
  IdentityContentIntake,
  IntakeDb,
  pictureCidOf,
  UPLOADS_PER_HOUR
} from './identity-content-intake';
import { RawBlock } from './ipfs-add-pinner';
import { rawCidOf, MAX_IMAGE_BYTES } from './raw-cid';
import {
  closedScreeningGate,
  ScreeningGate,
  ScreeningVerdict
} from './screening-gate';

// Made-up identities.
const PROFILE = 'profile-made-up-1';
const PRINCIPAL = `0x${'d4'.repeat(32)}`;
const OTHER = `0x${'e5'.repeat(32)}`;
const NOW = 1_800_000_000_000;

let identifying: Buffer;
let clean: Buffer;

beforeAll(async () => {
  identifying = await identifyingPng();
  clean = stripMetadataLosslessly(identifying, 'png').output;
});

function fakeDb(
  opts: { blocked?: string[]; recent?: number; passed?: string[] } = {}
) {
  return {
    blockedOf: jest.fn(
      async (cids: readonly string[]) =>
        new Set(cids.filter((cid) => (opts.blocked ?? []).includes(cid)))
    ),
    recordUpload: jest.fn(async (_upload: unknown) => undefined),
    markUploadPinned: jest.fn(async () => undefined),
    passedUpload: jest.fn(async (cid: string) =>
      (opts.passed ?? []).includes(cid)
    ),
    countUploadsSince: jest.fn(async () => opts.recent ?? 0)
  };
}

const gateAnswering = (answer: ScreeningVerdict): ScreeningGate => ({
  screen: jest.fn(async () => answer)
});

const pinnerOf = () => ({
  pin: jest.fn(async (blocks: readonly RawBlock[]) =>
    blocks.map((it) => ({ cid: it.cid, status: 'pinned' as const }))
  )
});

function intake(
  db: ReturnType<typeof fakeDb>,
  gate: ScreeningGate,
  pinner: ReturnType<typeof pinnerOf> | null = pinnerOf()
) {
  return new IdentityContentIntake({
    db: db as unknown as IntakeDb,
    gate,
    pinner,
    principalOf: async () => PRINCIPAL,
    now: () => NOW,
    newId: () => 'upload-1'
  });
}

describe('IdentityContentIntake images', () => {
  it('stores nothing and answers no CID while no screening provider is set up', async () => {
    const db = fakeDb();
    const pinner = pinnerOf();
    const answer = await intake(db, closedScreeningGate, pinner).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer).toEqual({
      status: 503,
      body: { error: 'screening_unavailable' }
    });
    expect(JSON.stringify(answer)).not.toContain(rawCidOf(clean));
    expect(pinner.pin).not.toHaveBeenCalled();
    expect(db.recordUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        cid: rawCidOf(clean),
        verdict: 'unavailable',
        provider: null,
        pinned_at: null
      })
    );
  });

  it('pins and answers the CID only on pass', async () => {
    const db = fakeDb();
    const pinner = pinnerOf();
    const answer = await intake(
      db,
      gateAnswering({ verdict: 'pass', provider: 'test-provider', ref: 'r1' }),
      pinner
    ).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer).toEqual({
      status: 200,
      body: {
        status: 'stored',
        cid: rawCidOf(clean),
        size: clean.length,
        content_type: 'image/png'
      }
    });
    expect(pinner.pin).toHaveBeenCalledWith([
      { cid: rawCidOf(clean), bytes: clean }
    ]);
    // Recorded before the pin, then marked stored.
    expect(db.recordUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'upload-1',
        verdict: 'pass',
        provider: 'test-provider',
        provider_ref: 'r1',
        pinned_at: null
      })
    );
    expect(db.recordUpload.mock.invocationCallOrder[0]).toBeLessThan(
      pinner.pin.mock.invocationCallOrder[0]
    );
    expect(db.markUploadPinned).toHaveBeenCalledWith('upload-1', NOW);
  });

  it('stores nothing unrecorded: a failed record stops before the pin', async () => {
    const db = fakeDb();
    db.recordUpload.mockRejectedValue(new Error('made-up write failure'));
    const pinner = pinnerOf();
    await expect(
      intake(
        db,
        gateAnswering({ verdict: 'pass', provider: 'p' }),
        pinner
      ).submitImage({
        profileId: PROFILE,
        contentType: 'image/png',
        bytes: clean
      })
    ).rejects.toThrow('made-up write failure');
    expect(pinner.pin).not.toHaveBeenCalled();
  });

  it('answers 503 and marks nothing stored when the pin fails', async () => {
    const db = fakeDb();
    const pinner = {
      pin: jest.fn(async (blocks: readonly RawBlock[]) =>
        blocks.map((it) => ({
          cid: it.cid,
          status: 'failed' as const,
          reason: 'HTTP 502'
        }))
      )
    };
    const answer = await intake(
      db,
      gateAnswering({ verdict: 'pass', provider: 'p' }),
      pinner as any
    ).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer).toEqual({
      status: 503,
      body: { error: 'store_unavailable' }
    });
    expect(db.markUploadPinned).not.toHaveBeenCalled();
  });

  it.each([
    [{ verdict: 'hold', provider: 'p' } as ScreeningVerdict, 202],
    [
      { verdict: 'refuse', provider: 'p', reason: 'match' } as ScreeningVerdict,
      422
    ]
  ])('pins nothing on %o', async (verdict, status) => {
    const pinner = pinnerOf();
    const answer = await intake(
      fakeDb(),
      gateAnswering(verdict),
      pinner
    ).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer.status).toBe(status);
    expect(JSON.stringify(answer)).not.toContain(rawCidOf(clean));
    expect(pinner.pin).not.toHaveBeenCalled();
  });

  it('fails closed when the provider throws or answers nonsense', async () => {
    for (const gate of [
      { screen: jest.fn(async () => Promise.reject(new Error('down'))) },
      { screen: jest.fn(async () => ({ verdict: 'pass' }) as any) },
      // Too long, or of the wrong type, to record.
      {
        screen: jest.fn(
          async () => ({ verdict: 'pass', provider: 'p'.repeat(51) }) as any
        )
      },
      {
        screen: jest.fn(
          async () =>
            ({ verdict: 'pass', provider: 'p', ref: 'r'.repeat(201) }) as any
        )
      },
      {
        screen: jest.fn(
          async () => ({ verdict: 'pass', provider: 'p', ref: 7 }) as any
        )
      },
      {
        screen: jest.fn(
          async () =>
            ({ verdict: 'refuse', provider: 'p', reason: { x: 1 } }) as any
        )
      }
    ]) {
      const pinner = pinnerOf();
      const answer = await intake(fakeDb(), gate, pinner).submitImage({
        profileId: PROFILE,
        contentType: 'image/png',
        bytes: clean
      });
      expect(answer.status).toBe(503);
      expect(pinner.pin).not.toHaveBeenCalled();
    }
  });

  it('refuses a picture that still carries metadata, before screening', async () => {
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const db = fakeDb();
    const answer = await intake(db, gate).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: identifying
    });
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ error: 'metadata' });
    expect((answer.body as { blocks: string[] }).blocks.length).toBeGreaterThan(
      0
    );
    expect(gate.screen).not.toHaveBeenCalled();
    expect(db.recordUpload).not.toHaveBeenCalled();
  });

  it('refuses SVG, a type its bytes deny, an empty body and one over 1 MiB', async () => {
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const take = (contentType: string, bytes: Buffer) =>
      intake(fakeDb(), gate).submitImage({
        profileId: PROFILE,
        contentType,
        bytes
      });
    expect((await take('image/svg+xml', clean)).body).toEqual({
      error: 'bad_type'
    });
    expect((await take('image/jpeg', clean)).body).toEqual({
      error: 'bad_type'
    });
    expect((await take('image/png', Buffer.alloc(0))).body).toEqual({
      error: 'empty'
    });
    expect(
      (await take('image/png', Buffer.alloc(MAX_IMAGE_BYTES + 1))).status
    ).toBe(413);
    expect(gate.screen).not.toHaveBeenCalled();
  });

  it('answers 451 for a blocked picture without asking the provider', async () => {
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const db = fakeDb({ blocked: [rawCidOf(clean)] });
    const answer = await intake(db, gate).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer).toEqual({ status: 451, body: { error: 'blocked' } });
    expect(gate.screen).not.toHaveBeenCalled();
    expect(db.recordUpload).toHaveBeenCalledWith(
      expect.objectContaining({ verdict: 'blocked' })
    );
  });

  it('answers 429 past the hourly limit', async () => {
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const answer = await intake(
      fakeDb({ recent: UPLOADS_PER_HOUR }),
      gate
    ).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer.status).toBe(429);
    expect(gate.screen).not.toHaveBeenCalled();
  });

  it('answers 503 when no IPFS API is set, even with a provider', async () => {
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const answer = await intake(fakeDb(), gate, null).submitImage({
      profileId: PROFILE,
      contentType: 'image/png',
      bytes: clean
    });
    expect(answer.status).toBe(503);
    expect(gate.screen).not.toHaveBeenCalled();
  });
});

describe('IdentityContentIntake documents', () => {
  const docOf = (principal: string, fields: Record<string, string>) =>
    encodeTestProfileDoc({ principal, version: 1, fields });

  it('answers both CID forms on pass', async () => {
    const bytes = docOf(PRINCIPAL, { bio: 'Made-up about text.' });
    const answer = await intake(
      fakeDb(),
      gateAnswering({ verdict: 'pass', provider: 'p' })
    ).submitDoc({ profileId: PROFILE, bytes });
    const cid = rawCidOf(bytes);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ cid, size: bytes.length });
    expect((answer.body as { cid_hex: string }).cid_hex).toMatch(
      /^0x01551220[0-9a-f]{64}$/
    );
  });

  it("refuses another identity's document", async () => {
    const answer = await intake(
      fakeDb(),
      gateAnswering({ verdict: 'pass', provider: 'p' })
    ).submitDoc({ profileId: PROFILE, bytes: docOf(OTHER, { bio: 'x' }) });
    expect(answer).toEqual({
      status: 422,
      body: { error: 'not_your_identity' }
    });
  });

  it('refuses a document naming a picture that did not pass screening', async () => {
    const picture = rawCidOf(Buffer.from('a picture no one screened'));
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const answer = await intake(fakeDb(), gate).submitDoc({
      profileId: PROFILE,
      bytes: docOf(PRINCIPAL, { avatar: picture, banner1: '#112233' })
    });
    expect(answer).toEqual({
      status: 422,
      body: { error: 'unscreened_image', keys: ['avatar'] }
    });
    expect(gate.screen).not.toHaveBeenCalled();
  });

  it('checks an ipfs:// picture link the same way, and refuses one it cannot screen', async () => {
    const screened = rawCidOf(Buffer.from('a screened made-up picture'));
    const unscreened = rawCidOf(Buffer.from('an unscreened made-up picture'));
    const gate = gateAnswering({ verdict: 'pass', provider: 'p' });
    const db = fakeDb({ passed: [screened] });
    const answer = await intake(db, gate).submitDoc({
      profileId: PROFILE,
      bytes: docOf(PRINCIPAL, {
        avatar: `ipfs://${unscreened}`,
        banner1: `ipfs://ipfs/${screened}`,
        banner2: 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
      })
    });
    expect(answer).toEqual({
      status: 422,
      body: { error: 'unscreened_image', keys: ['avatar', 'banner2'] }
    });
    expect(db.passedUpload).toHaveBeenCalledWith(screened);
    expect(gate.screen).not.toHaveBeenCalled();
  });

  it('reads the picture CID a value names', () => {
    const cid = rawCidOf(Buffer.from('made-up'));
    expect(pictureCidOf(cid)).toBe(cid);
    expect(pictureCidOf(`IPFS://${cid}`)).toBe(cid);
    expect(pictureCidOf(`ipfs://${cid}/a.png`)).toBe('unscreenable');
    expect(pictureCidOf('https://media.example.test/a.png')).toBeNull();
    expect(pictureCidOf('#112233')).toBeNull();
  });

  it('holds documents too while no provider is set up', async () => {
    const answer = await intake(fakeDb(), closedScreeningGate).submitDoc({
      profileId: PROFILE,
      bytes: docOf(PRINCIPAL, { bio: 'x' })
    });
    expect(answer.status).toBe(503);
  });

  it('refuses bytes that are not a profile document', async () => {
    const answer = await intake(
      fakeDb(),
      gateAnswering({ verdict: 'pass', provider: 'p' })
    ).submitDoc({ profileId: PROFILE, bytes: Buffer.from('hello') });
    expect(answer).toEqual({
      status: 400,
      body: { error: 'not_a_profile_doc' }
    });
  });
});

describe('ceDocPrincipal', () => {
  it('reads the principal from the header, and nothing from other bytes', () => {
    expect(
      ceDocPrincipal(
        encodeTestProfileDoc({ principal: PRINCIPAL, version: 3, fields: {} })
      )
    ).toBe(PRINCIPAL);
    expect(ceDocPrincipal(Buffer.from('{"bio":"x"}'))).toBeNull();
    expect(ceDocPrincipal(Buffer.alloc(2))).toBeNull();
  });
});

it('records a block arriving during screening without pinning the bytes', async () => {
  const db = fakeDb();
  db.blockedOf
    .mockResolvedValueOnce(new Set<string>())
    .mockResolvedValueOnce(new Set([rawCidOf(clean)]));
  const pinner = pinnerOf();
  const answer = await intake(
    db,
    gateAnswering({ verdict: 'pass', provider: 'test' }),
    pinner
  ).submitImage({ bytes: clean, profileId: PROFILE, contentType: 'image/png' });
  expect(answer.status).toBe(451);
  expect(pinner.pin).not.toHaveBeenCalled();
  expect(db.recordUpload).toHaveBeenCalledWith(
    expect.objectContaining({ verdict: 'blocked' })
  );
});
