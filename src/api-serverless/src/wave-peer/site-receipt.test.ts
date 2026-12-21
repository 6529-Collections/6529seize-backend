import fc from 'fast-check';
import { bind, hash, type Direct, type Scope } from './policy';
import { SITE_HEAD_AUDIENCE, siteViewerPayload } from './site-receipt';

const epochId = '0x' + '8'.repeat(64);
const waveUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const address = '0x' + '1'.repeat(40);
// The RFC 4122 DNS namespace id is version 1, as the oldest profile ids are.
const versionOne = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const versionFour = '66cf3475-4f75-404e-b870-938378e61fff';
const versionSeven = '017f22e2-79b0-7cc3-98c4-dc0c0c07398f';

const payload = (profileId: string) =>
  JSON.stringify([
    'site.public-wave.viewer.1',
    SITE_HEAD_AUDIENCE,
    epochId,
    waveUuid,
    profileId,
    address
  ]);

describe('siteViewerPayload', () => {
  it.each([versionOne, versionFour, versionSeven])(
    'binds the viewer with profile id %s',
    (profileId) => {
      expect(siteViewerPayload(epochId, waveUuid, { profileId, address })).toBe(
        payload(profileId)
      );
    }
  );

  it('accepts a lowercase UUID of any version', () => {
    fc.assert(
      fc.property(fc.uuid(), (generated) => {
        const profileId = generated.toLowerCase();
        fc.pre(!/^[0-]+$/.test(profileId));
        expect(
          siteViewerPayload(epochId, waveUuid, { profileId, address })
        ).toBe(payload(profileId));
      })
    );
  });

  it.each([
    versionOne.toUpperCase(),
    '00000000-0000-0000-0000-000000000000',
    versionOne.replace(/-/g, ''),
    versionOne.slice(0, -1),
    versionOne + ' ',
    versionOne.replace('6', 'g'),
    ''
  ])('refuses the malformed profile id %p', (profileId) => {
    expect(() =>
      siteViewerPayload(epochId, waveUuid, { profileId, address })
    ).toThrow('Public Wave observation unavailable');
  });

  it('still requires a version-4 Wave id', () => {
    expect(() =>
      siteViewerPayload(epochId, versionOne, {
        profileId: versionFour,
        address
      })
    ).toThrow('Public Wave observation unavailable');
  });
});

describe('bind on the production site scope', () => {
  const scope: Scope = {
    audience: 'api.6529.io',
    creator: versionFour,
    pair: null,
    name: 'A public Wave',
    startMs: 1,
    endMs: 2,
    spki: '0x' + '0'.repeat(182),
    policyHash: '0x' + '3'.repeat(64),
    epochId,
    waveUuid
  };
  const viewer = (profileId: string): Direct => ({
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    client: 'web',
    binding: 'siwe',
    profileId,
    address
  });

  it.each([versionOne, versionFour])(
    'commits to the viewer with profile id %s',
    (profileId) => {
      expect(bind(scope, viewer(profileId)).viewerCommitment).toBe(
        hash(payload(profileId))
      );
    }
  );
});
