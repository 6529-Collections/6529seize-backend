import fc from 'fast-check';
import { CLOUDFRONT_LINK } from '@/constants';
import {
  isSafeProfileBannerValue,
  ProfileBannersSchema,
  ProfileWebsiteSchema
} from './profile-write.schemas';

const WEBSITE_MESSAGE = `Please enter a valid website link, starting with 'http://' or 'https://'.`;

describe('ProfileWebsiteSchema', () => {
  it.each([
    'https://example.org',
    'https://example.org/alice?tab=1#top',
    'http://example.org',
    'http://localhost:8080/x',
    'HTTPS://example.org',
    'Https://example.org/alice',
    'hTtP://example.org',
    'HTTP://EXAMPLE.ORG'
  ])('takes %s, its scheme in any case', (website) => {
    expect(ProfileWebsiteSchema.validate(website).error).toBeUndefined();
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'httpsx://example.org',
    'xhttps://example.org',
    'HTTPX://example.org',
    'data:text/html,<script>alert(1)</script>',
    'mailto:alice@example.org',
    'vbscript:msgbox',
    'file:///etc/passwd',
    'ftp://example.org',
    'not a link',
    '//example.org/alice',
    'https://exa mple.org'
  ])('refuses %s, with the website message', (website) => {
    expect(ProfileWebsiteSchema.validate(website).error?.message).toBe(
      WEBSITE_MESSAGE
    );
  });

  it('takes only http and https links, whatever else a URI may be', () => {
    fc.assert(
      fc.property(fc.webUrl({ validSchemes: ['ftp', 'ws', 'git'] }), (url) => {
        expect(ProfileWebsiteSchema.validate(url).error).toBeDefined();
      })
    );
    fc.assert(
      fc.property(fc.webUrl({ validSchemes: ['http', 'https'] }), (url) => {
        expect(ProfileWebsiteSchema.validate(url).error).toBeUndefined();
      })
    );
  });
});

describe('banner checks', () => {
  const original = process.env.FILE_SERVER_URL;
  beforeEach(() => delete process.env.FILE_SERVER_URL);
  afterAll(() => {
    if (original === undefined) delete process.env.FILE_SERVER_URL;
    else process.env.FILE_SERVER_URL = original;
  });

  it('takes as safe a hex colour of any CSS length, or a URL on the media host', () => {
    for (const value of [
      '#fff',
      '#ffff',
      '#0f3BAc',
      '#0f3BAc80',
      `${CLOUDFRONT_LINK}/banners/b.png`,
      `${CLOUDFRONT_LINK}/banners/b.svg`
    ]) {
      expect(isSafeProfileBannerValue(value)).toBe(true);
    }
    for (const value of [
      'red',
      '#ff',
      '#fffff',
      'red;background:url(https://example.com/t.png)',
      'https://example.com/b.png',
      `${CLOUDFRONT_LINK}.example/b.png`,
      'javascript:alert(1)'
    ]) {
      expect(isSafeProfileBannerValue(value)).toBe(false);
    }
  });

  it('refuses as unsafe a media host URL with whitespace, a port or userinfo, which the prefix check takes', () => {
    for (const value of [
      `${CLOUDFRONT_LINK}/a b.png`,
      `${CLOUDFRONT_LINK}/a.png) url(x.png`
    ]) {
      expect(
        ProfileBannersSchema.validate({ banner_1: value }).error
      ).toBeUndefined();
      expect(isSafeProfileBannerValue(value)).toBe(false);
    }
    expect(isSafeProfileBannerValue(`${CLOUDFRONT_LINK}:8443/b.png`)).toBe(
      false
    );
  });

  it('keeps every banner pair the API takes without whitespace within what is safe', () => {
    const hex6 = fc
      .hexaString({ minLength: 6, maxLength: 6 })
      .map((it) => `#${it}`);
    const path = fc.stringOf(fc.constantFrom(...'abcXYZ019-_./%~'.split('')), {
      minLength: 1,
      maxLength: 20
    });
    const value = fc.oneof(
      hex6,
      fc.string(),
      path.map((it) => `${CLOUDFRONT_LINK}/${it}.png`)
    );
    fc.assert(
      fc.property(fc.option(value), fc.option(value), (banner1, banner2) => {
        const check = ProfileBannersSchema.validate({
          banner_1: banner1,
          banner_2: banner2
        });
        if (check.error) return;
        for (const it of [banner1, banner2]) {
          if (it !== null) expect(isSafeProfileBannerValue(it)).toBe(true);
        }
      })
    );
  });
});
