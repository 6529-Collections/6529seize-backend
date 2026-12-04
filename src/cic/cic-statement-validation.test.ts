import fc from 'fast-check';
import { CicStatement, CicStatementGroup } from '../entities/ICICStatement';
import { BadRequestException } from '../exceptions';
import {
  MAX_NFT_ACCOUNT_STATEMENTS,
  prepareCicStatementForInsert,
  validateCicStatementLink,
  validateCicStatementValue,
  validateNftAccountStatementConstraints
} from './cic-statement-validation';

const nftStatement = (
  overrides: Partial<CicStatement> = {}
): Omit<CicStatement, 'id' | 'crated_at'> => ({
  profile_id: 'profile-id',
  statement_group: CicStatementGroup.NFT_ACCOUNTS,
  statement_type: 'NINFA',
  statement_comment: null,
  statement_value: 'https://ninfa.io/user/%40artist',
  ...overrides
});

const existingNftStatement = (
  overrides: Partial<CicStatement> = {}
): CicStatement => ({
  id: 'statement-id',
  crated_at: new Date(0),
  ...nftStatement(overrides)
});

describe('CIC statement validation', () => {
  it.each([
    'https://ninfa.io/user/%40artist',
    'https://artist.ninfa.io/browse'
  ])('accepts a secure Ninfa URL at %s', (statementValue) => {
    expect(
      prepareCicStatementForInsert(
        nftStatement({ statement_value: statementValue })
      )
    ).toMatchObject({
      statement_comment: null,
      statement_value: statementValue
    });
  });

  it.each([
    'http://ninfa.io/user/artist',
    'https://ninfa.io.evil.example/user/artist',
    'https://user:secret@ninfa.io/user/artist',
    'javascript:alert(1)'
  ])('rejects an unsafe Ninfa URL at %s', (statementValue) => {
    expect(() =>
      prepareCicStatementForInsert(
        nftStatement({ statement_value: statementValue })
      )
    ).toThrow();
  });

  it('normalizes a custom art link label and URL', () => {
    expect(
      prepareCicStatementForInsert(
        nftStatement({
          statement_type: 'LINK',
          statement_comment: '  AOTM  ',
          statement_value: 'https://EXAMPLE.art'
        })
      )
    ).toMatchObject({
      statement_comment: 'AOTM',
      statement_value: 'https://example.art/'
    });
  });

  it.each([null, '   ', '<b>AOTM</b>', 'Ninfa', 'A\u202eOTM'])(
    'rejects invalid custom art link label %p',
    (statementComment) => {
      expect(() =>
        prepareCicStatementForInsert(
          nftStatement({
            statement_type: 'LINK',
            statement_comment: statementComment,
            statement_value: 'https://example.art/artist'
          })
        )
      ).toThrow();
    }
  );

  it('requires every new NFT account statement to use a secure URL', () => {
    expect(() =>
      prepareCicStatementForInsert(
        nftStatement({
          statement_type: 'FUTURE_PLATFORM',
          statement_value: 'data:text/html,unsafe'
        })
      )
    ).toThrow('NFT account URL must use HTTPS');
  });

  it('rejects normalized duplicate NFT account URLs across statement types', () => {
    const statement = prepareCicStatementForInsert(
      nftStatement({
        statement_type: 'LINK',
        statement_comment: 'AOTM',
        statement_value: 'https://example.art/#portfolio'
      })
    );
    expect(() =>
      validateNftAccountStatementConstraints(statement, [
        existingNftStatement({
          statement_type: 'FUTURE_PLATFORM',
          statement_value: 'https://EXAMPLE.art/'
        })
      ])
    ).toThrow('already on the identity');
  });

  it('rejects NFT account links above the profile limit', () => {
    const existingStatements = Array.from(
      { length: MAX_NFT_ACCOUNT_STATEMENTS },
      (_, index) =>
        existingNftStatement({
          id: `statement-${index}`,
          statement_value: `https://artist-${index}.example/`
        })
    );
    expect(() =>
      validateNftAccountStatementConstraints(
        nftStatement({ statement_value: 'https://new-artist.example/' }),
        existingStatements
      )
    ).toThrow(`at most ${MAX_NFT_ACCOUNT_STATEMENTS}`);
  });

  it('leaves non-NFT statements unchanged', () => {
    const statement = nftStatement({
      statement_group: CicStatementGroup.CONTACT,
      statement_type: 'WEBSITE',
      statement_value: 'http://example.com'
    });
    expect(prepareCicStatementForInsert(statement)).toBe(statement);
  });
});

describe('validateCicStatementValue', () => {
  // The patterns CicService held before the rules moved here, as reference.
  // Composed from their parts, character for character.
  const LOCAL = "[a-z0-9!#$%&'*+/=?^_`{|}~-]";
  const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
  const ORIGINAL_EMAIL = new RegExp(
    `^${LOCAL}+(?:\\.${LOCAL}+)*@(?:${LABEL}\\.)+${LABEL}$`
  );
  const HANDLE = 'a-zA-Z0-9_';
  const ORIGINAL_X = new RegExp(
    `^https:\\/\\/(www\\.)?(x|twitter)\\.com\\/[${HANDLE}]{3,15}$`
  );

  const accepts = (statement_type: string, statement_value: string) => {
    try {
      validateCicStatementValue({
        statement_group:
          statement_type === 'X'
            ? CicStatementGroup.SOCIAL_MEDIA_ACCOUNT
            : CicStatementGroup.CONTACT,
        statement_type,
        statement_value
      });
      return true;
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      return false;
    }
  };

  const emailChars = fc.constantFrom(
    ..."abcz09!#$%&'*+/=?^_`{|}~-.@A \n".split('')
  );
  const emailLike = fc.oneof(
    fc.stringOf(emailChars, { maxLength: 30 }),
    fc
      .tuple(
        fc.stringOf(emailChars, { minLength: 1, maxLength: 12 }),
        fc.stringOf(emailChars, { minLength: 1, maxLength: 12 })
      )
      .map(([local, domain]) => `${local}@${domain}`),
    fc.string({ maxLength: 30 })
  );

  it('takes an email exactly when the original pattern did', () => {
    for (const value of [
      'alice@example.org',
      'a.b+c@sub.example.co',
      'a@b',
      'a@b.c',
      'a@@b.c',
      'a@-b.c',
      'a@b-.c',
      '.a@b.c',
      'a..b@c.d',
      'A@b.c',
      'a@b.c\n',
      ''
    ]) {
      expect(accepts('EMAIL', value)).toBe(ORIGINAL_EMAIL.test(value));
    }
    fc.assert(
      fc.property(emailLike, (value) => {
        expect(accepts('EMAIL', value)).toBe(ORIGINAL_EMAIL.test(value));
      }),
      { numRuns: 2000 }
    );
  });

  it('takes a Substack link only on a substack.com subdomain', () => {
    for (const value of [
      'https://alice.substack.com',
      'https://alice.substack.com/',
      'https://www.alice.substack.com/',
      'https://alice-b.substack.com'
    ]) {
      expect(accepts('SUBSTACK', value)).toBe(true);
    }
    for (const value of [
      'https://evilXsubstack.com',
      'https://substack.com',
      'https://evil.example/.substack.com',
      'https://evil.example/x.substack.com',
      'https://evil.example?.substack.com',
      'https://evil.example#.substack.com',
      'https://evil.example\\.substack.com',
      'https://u@evil.example.substack.com',
      'https://alice.substack.com.evil.example',
      'https://alice.substack.com/p/post',
      'http://alice.substack.com'
    ]) {
      expect(accepts('SUBSTACK', value)).toBe(false);
    }
  });

  it('takes an X link exactly when the original pattern did', () => {
    const handle = fc.stringOf(fc.constantFrom(...'aZ09_-é. '.split('')), {
      maxLength: 17
    });
    fc.assert(
      fc.property(
        fc.constantFrom(
          'https://x.com/',
          'https://www.twitter.com/',
          'http://x.com/'
        ),
        handle,
        (prefix, name) => {
          const value = prefix + name;
          expect(accepts('X', value)).toBe(ORIGINAL_X.test(value));
        }
      ),
      { numRuns: 1000 }
    );
  });
});

describe('validateCicStatementLink', () => {
  const LINKS: [CicStatementGroup, string][] = [
    [CicStatementGroup.SOCIAL_MEDIA_ACCOUNT, 'X'],
    [CicStatementGroup.SOCIAL_MEDIA_ACCOUNT, 'LINKTREE'],
    [CicStatementGroup.NFT_ACCOUNTS, 'OPENSEA'],
    [CicStatementGroup.NFT_ACCOUNTS, 'LINK'],
    [CicStatementGroup.SOCIAL_MEDIA_VERIFICATION_POST, 'LINK'],
    [CicStatementGroup.CONTACT, 'WEBSITE'],
    [CicStatementGroup.CONTACT, 'LINK']
  ];
  const check =
    (
      statement_group: CicStatementGroup,
      statement_type: string,
      statement_value: string
    ) =>
    () =>
      validateCicStatementLink({
        statement_group,
        statement_type,
        statement_value
      });

  it.each(LINKS)('takes an http or https %s %s link', (group, type) => {
    for (const value of [
      'https://example.org/a',
      'http://example.org',
      'HTTPS://example.org',
      'Https://example.org/a',
      'hTtP://example.org'
    ]) {
      expect(check(group, type, value)).not.toThrow();
    }
  });

  it.each(LINKS)('refuses any other scheme as a %s %s', (group, type) => {
    for (const value of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,hi',
      'DATA:text/html,hi',
      'mailto:alice@example.org',
      'vbscript:msgbox',
      'httpsx://example.org',
      'file:///etc/passwd',
      'https://user:pass@example.org',
      'not a link'
    ]) {
      expect(check(group, type, value)).toThrow(BadRequestException);
    }
  });

  it('reads WEBSITE and LINK types in any case', () => {
    for (const type of ['website', 'Website', 'link', 'Link']) {
      expect(
        check(CicStatementGroup.CONTACT, type, 'javascript:alert(1)')
      ).toThrow(BadRequestException);
      expect(
        check(CicStatementGroup.CONTACT, type, 'https://example.org')
      ).not.toThrow();
    }
  });

  it('leaves text statements to their own rules', () => {
    for (const [group, type] of [
      [CicStatementGroup.CONTACT, 'DISCORD'],
      [CicStatementGroup.CONTACT, 'EMAIL'],
      [CicStatementGroup.GENERAL, 'BIO']
    ] as const) {
      expect(check(group, type, 'javascript:alert(1)')).not.toThrow();
    }
  });
});
