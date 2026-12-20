import {
  getAllowedWebAuthCredentialOrigins,
  getWebAppSignatureDomainsForApiHost
} from '../web-app-origins';
import { matchesPreview } from './preview-gate';
import { activePreview, withinPreview } from './preview';
const QA_ORIGIN = 'https://test-client.staging.6529.io';
const viewer = {
  origin: QA_ORIGIN,
  web: '0x' + '1'.repeat(40),
  handle: 'p2pw12345678',
  epochId: '0x' + 'a'.repeat(64),
  untilMs: Date.now() + 100000,
  waveUuid: null
};
const host = 'api.staging.6529.io';
it('keeps the QA origin request-local and drops it on expiry', () => {
  expect(activePreview()).toBeNull();
  withinPreview(viewer, () => {
    expect(activePreview()).toEqual(viewer);
    expect(getAllowedWebAuthCredentialOrigins(host)).toContain(QA_ORIGIN);
    expect(getWebAppSignatureDomainsForApiHost(host)).toContain(
      new URL(QA_ORIGIN).host
    );
    expect(getAllowedWebAuthCredentialOrigins('api.6529.io')).not.toContain(
      QA_ORIGIN
    );
  });
  expect(activePreview()).toBeNull();
  withinPreview({ ...viewer, untilMs: Date.now() - 1 }, () =>
    expect(activePreview()).toBeNull()
  );
});
it('permits only designated profile and exact duplicate search', () => {
  const url = '/api/v2/waves?view=SEARCH&name=P2P+test&page=1&page_size=50';
  const profile = {
    handle: viewer.handle,
    classification: 'BOT',
    pfp_url: null,
    sub_classification: null
  };
  expect(
    matchesPreview(viewer, 'POST', '/api/profiles', profile, viewer.web)
  ).toBe(true);
  expect(matchesPreview(viewer, 'POST', '/api/profiles', profile, null)).toBe(
    false
  );
  expect(
    matchesPreview(
      viewer,
      'POST',
      '/api/profiles',
      { ...profile, handle: 'other' },
      viewer.web
    )
  ).toBe(false);
  expect(matchesPreview(viewer, 'POST', '/api/drops', {}, viewer.web)).toBe(
    false
  );
  expect(matchesPreview(viewer, 'GET', url, {}, viewer.web)).toBe(true);
  expect(matchesPreview(viewer, 'GET', url + '&page=1', {}, viewer.web)).toBe(
    false
  );
  expect(matchesPreview(viewer, 'GET', url + '&limit=2', {}, viewer.web)).toBe(
    false
  );
  expect(matchesPreview(viewer, 'GET', url, {}, '0x' + '2'.repeat(40))).toBe(
    false
  );
  expect(
    matchesPreview(
      viewer,
      'GET',
      '/api/identities/' + viewer.handle,
      {},
      viewer.web
    )
  ).toBe(true);
  expect(
    matchesPreview(viewer, 'GET', '/api/identities/other', {}, viewer.web)
  ).toBe(false);
});
