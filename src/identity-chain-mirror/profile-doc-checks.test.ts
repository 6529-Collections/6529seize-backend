import fc from 'fast-check';
import { CLOUDFRONT_LINK } from '@/constants';
import { Logger } from '@/logging';
import { AREA_MANIFESTS } from '@/rebuild/manifests';
import { childEnv } from '@/rebuild/stack/child-env';
import {
  avatarRefusal,
  checkedBanners,
  checkedStatements,
  NamedDocStatement,
  websiteRefusal
} from './profile-doc-checks';
import { ProfileDocFields, toProfileDocFields } from './profile-doc';

const CID_V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
const CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const STAGING_MEDIA = 'https://media.staging.6529.io';

/** The settings the media checks read, as each test found them. */
const MEDIA_SETTINGS = ['FILE_SERVER_URL', 'PROFILE_PICTURE_IPFS_URLS_STRICT'];
const saved = Object.fromEntries(
  MEDIA_SETTINGS.map((name) => [name, process.env[name]])
);

beforeEach(() => {
  MEDIA_SETTINGS.forEach((name) => delete process.env[name]);
});

afterAll(() => {
  for (const name of MEDIA_SETTINGS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

/** A document whose every value 6529.io's API takes. */
const VALID: Record<string, string> = {
  displayName: 'Alice',
  avatar: `${CLOUDFRONT_LINK}/pfp/production/a.webp`,
  banner1: '#0f3BAc',
  banner2: '#112233',
  website: 'https://example.org/alice',
  classification: 'PSEUDONYM',
  bio: 'hello',
  'statement.CONTACT.EMAIL.0': 'alice@example.org',
  'statement.CONTACT.DISCORD.0': 'alice#1234',
  'statement.SOCIAL_MEDIA_ACCOUNT.X.0': 'https://x.com/alice_1',
  'statement.SOCIAL_MEDIA_ACCOUNT.GITHUB.0': 'https://github.com/alice',
  'statement.NFT_ACCOUNTS.OPENSEA.0': 'https://opensea.io/alice',
  'statement.NFT_ACCOUNTS.LINK.0': 'https://example.art/alice',
  'statement.NFT_ACCOUNTS.LINK.0.comment': 'My gallery',
  'statement.NFT_ACCOUNTS.NINFA.0': 'https://ninfa.io/alice',
  'statement.SOCIAL_MEDIA_VERIFICATION_POST.LINK.0':
    'https://x.com/alice_1/status/1'
};

const VALID_FIELDS: ProfileDocFields = {
  displayName: 'Alice',
  pfp: `${CLOUDFRONT_LINK}/pfp/production/a.webp`,
  banner1: '#0f3BAc',
  banner2: '#112233',
  website: 'https://example.org/alice',
  classification: 'PSEUDONYM',
  subClassification: null,
  statements: [
    {
      group: 'CONTACT',
      type: 'DISCORD',
      value: 'alice#1234',
      comment: null
    },
    {
      group: 'CONTACT',
      type: 'EMAIL',
      value: 'alice@example.org',
      comment: null
    },
    { group: 'GENERAL', type: 'BIO', value: 'hello', comment: null },
    {
      group: 'NFT_ACCOUNTS',
      type: 'LINK',
      value: 'https://example.art/alice',
      comment: 'My gallery'
    },
    {
      group: 'NFT_ACCOUNTS',
      type: 'NINFA',
      value: 'https://ninfa.io/alice',
      comment: null
    },
    {
      group: 'NFT_ACCOUNTS',
      type: 'OPENSEA',
      value: 'https://opensea.io/alice',
      comment: null
    },
    {
      group: 'SOCIAL_MEDIA_ACCOUNT',
      type: 'GITHUB',
      value: 'https://github.com/alice',
      comment: null
    },
    {
      group: 'SOCIAL_MEDIA_ACCOUNT',
      type: 'X',
      value: 'https://x.com/alice_1',
      comment: null
    },
    {
      group: 'SOCIAL_MEDIA_VERIFICATION_POST',
      type: 'LINK',
      value: 'https://x.com/alice_1/status/1',
      comment: null
    }
  ],
  cms: null
};

function mapped(fields: Record<string, string>) {
  const problems: string[] = [];
  return { fields: toProfileDocFields(fields, problems), problems };
}

describe('profile document values, checked as the API checks them', () => {
  it('writes a document the API takes as it is', () => {
    expect(mapped(VALID)).toEqual({ fields: VALID_FIELDS, problems: [] });
    for (const avatar of [`ipfs://${CID_V0}`, `ipfs://${CID_V1}`]) {
      expect(mapped({ ...VALID, avatar })).toEqual({
        fields: { ...VALID_FIELDS, pfp: avatar },
        problems: []
      });
    }
    const image = `${CLOUDFRONT_LINK}/banners/b.png`;
    const { banner2: _banner2, ...oneBanner } = VALID;
    expect(mapped({ ...oneBanner, banner1: image })).toEqual({
      fields: { ...VALID_FIELDS, banner1: image, banner2: null },
      problems: []
    });
  });

  it.each([
    'https://example.com/pfp.png',
    `${CLOUDFRONT_LINK}.example/pfp.png`,
    'https://d3lqz0a4bldqgf@example.com/pfp.png',
    `${CLOUDFRONT_LINK}:8443/pfp.png`,
    `${CLOUDFRONT_LINK}/a pfp.png`,
    'javascript:alert(1)',
    'data:image/png;base64,AA',
    'ipfs://',
    'IPFS://' + CID_V0
  ])('leaves out the avatar %s, and only it', (avatar) => {
    const { fields, problems } = mapped({ ...VALID, avatar });
    expect(fields).toEqual({ ...VALID_FIELDS, pfp: null });
    expect(problems).toEqual([expect.stringMatching(/^avatar: /)]);
  });

  it.each([
    ['not a link', 'not a link'],
    ['a link with a space', 'https://exa mple.org'],
    ['a relative link', '//example.org/alice']
  ])('leaves out a website that is %s', (_, website) => {
    const { fields, problems } = mapped({ ...VALID, website });
    expect(fields).toEqual({ ...VALID_FIELDS, website: null });
    expect(problems).toEqual([expect.stringMatching(/^website: /)]);
  });

  it.each<
    [
      string,
      Record<string, string | undefined>,
      [string | null, string | null],
      string[]
    ]
  >([
    [
      'an image off the media host',
      { banner1: 'https://example.com/b.png', banner2: undefined },
      [null, null],
      ['banner1']
    ],
    [
      'a media host file that is not an image',
      { banner1: `${CLOUDFRONT_LINK}/b.svg`, banner2: undefined },
      [null, null],
      ['banner1']
    ],
    [
      'a colour paired with something else',
      { banner1: '#112233', banner2: 'red' },
      [null, null],
      ['banner1', 'banner2']
    ],
    [
      'a colour with no second colour',
      { banner1: '#112233', banner2: undefined },
      [null, null],
      ['banner1']
    ],
    [
      'an image with a second banner',
      { banner1: `${CLOUDFRONT_LINK}/b.png`, banner2: '#112233' },
      [`${CLOUDFRONT_LINK}/b.png`, null],
      ['banner2']
    ],
    [
      'a second banner without a first',
      { banner1: undefined, banner2: '#112233' },
      [null, null],
      ['banner2']
    ],
    [
      'a script link with a colour',
      { banner1: 'javascript:alert(1)', banner2: '#112233' },
      [null, null],
      ['banner1', 'banner2']
    ]
  ])('leaves out banners of %s', (_, patch, [banner1, banner2], named) => {
    const doc: Record<string, string> = { ...VALID };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete doc[key];
      else doc[key] = value;
    }
    const { fields, problems } = mapped(doc);
    expect(fields).toEqual({ ...VALID_FIELDS, banner1, banner2 });
    expect(problems.map((it) => it.split(':')[0])).toEqual(named);
  });

  it.each<[string, Record<string, string>]>([
    ['a type its group has not', { 'statement.CONTACT.FAX.0': '123' }],
    [
      'a social account that is not a link',
      { 'statement.SOCIAL_MEDIA_ACCOUNT.X.5': 'alice' }
    ],
    [
      'a social account on another site',
      { 'statement.SOCIAL_MEDIA_ACCOUNT.X.5': 'https://evil.example/alice' }
    ],
    [
      'a Substack link on another host',
      {
        'statement.SOCIAL_MEDIA_ACCOUNT.SUBSTACK.0':
          'https://evil.example/x.substack.com'
      }
    ],
    [
      'an NFT account over http',
      { 'statement.NFT_ACCOUNTS.SUPER_RARE.0': 'http://superrare.com/alice' }
    ],
    [
      'an NFT account with credentials',
      { 'statement.NFT_ACCOUNTS.OPENSEA.5': 'https://u:p@opensea.io/alice' }
    ],
    [
      'a Ninfa account on another host',
      { 'statement.NFT_ACCOUNTS.NINFA.5': 'https://ninfa.evil.example/a' }
    ],
    [
      'an art link labelled with a platform name',
      {
        'statement.NFT_ACCOUNTS.LINK.5': 'https://example.art/b',
        'statement.NFT_ACCOUNTS.LINK.5.comment': 'OpenSea'
      }
    ],
    [
      'an art link with no label',
      { 'statement.NFT_ACCOUNTS.LINK.6': 'https://example.art/c' }
    ],
    [
      'an art link whose label carries markup',
      {
        'statement.NFT_ACCOUNTS.LINK.7': 'https://example.art/d',
        'statement.NFT_ACCOUNTS.LINK.7.comment': '<b>mine</b>'
      }
    ],
    [
      'an NFT account already given, but for its fragment',
      { 'statement.NFT_ACCOUNTS.OPENSEA.6': 'https://opensea.io/alice#x' }
    ],
    ['an email that is not one', { 'statement.CONTACT.EMAIL.5': 'nope' }],
    [
      'a value over 500 characters',
      { 'statement.CONTACT.PHONE.6': '1'.repeat(501) }
    ],
    [
      'a bio over 500 characters',
      { 'statement.GENERAL.BIO.0': 'b'.repeat(501) }
    ],
    [
      'a link over 2,048 characters',
      {
        'statement.SOCIAL_MEDIA_ACCOUNT.FACEBOOK.0': `https://facebook.com/${'a'.repeat(2100)}`
      }
    ]
  ])('leaves out a statement with %s, and only it', (_, statement) => {
    const { fields, problems } = mapped({ ...VALID, ...statement });
    expect(fields).toEqual(VALID_FIELDS);
    const name = Object.keys(statement).find((it) => !it.endsWith('.comment'))!;
    expect(problems).toHaveLength(1);
    expect(problems[0].startsWith(`${name}: `)).toBe(true);
  });

  it('keeps a statement without a comment the API refuses', () => {
    const { fields, problems } = mapped({
      ...VALID,
      'statement.CONTACT.PHONE.5': '+1 555 0100',
      'statement.CONTACT.PHONE.5.comment': 'c'.repeat(501)
    });
    expect(fields.statements).toEqual(
      [
        ...VALID_FIELDS.statements,
        { group: 'CONTACT', type: 'PHONE', value: '+1 555 0100', comment: null }
      ].sort(
        (a, b) => a.group.localeCompare(b.group) || a.type.localeCompare(b.type)
      )
    );
    expect(problems).toHaveLength(1);
    expect(problems[0].startsWith('statement.CONTACT.PHONE.5.comment: ')).toBe(
      true
    );
  });

  it('keeps the first 20 NFT accounts, in the order they are written', () => {
    const doc: Record<string, string> = {};
    for (let i = 0; i < 25; i++) {
      doc[`statement.NFT_ACCOUNTS.OPENSEA.${i}`] = `https://opensea.io/u${i}`;
    }
    const { fields, problems } = mapped(doc);
    expect(fields.statements.map((it) => it.value)).toEqual(
      Array.from({ length: 20 }, (_, i) => `https://opensea.io/u${i}`)
    );
    expect(problems).toHaveLength(5);
    expect(problems[0]).toMatch(/^statement\.NFT_ACCOUNTS\.OPENSEA\.20: /);
  });

  it('keeps the first 100 statements, and the bio whatever the count', () => {
    const doc: Record<string, string> = { bio: 'hello' };
    for (let i = 0; i < 120; i++) {
      doc[`statement.CONTACT.DISCORD.${i}`] = `user${i}`;
    }
    const { fields, problems } = mapped(doc);
    const discords = fields.statements.filter((it) => it.type === 'DISCORD');
    expect(discords.map((it) => it.value)).toEqual(
      Array.from({ length: 100 }, (_, i) => `user${i}`)
    );
    expect(fields.statements.filter((it) => it.type === 'BIO')).toEqual([
      { group: 'GENERAL', type: 'BIO', value: 'hello', comment: null }
    ]);
    expect(problems).toHaveLength(20);
  });

  it('gives the same rows and problems for the same document, every time', () => {
    const doc = {
      ...VALID,
      avatar: 'https://example.com/pfp.png',
      banner2: 'red',
      'statement.SOCIAL_MEDIA_ACCOUNT.X.5': 'alice',
      'statement.NFT_ACCOUNTS.OPENSEA.6': 'https://opensea.io/alice#x'
    };
    const first = mapped(doc);
    expect(mapped(doc)).toEqual(first);
    expect(mapped({ ...doc })).toEqual(first);
    expect(first.problems.length).toBeGreaterThan(0);
  });
});

describe('the settings the media checks read', () => {
  it('takes the prod CDN, and only it, when FILE_SERVER_URL is unset', () => {
    const staged = `${STAGING_MEDIA}/pfp/a.webp`;
    expect(avatarRefusal(`${CLOUDFRONT_LINK}/pfp/a.webp`)).toBeNull();
    expect(avatarRefusal(staged)).not.toBeNull();
    const banner = { banner1: `${STAGING_MEDIA}/b.png`, banner2: null };
    expect(checkedBanners(banner, [])).toEqual({
      banner1: null,
      banner2: null
    });
    process.env.FILE_SERVER_URL = STAGING_MEDIA;
    expect(avatarRefusal(staged)).toBeNull();
    expect(avatarRefusal(`${CLOUDFRONT_LINK}/pfp/a.webp`)).toBeNull();
    expect(checkedBanners(banner, [])).toEqual(banner);
  });

  it('takes any ipfs:// avatar form until the strict switch is on, without logging', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    try {
      const forms = [`ipfs://ipfs/${CID_V0}`, `ipfs://${CID_V1}/pfp.png`];
      for (const avatar of forms) {
        expect(mapped({ ...VALID, avatar }).fields.pfp).toBe(avatar);
      }
      process.env.PROFILE_PICTURE_IPFS_URLS_STRICT = 'true';
      for (const avatar of forms) {
        expect(mapped({ ...VALID, avatar }).fields.pfp).toBeNull();
      }
      expect(mapped({ ...VALID, avatar: `ipfs://${CID_V1}` }).fields.pfp).toBe(
        `ipfs://${CID_V1}`
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('is the same for every step of the rebuild check: none inherits or sets one', () => {
    const env = childEnv({
      parent: {
        PATH: '/bin',
        FILE_SERVER_URL: STAGING_MEDIA,
        PROFILE_PICTURE_IPFS_URLS_STRICT: 'true'
      },
      home: '/run',
      db: {
        host: '127.0.0.1',
        port: 3407,
        user: 'rb_1',
        password: 'pw',
        database: 'rebuild'
      },
      jwtSecret: 'secret'
    });
    for (const name of MEDIA_SETTINGS) {
      expect(env[name]).toBeUndefined();
      for (const manifest of AREA_MANIFESTS) {
        expect(Object.keys(manifest.flags)).not.toContain(name);
      }
    }
  });
});

const GROUPS = [
  'GENERAL',
  'CONTACT',
  'SOCIAL_MEDIA_ACCOUNT',
  'NFT_ACCOUNTS',
  'SOCIAL_MEDIA_VERIFICATION_POST',
  'OTHER'
];
const TYPES = [
  'BIO',
  'EMAIL',
  'DISCORD',
  'WEBSITE',
  'X',
  'GITHUB',
  'LINKTREE',
  'OPENSEA',
  'NINFA',
  'LINK',
  'FAX'
];

/** Values of every kind: random text, and text shaped like what passes. */
const anyValue = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.fullUnicodeString({ maxLength: 20 }),
  fc.string({ maxLength: 20 }).map((it) => `https://x.com/${it}`),
  fc.string({ maxLength: 20 }).map((it) => `https://opensea.io/${it}`),
  fc.string({ maxLength: 20 }).map((it) => `${CLOUDFRONT_LINK}/${it}.png`),
  fc.string({ maxLength: 20 }).map((it) => `ipfs://${it}`),
  fc.hexaString({ minLength: 6, maxLength: 6 }).map((it) => `#${it}`),
  fc.constantFrom(`ipfs://${CID_V0}`, 'https://example.org', 'a@b.co')
);

const anyKey = fc.oneof(
  fc.constantFrom('avatar', 'banner1', 'banner2', 'website', 'bio'),
  fc
    .tuple(
      fc.constantFrom(...GROUPS),
      fc.constantFrom(...TYPES),
      fc.nat(3),
      fc.boolean()
    )
    .map(
      ([group, type, n, comment]) =>
        `statement.${group}.${type}.${n}${comment ? '.comment' : ''}`
    )
);

const anyDoc = fc.dictionary(anyKey, anyValue, { maxKeys: 20 });

function named(fields: ProfileDocFields): NamedDocStatement[] {
  return fields.statements.map((it, i) => ({ ...it, name: `kept.${i}` }));
}

describe('profile document checks, over random documents', () => {
  it('give the same answer twice, change no value, and keep only what the API takes', () => {
    fc.assert(
      fc.property(anyDoc, (doc) => {
        const first = mapped(doc);
        expect(mapped(doc)).toEqual(first);
        const { fields } = first;
        expect([null, doc.avatar]).toContain(fields.pfp);
        expect([null, doc.website]).toContain(fields.website);
        expect([null, doc.banner1]).toContain(fields.banner1);
        expect([null, doc.banner2]).toContain(fields.banner2);
        if (fields.pfp !== null) expect(avatarRefusal(fields.pfp)).toBeNull();
        if (fields.website !== null) {
          expect(websiteRefusal(fields.website)).toBeNull();
        }
        const banners = {
          banner1: fields.banner1,
          banner2: fields.banner2
        };
        expect(checkedBanners(banners, [])).toEqual(banners);
        // What is kept passes again as a whole, in the same order.
        const again: string[] = [];
        expect(checkedStatements(named(fields), again)).toEqual(
          fields.statements
        );
        expect(again).toEqual([]);
        const values = new Set(Object.values(doc));
        for (const it of fields.statements) {
          expect(values.has(it.value)).toBe(true);
          if (it.comment !== null) expect(values.has(it.comment)).toBe(true);
        }
      }),
      { numRuns: 300 }
    );
  });

  const handle = fc.stringOf(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789_'.split('')),
    { minLength: 3, maxLength: 15 }
  );
  const hex = fc
    .hexaString({ minLength: 6, maxLength: 6 })
    .map((it) => `#${it}`);
  const validDoc = fc.record({
    avatar: fc.oneof(
      fc.constantFrom(`ipfs://${CID_V0}`, `ipfs://${CID_V1}`),
      handle.map((it) => `${CLOUDFRONT_LINK}/pfp/${it}.webp`)
    ),
    banners: fc.oneof(
      fc.tuple(hex, hex),
      handle.map((it) => [`${CLOUDFRONT_LINK}/b/${it}.png`, null] as const)
    ),
    website: handle.map((it) => `https://${it}.example/`),
    xs: fc.uniqueArray(handle, { maxLength: 5 }),
    emails: fc.uniqueArray(handle, { maxLength: 5 })
  });

  it('keep every value of a document the API takes, as it is', () => {
    fc.assert(
      fc.property(validDoc, ({ avatar, banners, website, xs, emails }) => {
        const doc: Record<string, string> = { avatar, website };
        if (banners[0] !== null) doc.banner1 = banners[0];
        if (banners[1] !== null) doc.banner2 = banners[1];
        xs.forEach((it, i) => {
          doc[`statement.SOCIAL_MEDIA_ACCOUNT.X.${i}`] = `https://x.com/${it}`;
        });
        emails.forEach((it, i) => {
          doc[`statement.CONTACT.EMAIL.${i}`] = `${it}@example.org`;
        });
        const { fields, problems } = mapped(doc);
        expect(problems).toEqual([]);
        expect(fields.pfp).toBe(avatar);
        expect([fields.banner1, fields.banner2]).toEqual([...banners]);
        expect(fields.website).toBe(website);
        expect(fields.statements.map((it) => it.value)).toEqual([
          ...emails.map((it) => `${it}@example.org`),
          ...xs.map((it) => `https://x.com/${it}`)
        ]);
      }),
      { numRuns: 200 }
    );
  });
});
