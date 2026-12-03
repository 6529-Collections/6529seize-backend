import fc from 'fast-check';
import { CLOUDFRONT_LINK } from '@/constants';
import { Logger } from '@/logging';
import { AREA_MANIFESTS } from '@/rebuild/manifests';
import { childEnv } from '@/rebuild/stack/child-env';
import {
  avatarRefusal,
  checkedBanners,
  checkedStatements,
  DocChecks,
  hasScheme,
  httpsLinkOf,
  NamedDocStatement,
  websiteRefusal
} from './profile-doc-checks';
import {
  isImportedProfileDoc,
  ProfileDocFields,
  strictInteger,
  toProfileDocFields
} from './profile-doc';

/** A document someone wrote after the import: SAFETY and FORMAT checks. */
const NEW_EDIT: DocChecks = { imported: false };
/** A document the import wrote: SAFETY checks only. */
const IMPORTED: DocChecks = { imported: true };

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
  statementsKeptIfThere: [],
  bannersRefused: { banner1: null, banner2: null },
  cms: null
};

function mapped(fields: Record<string, string>, checks: DocChecks = NEW_EDIT) {
  const problems: string[] = [];
  return { fields: toProfileDocFields(fields, problems, checks), problems };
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
    ['a relative link', '//example.org/alice'],
    ['a script link', 'javascript:alert(1)'],
    ['a data link', 'data:text/html,hi'],
    ['a mail link', 'mailto:alice@example.org'],
    ['a file link', 'file:///etc/passwd']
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
      'a colour paired with something else',
      { banner1: '#112233', banner2: 'red' },
      ['#112233', null],
      ['banner2']
    ],
    [
      'a script link with a colour',
      { banner1: 'javascript:alert(1)', banner2: '#112233' },
      [null, '#112233'],
      ['banner1']
    ],
    [
      'CSS, not a colour',
      { banner1: 'red;background:url(https://example.com/t.png)' },
      [null, '#112233'],
      ['banner1']
    ],
    [
      'a media host URL with whitespace',
      { banner1: `${CLOUDFRONT_LINK}/a b.png`, banner2: undefined },
      [null, null],
      ['banner1']
    ]
  ])(
    'leaves out the unsafe one of banners of %s',
    (_, patch, [banner1, banner2], named) => {
      const doc: Record<string, string> = { ...VALID };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete doc[key];
        else doc[key] = value;
      }
      const { fields, problems } = mapped(doc);
      const refused = (name: 'banner1' | 'banner2') =>
        named.includes(name) ? doc[name] : null;
      expect(fields).toEqual({
        ...VALID_FIELDS,
        banner1,
        banner2,
        bannersRefused: {
          banner1: refused('banner1'),
          banner2: refused('banner2')
        }
      });
      expect(problems.map((it) => it.split(':')[0])).toEqual(named);
    }
  );

  it.each<[string, Record<string, string | undefined>]>([
    [
      'a media host file of another kind',
      { banner1: `${CLOUDFRONT_LINK}/b.svg`, banner2: undefined }
    ],
    [
      'a colour with no second colour',
      { banner1: '#112233', banner2: undefined }
    ],
    ['a short colour', { banner1: '#fff', banner2: '#0f3a' }],
    [
      'an image with a second banner',
      { banner1: `${CLOUDFRONT_LINK}/b.png`, banner2: '#112233' }
    ],
    [
      'a second banner without a first',
      { banner1: undefined, banner2: '#112233' }
    ],
    [
      'two images',
      { banner1: `${CLOUDFRONT_LINK}/a.png`, banner2: `${CLOUDFRONT_LINK}/b` }
    ]
  ])('keeps safe banners of %s, in any pair, for any document', (_, patch) => {
    const doc: Record<string, string> = { ...VALID };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete doc[key];
      else doc[key] = value;
    }
    for (const checks of [NEW_EDIT, IMPORTED]) {
      const { fields, problems } = mapped(doc, checks);
      expect(problems).toEqual([]);
      expect([fields.banner1, fields.banner2]).toEqual([
        doc.banner1 ?? null,
        doc.banner2 ?? null
      ]);
    }
  });

  it.each<[string, Record<string, string>]>([
    ['a type its group has not', { 'statement.CONTACT.FAX.0': '123' }],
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

  it('keeps a bio of any length its column holds, and counts one over it', () => {
    for (const length of [501, 2000, 16_000]) {
      const tally = { biosTooLong: 0, linksWithHttps: 0 };
      const problems: string[] = [];
      const bio = 'b'.repeat(length);
      const fields = toProfileDocFields(
        { ...VALID, bio, 'statement.GENERAL.BIO.3': bio },
        problems,
        NEW_EDIT,
        tally
      );
      expect(problems).toEqual([]);
      expect(tally.biosTooLong).toBe(0);
      expect(
        fields.statements
          .filter((it) => it.type === 'BIO')
          .map((it) => it.value)
      ).toEqual([bio, bio]);
    }
    const tally = { biosTooLong: 0, linksWithHttps: 0 };
    const problems: string[] = [];
    const fields = toProfileDocFields(
      { ...VALID, bio: 'b'.repeat(16_001) },
      problems,
      NEW_EDIT,
      tally
    );
    expect(tally.biosTooLong).toBe(1);
    expect(problems).toEqual(['bio: 16001 characters, over 16000']);
    expect(fields.statements.some((it) => it.type === 'BIO')).toBe(false);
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

describe('a link-like statement the safety check refuses', () => {
  const X = 'statement.SOCIAL_MEDIA_ACCOUNT.X.5';
  const statementOf = (value: string) => ({
    group: 'SOCIAL_MEDIA_ACCOUNT',
    type: 'X',
    value,
    comment: null
  });
  const xs = (fields: ProfileDocFields) =>
    fields.statements.filter((it) => it.type === 'X').map((it) => it.value);
  const run = (value: string, checks: DocChecks) => {
    const tally = { biosTooLong: 0, linksWithHttps: 0 };
    const problems: string[] = [];
    const fields = toProfileDocFields(
      { ...VALID, [X]: value },
      problems,
      checks,
      tally
    );
    return { fields, problems, tally };
  };
  const AS_TEXT = /\(the import's own value, written as text\)$/;
  const ROW_KEPT =
    /\(6529\.io's own row of the same value kept, if it has one\)$/;

  it.each([
    ['a host and path', 'x.com/alice_2', 'https://x.com/alice_2'],
    ['spaces around it', '  x.com/alice_2 ', 'https://x.com/alice_2'],
    ['a subdomain', 'www.x.com/alice_2', 'https://www.x.com/alice_2']
  ])(
    'writes one whose text is a domain name with no scheme (%s) with https://, named and counted, for any document',
    (_, value, link) => {
      for (const checks of [NEW_EDIT, IMPORTED]) {
        const { fields, problems, tally } = run(value, checks);
        expect(xs(fields)).toEqual(['https://x.com/alice_1', link]);
        expect(fields.statementsKeptIfThere).toEqual([]);
        expect(problems).toEqual([`${X}: written with https://`]);
        expect(tally.linksWithHttps).toBe(1);
      }
    }
  );

  // Text that isn't a domain name, though a URL parser would make it a
  // link to some host once given https://: it stays text.
  const NOT_DOMAIN_NAMES: [string, string][] = [
    ['a handle', '@alice'],
    ['a handle with a dot', '@alice.art'],
    ['a handle on another network', '@user.bsky.social'],
    ['a bare word', 'alice'],
    ['words', 'my site'],
    ['a number', '6529'],
    ['a hex number', '0x1f'],
    ['an IP address', '192.0.2.4/x'],
    ['a host with no dot', 'localhost/alice'],
    ['a domain name with a space', 'x.com /alice']
  ];

  it.each(NOT_DOMAIN_NAMES)(
    "writes the import's own value with no scheme that is no domain name (%s) exactly as given, never with https://",
    (_, value) => {
      const { fields, problems, tally } = run(value, IMPORTED);
      // As 6529.io held it: its site shows it as text, not as a link.
      expect(xs(fields)).toEqual(['https://x.com/alice_1', value]);
      expect(fields.statementsKeptIfThere).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0].startsWith(`${X}: `)).toBe(true);
      expect(problems[0]).toMatch(AS_TEXT);
      expect(tally.linksWithHttps).toBe(0);
    }
  );

  it.each(NOT_DOMAIN_NAMES)(
    "writes no value with no scheme that is no domain name (%s) from a later document, but keeps 6529.io's own row of it",
    (_, value) => {
      const { fields, problems, tally } = run(value, NEW_EDIT);
      expect(xs(fields)).toEqual(['https://x.com/alice_1']);
      expect(fields.statementsKeptIfThere).toEqual([statementOf(value)]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(ROW_KEPT);
      expect(tally.linksWithHttps).toBe(0);
    }
  );

  it.each([
    ['a script link', 'javascript:alert(1)'],
    ['a script link with a tab in its scheme', 'java\tscript:alert(1)'],
    ['a script link with a line break in its scheme', 'java\nscript:alert(1)'],
    ['a script link after a control character', '\u0001javascript:alert(1)'],
    ['a script link after spaces', '   javascript:alert(1)'],
    ['a data link', 'data:text/html,<b>x</b>'],
    ['ftp', 'ftp://x.com/alice'],
    ['mail', 'mailto:alice@example.org'],
    ['an http link the check refuses', 'https://u:p@x.com/alice'],
    ['a host and port, read as a scheme', 'x.com:8080/alice'],
    [
      'an http link after a control character the parser refuses',
      '\u0001http://exa mple'
    ],
    ['an http link with a tab the parser refuses', 'ht\ttp://exa mple.org'],
    ['a script link after a no-break space', '\u00a0javascript:alert(1)'],
    ['a script link after a BOM', '\ufeffjavascript:alert(1)']
  ])(
    'never writes or keeps one the URL parser reads with a scheme (%s), whatever the document',
    (_, value) => {
      for (const checks of [NEW_EDIT, IMPORTED]) {
        const { fields, problems, tally } = run(value, checks);
        expect(xs(fields)).toEqual(['https://x.com/alice_1']);
        expect(fields.statementsKeptIfThere).toEqual([]);
        expect(problems).toHaveLength(1);
        expect(problems[0]).not.toMatch(/kept|written/);
        expect(tally.linksWithHttps).toBe(0);
      }
    }
  );

  it("keeps 6529.io's own row of a value a later document's format checks refuse once given https://, and counts no link", () => {
    // A social account on another site: an http(s) link once given
    // https://, then refused by the X account's own rule.
    const { fields, problems, tally } = run('evil.example/alice', NEW_EDIT);
    expect(xs(fields)).toEqual(['https://x.com/alice_1']);
    expect(fields.statementsKeptIfThere).toEqual([
      statementOf('evil.example/alice')
    ]);
    expect(problems).toHaveLength(2);
    expect(problems[1]).toMatch(
      /refused with https:\/\/ too \(6529\.io's own row of the same value kept, if it has one\)$/
    );
    expect(tally.linksWithHttps).toBe(0);
    // The import's own value gets no FORMAT check: written with https://.
    expect(xs(run('evil.example/alice', IMPORTED).fields)).toEqual([
      'https://x.com/alice_1',
      'https://evil.example/alice'
    ]);
  });

  it('gives a text statement no https://', () => {
    const { fields, problems } = mapped({
      ...VALID,
      'statement.CONTACT.DISCORD.5': 'x.com/alice'
    });
    expect(
      fields.statements.find(
        (it) => it.type === 'DISCORD' && it.value.includes('x.com')
      )?.value
    ).toBe('x.com/alice');
    expect(problems).toEqual([]);
  });
});

describe('hasScheme and httpsLinkOf', () => {
  const x = (value: string) => ({
    group: 'SOCIAL_MEDIA_ACCOUNT',
    type: 'X',
    value,
    comment: null
  });

  it('reads a scheme as the URL parser does', () => {
    for (const value of [
      'javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\r\nscript:alert(1)',
      '\u0000javascript:alert(1)',
      ' https://x.com',
      'x.com:8080',
      // Read with a scheme, though the parser then refuses the rest.
      '\u0001http://exa mple',
      'ht\ttp://exa mple.org',
      // After spaces past ASCII: a no-break space, a BOM, an ideographic one.
      '\u00a0javascript:alert(1)',
      '\ufeffjavascript:alert(1)',
      '\u3000javascript:alert(1)'
    ]) {
      expect(hasScheme(value)).toBe(true);
    }
    for (const value of ['x.com/alice', '@alice', '6529', 'my site', '']) {
      expect(hasScheme(value)).toBe(false);
    }
  });

  it('gives https:// only to text that starts with a domain name', () => {
    expect(httpsLinkOf(x('x.com/alice'))).toBe('https://x.com/alice');
    expect(httpsLinkOf(x('x.com?a=1#b'))).toBe('https://x.com?a=1#b');
    for (const value of [
      '@alice.art',
      '6529',
      '0x1f',
      '192.0.2.4/x',
      'x.com/al ice',
      'x.com/\u200balice',
      '-x.com',
      'x.c',
      'javascript:alert(1)'
    ]) {
      expect(httpsLinkOf(x(value))).toBeNull();
    }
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
      banner2: null,
      refused: banner
    });
    process.env.FILE_SERVER_URL = STAGING_MEDIA;
    expect(avatarRefusal(staged)).toBeNull();
    expect(avatarRefusal(`${CLOUDFRONT_LINK}/pfp/a.webp`)).toBeNull();
    expect(checkedBanners(banner, [])).toEqual({
      ...banner,
      refused: { banner1: null, banner2: null }
    });
  });

  it('takes any ipfs:// avatar form, the strict switch on or off, without logging', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    try {
      const forms = [`ipfs://ipfs/${CID_V0}`, `ipfs://${CID_V1}/pfp.png`];
      for (const avatar of forms) {
        expect(mapped({ ...VALID, avatar }).fields.pfp).toBe(avatar);
      }
      process.env.PROFILE_PICTURE_IPFS_URLS_STRICT = 'true';
      for (const avatar of forms) {
        expect(mapped({ ...VALID, avatar }).fields.pfp).toBe(avatar);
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
  it('give the same answer twice, and write only what the API takes, a link given https:// at most', () => {
    fc.assert(
      fc.property(anyDoc, (doc) => {
        const first = mapped(doc);
        expect(mapped(doc)).toEqual(first);
        const { fields } = first;
        expect([null, doc.avatar]).toContain(fields.pfp);
        expect([null, doc.website]).toContain(fields.website);
        expect([null, doc.banner1]).toContain(fields.banner1);
        expect([null, doc.banner2]).toContain(fields.banner2);
        if (fields.pfp !== null) {
          expect(avatarRefusal(fields.pfp)).toBeNull();
        }
        if (fields.website !== null) {
          expect(websiteRefusal(fields.website)).toBeNull();
        }
        const banners = {
          banner1: fields.banner1,
          banner2: fields.banner2
        };
        expect(checkedBanners(banners, [])).toEqual({
          ...banners,
          refused: { banner1: null, banner2: null }
        });
        // What is written passes again as a whole, in the same order.
        const again: string[] = [];
        expect(checkedStatements(named(fields), again, NEW_EDIT).taken).toEqual(
          fields.statements
        );
        expect(again).toEqual([]);
        // Each value as the document gives it, or given https:// at most.
        const values = new Set(Object.values(doc));
        const withHttps = new Set(
          Object.values(doc).map((it) => `https://${it.trim()}`)
        );
        for (const it of fields.statements) {
          expect(values.has(it.value) || withHttps.has(it.value)).toBe(true);
          if (it.comment !== null) expect(values.has(it.comment)).toBe(true);
        }
        // A value refused but kept if 6529.io has it is one of the document's.
        for (const it of fields.statementsKeptIfThere) {
          expect(values.has(it.value)).toBe(true);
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

describe('documents the import wrote: SAFETY checks only', () => {
  /** 6529.io's stored values that today's FORMAT checks would refuse. */
  const FORMAT_ONLY: Record<string, string> = {
    ...VALID,
    avatar: `ipfs://ipfs/${CID_V0}`,
    banner1: '#fff',
    banner2: `${CLOUDFRONT_LINK}/banners/old.svg`,
    'statement.CONTACT.FAX.0': '+1 555 0100',
    'statement.CONTACT.PHONE.0': '+1 555 0101',
    'statement.CONTACT.PHONE.0.comment': 'c'.repeat(501),
    'statement.GENERAL.BIO.0': 'b'.repeat(501),
    'statement.NFT_ACCOUNTS.SUPER_RARE.0': 'http://superrare.com/alice',
    'statement.NFT_ACCOUNTS.LINK.5': 'https://example.art/b',
    'statement.NFT_ACCOUNTS.LINK.5.comment': 'OpenSea',
    'statement.SOCIAL_MEDIA_ACCOUNT.X.5':
      'https://twitter.com/a_handle_longer_than_15'
  };

  it('keeps every value a FORMAT check alone refuses, as the import wrote it', () => {
    process.env.PROFILE_PICTURE_IPFS_URLS_STRICT = 'true';
    const { fields, problems } = mapped(FORMAT_ONLY, IMPORTED);
    expect(problems).toEqual([]);
    expect(fields.pfp).toBe(FORMAT_ONLY.avatar);
    expect([fields.banner1, fields.banner2]).toEqual([
      '#fff',
      `${CLOUDFRONT_LINK}/banners/old.svg`
    ]);
    const values = fields.statements.map((it) => it.value);
    for (const key of Object.keys(FORMAT_ONLY)) {
      if (key.startsWith('statement.') && !key.endsWith('.comment')) {
        expect(values).toContain(FORMAT_ONLY[key]);
      }
    }
    const phone = fields.statements.find((it) => it.value === '+1 555 0101');
    expect(phone?.comment).toBe('c'.repeat(501));
  });

  it('refuses the statements among them, but the bio, in a document written after the import', () => {
    process.env.PROFILE_PICTURE_IPFS_URLS_STRICT = 'true';
    const { fields, problems } = mapped(FORMAT_ONLY, NEW_EDIT);
    // The avatar and banners get the SAFETY checks only, as any document.
    expect(fields.pfp).toBe(FORMAT_ONLY.avatar);
    expect([fields.banner1, fields.banner2]).toEqual([
      '#fff',
      `${CLOUDFRONT_LINK}/banners/old.svg`
    ]);
    const phone = {
      group: 'CONTACT',
      type: 'PHONE',
      value: '+1 555 0101',
      comment: null
    };
    const bio = {
      group: 'GENERAL',
      type: 'BIO',
      value: 'b'.repeat(501),
      comment: null
    };
    expect(fields.statements).toEqual(
      [...VALID_FIELDS.statements, phone, bio].sort(
        (a, b) => a.group.localeCompare(b.group) || a.type.localeCompare(b.type)
      )
    );
    const byName = (a: string, b: string) => a.localeCompare(b);
    expect(problems.map((it) => it.split(':')[0]).sort(byName)).toEqual(
      [
        'statement.CONTACT.FAX.0',
        'statement.CONTACT.PHONE.0.comment',
        'statement.NFT_ACCOUNTS.LINK.5',
        'statement.NFT_ACCOUNTS.SUPER_RARE.0',
        'statement.SOCIAL_MEDIA_ACCOUNT.X.5'
      ].sort(byName)
    );
  });

  it.each<[string, Record<string, string>, Partial<ProfileDocFields>]>([
    ['a script website', { website: 'javascript:alert(1)' }, { website: null }],
    ['a data website', { website: 'data:text/html,hi' }, { website: null }],
    [
      'a mail website',
      { website: 'mailto:alice@example.org' },
      { website: null }
    ],
    [
      'an avatar on another host',
      { avatar: 'https://example.com/a.png' },
      { pfp: null }
    ],
    [
      'an avatar on a look-alike host',
      { avatar: `${CLOUDFRONT_LINK}.example/pfp.png` },
      { pfp: null }
    ],
    ['a script avatar', { avatar: 'javascript:alert(1)' }, { pfp: null }],
    [
      'a banner on another host',
      { banner1: 'https://example.com/b.png', banner2: '#112233' },
      {
        banner1: null,
        banner2: '#112233',
        bannersRefused: { banner1: 'https://example.com/b.png', banner2: null }
      }
    ],
    [
      'a banner that is CSS, not a colour',
      { banner1: 'red;background:url(https://example.com/t.png)' },
      {
        banner1: null,
        bannersRefused: {
          banner1: 'red;background:url(https://example.com/t.png)',
          banner2: null
        }
      }
    ]
  ])('leaves out %s', (_, patch, expected) => {
    const { fields, problems } = mapped({ ...VALID, ...patch }, IMPORTED);
    expect(fields).toEqual({ ...VALID_FIELDS, ...expected });
    expect(problems).toHaveLength(1);
  });

  it.each([
    ['SOCIAL_MEDIA_ACCOUNT.X', 'javascript:alert(1)'],
    ['SOCIAL_MEDIA_ACCOUNT.LINKTREE', 'data:text/html,hi'],
    ['NFT_ACCOUNTS.OPENSEA', 'javascript:alert(1)'],
    ['NFT_ACCOUNTS.LINK', 'vbscript:msgbox'],
    ['SOCIAL_MEDIA_VERIFICATION_POST.LINK', 'file:///etc/passwd'],
    ['CONTACT.WEBSITE', 'mailto:alice@example.org']
  ])(
    'never writes a %s statement with a scheme other than http(s)',
    (kind, value) => {
      const key = `statement.${kind}.9`;
      const { fields, problems } = mapped({ ...VALID, [key]: value }, IMPORTED);
      expect(fields).toEqual(VALID_FIELDS);
      expect(problems).toHaveLength(1);
      expect(problems[0].startsWith(`${key}: `)).toBe(true);
    }
  );

  it("writes the import's own link-like value that is no link as text", () => {
    const key = 'statement.CONTACT.LINK.9';
    const { fields, problems } = mapped(
      { ...VALID, [key]: 'not a link' },
      IMPORTED
    );
    expect(fields.statements.map((it) => it.value)).toContain('not a link');
    expect(problems).toEqual([
      expect.stringMatching(
        /^statement\.CONTACT\.LINK\.9: .*\(the import's own value, written as text\)$/
      )
    ]);
  });

  it('keeps an http(s) website or link whatever the case of its scheme', () => {
    const doc = {
      ...VALID,
      website: 'Https://Example.org/alice',
      'statement.CONTACT.WEBSITE.0': 'HTTPS://example.org'
    };
    const imported = mapped(doc, IMPORTED);
    expect(imported.problems).toEqual([]);
    expect(imported.fields.website).toBe('Https://Example.org/alice');
    expect(imported.fields.statements.map((it) => it.value)).toContain(
      'HTTPS://example.org'
    );
    // A new edit: the website too; the WEBSITE statement's own value rule
    // (FORMAT, as the API has it) still wants a lower-case scheme.
    const edit = mapped(doc, NEW_EDIT);
    expect(edit.fields.website).toBe('Https://Example.org/alice');
    expect(edit.problems).toEqual([
      expect.stringMatching(/^statement\.CONTACT\.WEBSITE\.0: /)
    ]);
  });

  it('checks a link statement whose type is written in lower case', () => {
    const key = 'statement.CONTACT.website.0';
    const { fields, problems } = mapped(
      { ...VALID, [key]: 'javascript:alert(1)' },
      IMPORTED
    );
    expect(fields).toEqual(VALID_FIELDS);
    expect(problems).toHaveLength(1);
    expect(problems[0].startsWith(`${key}: `)).toBe(true);
  });

  it('keeps text statements whatever their text', () => {
    const { fields, problems } = mapped(
      { ...VALID, 'statement.CONTACT.DISCORD.9': 'javascript:alert(1)' },
      IMPORTED
    );
    expect(problems).toEqual([]);
    expect(fields.statements.map((it) => it.value)).toContain(
      'javascript:alert(1)'
    );
  });

  it('writes every value a new edit writes, and gives the same answer every time', () => {
    fc.assert(
      fc.property(anyDoc, (doc) => {
        const imported = mapped(doc, IMPORTED);
        expect(mapped(doc, IMPORTED)).toEqual(imported);
        const edit = mapped(doc, NEW_EDIT).fields;
        // The avatar, banners and website get the same (SAFETY) checks either way.
        expect([edit.pfp, edit.banner1, edit.banner2, edit.website]).toEqual([
          imported.fields.pfp,
          imported.fields.banner1,
          imported.fields.banner2,
          imported.fields.website
        ]);
        for (const field of ['pfp', 'banner1', 'banner2', 'website'] as const) {
          if (edit[field] !== null) {
            expect(imported.fields[field]).toBe(edit[field]);
          }
        }
        const kept = imported.fields.statements.map((it) => it.value);
        for (const it of edit.statements) expect(kept).toContain(it.value);
        const { pfp, website } = imported.fields;
        if (pfp !== null) expect(avatarRefusal(pfp)).toBeNull();
        if (website !== null) expect(websiteRefusal(website)).toBeNull();
        // Checked again, the same statements, and no problem but the import's
        // own text values named again.
        const again: string[] = [];
        expect(
          checkedStatements(named(imported.fields), again, IMPORTED).taken
        ).toEqual(imported.fields.statements);
        for (const it of again) {
          expect(it).toMatch(/\(the import's own value, written as text\)$/);
        }
      }),
      { numRuns: 300 }
    );
  });
});

describe('strictInteger', () => {
  it('reads a whole height from 0, or its digits, and nothing else', () => {
    expect(strictInteger(0)).toBe(0);
    expect(strictInteger(60)).toBe(60);
    expect(strictInteger('60')).toBe(60);
    for (const value of [
      null,
      undefined,
      '',
      'sixty',
      ' 60',
      '6e1',
      '-1',
      -1,
      60.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1234567890123456'
    ]) {
      expect(strictInteger(value)).toBeNull();
    }
  });
});

describe('isImportedProfileDoc', () => {
  const DONE = 120;
  const at = (version: unknown, updatedHeight: unknown) =>
    ({ profile: { docCid: 'bafy', version, updatedHeight } }) as never;

  it('takes a version 1 written at or below the import done height', () => {
    for (const height of [0, 1, 99, 110, 119, 120]) {
      expect(isImportedProfileDoc(at(1, height), DONE)).toBe(true);
    }
  });

  it('reads no start height: one a gateway leaves out or reports late changes nothing', () => {
    // The import-era document below a (late) start is still the import's.
    expect(isImportedProfileDoc(at(1, 50), DONE)).toBe(true);
  });

  it('takes version 1 as the number or the string "1", nothing looser', () => {
    expect(isImportedProfileDoc(at('1', 110), DONE)).toBe(true);
    for (const version of ['1.0', ' 1 ', '01', 1.5, 2, '2', Number.NaN, null]) {
      expect(isImportedProfileDoc(at(version, 110), DONE)).toBe(false);
    }
  });

  it('takes a height only as a whole number or its digits', () => {
    expect(isImportedProfileDoc(at(1, '110'), DONE)).toBe(true);
    for (const height of [null, '', ' 110', '1e2', -1, 1.5, undefined]) {
      expect(isImportedProfileDoc(at(1, height), DONE)).toBe(false);
    }
  });

  it('takes nothing written after the import, no record, or with no done height', () => {
    expect(isImportedProfileDoc(at(1, 121), DONE)).toBe(false);
    expect(isImportedProfileDoc({ profile: null }, DONE)).toBe(false);
    expect(isImportedProfileDoc(at(1, 110), null)).toBe(false);
  });
});
