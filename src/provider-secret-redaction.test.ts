import fc from 'fast-check';
import { FetchRequest, JsonRpcProvider } from 'ethers';
import {
  REDACTED,
  redactErrorInPlace,
  redactProviderSecrets,
  redactQueryString,
  reloadProviderSecrets
} from '@/provider-secret-redaction';

const ENV_NAMES = [
  'ALCHEMY_API_KEY',
  'OPENSEA_API_KEY',
  'RAPID_API_KEY',
  'OPEN_AI_API_KEY',
  'FINDIP_API_TOKEN',
  'ETHEREUM_RPC_URL',
  'ETHEREUM_GOERLI_RPC_URL',
  'ETHEREUM_SEPOLIA_RPC_URL',
  'NFT_INDEXER_RPC'
];
const ADDRESS = '0x33fd426905f149f8376e227d0c9d3340aad17af1';

const key = fc.stringMatching(/^[A-Za-z0-9_-]{16,48}$/);
const printable = fc.string({ maxLength: 80 });
/** Ordinary log text: no URL scheme separator, so nothing URL-shaped. */
const plainText = printable.filter((text) => !text.includes(':'));
const mixedText = fc
  .array(
    fc.oneof(
      printable,
      key,
      key.map((it) => `https://eth-mainnet.g.alchemy.com/v2/${it}/getNFTs`),
      key.map((it) => `https:\\/\\/eth-mainnet.g.alchemy.com\\/v2\\/${it}`),
      key.map((it) => `urlwss://mainnet.infura.io/ws/v3/${it}`),
      key.map((it) => `wss://user:${it}@rpc.example.test/ws`),
      key.map((it) => `https://api.example.test/x?apikey=${it}&chain=1`),
      fc.constant(`https://api.6529.io/x?token=${ADDRESS}`),
      fc.constant(REDACTED)
    ),
    { maxLength: 6 }
  )
  .map((parts) => parts.join(' '));

function setEnv(values: Record<string, string>): void {
  Object.assign(process.env, values);
  reloadProviderSecrets();
}

async function ethersHttpError(url: string): Promise<Error> {
  const request = new FetchRequest(url);
  request.retryFunc = async () => false;
  request.getUrlFunc = async () => ({
    statusCode: 401,
    statusMessage: 'Unauthorized',
    headers: {},
    body: new Uint8Array()
  });
  const provider = new JsonRpcProvider(request, 1, { staticNetwork: true });
  try {
    return await provider
      .send('eth_blockNumber', [])
      .then(() => {
        throw new Error('expected the RPC request to fail');
      })
      .catch((e: Error) => e);
  } finally {
    provider.destroy();
  }
}

describe('redactProviderSecrets', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    reloadProviderSecrets();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    reloadProviderSecrets();
  });

  it('removes configured provider keys wherever they appear', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          'ALCHEMY_API_KEY',
          'OPENSEA_API_KEY',
          'RAPID_API_KEY',
          'OPEN_AI_API_KEY',
          'FINDIP_API_TOKEN'
        ),
        key,
        printable,
        printable,
        (name, secret, before, after) => {
          setEnv({ [name]: secret });
          const output = redactProviderSecrets(
            `${before}${secret}${after} http://127.0.0.1:8545/v2/${secret}`
          );
          expect(output).not.toContain(secret);
          delete process.env[name];
        }
      )
    );
  });

  it('removes credentials embedded in configured RPC URLs', () => {
    fc.assert(
      fc.property(key, key, key, key, (user, password, pathKey, queryKey) => {
        setEnv({
          ETHEREUM_RPC_URL: `https://${user}:${password}@rpc.example.test/eth/${pathKey}?token=${queryKey}`,
          NFT_INDEXER_RPC: `https://indexer.example.test/${pathKey}`
        });
        const output = redactProviderSecrets(
          `failed: ${user} ${password} ${pathKey} ${queryKey} ${encodeURIComponent(password)}`
        );
        for (const secret of [user, password, pathKey, queryKey]) {
          expect(output).not.toContain(secret);
        }
      })
    );
  });

  it('removes provider keys from URLs it was not configured with', () => {
    fc.assert(
      fc.property(key, (secret) => {
        const urls = [
          `https://eth-mainnet.g.alchemy.com/v2/${secret}`,
          `https://base-mainnet.g.alchemy.com/nft/v3/${secret}/getNFTsForOwner?owner=0x1`,
          `https://api.g.alchemy.com/prices/v1/${secret}/tokens/by-symbol?symbols=ETH`,
          `https://eth-mainnet.g.alchemy.com//v2/${secret}`,
          `https://eth-mainnet.g.alchemy.com./v2/${secret}`,
          `HTTPS://ETH-MAINNET.G.ALCHEMY.COM/V2/${secret}`,
          `https://mainnet.infura.io/v3/${secret}`,
          `wss://mainnet.infura.io/ws/v3/${secret}`,
          `urlhttps://eth-mainnet.g.alchemy.com/v2/${secret}`,
          `https:\\/\\/eth-mainnet.g.alchemy.com\\/v2\\/${secret}`,
          `https://name:${secret}@rpc.example.test/`,
          `https://${secret}@rpc.example.test/`,
          `https://rpc.example.test/?apikey=${secret}`,
          `https://rpc.example.test/?chain=1&api_key=${secret}`,
          `https://rpc.example.test/?access_token=${secret}`
        ];
        for (const url of urls) {
          const output = redactProviderSecrets(
            `info={ "requestUrl": "${url}" }`
          );
          expect(output).not.toContain(secret);
          expect(output).toContain(REDACTED);
        }
      })
    );
  });

  it('keeps the non-secret parts of provider URLs', () => {
    expect(
      redactProviderSecrets(
        'POST https://eth-mainnet.g.alchemy.com/nft/v3/abc123/getNFTs?owner=0x1&apiKey=abc (status=401)'
      )
    ).toBe(
      `POST https://eth-mainnet.g.alchemy.com/nft/v3/${REDACTED}/getNFTs?owner=0x1&apiKey=${REDACTED} (status=401)`
    );
    expect(
      redactProviderSecrets('connect to wss://u:p@[::1]:8545/ws failed')
    ).toBe(`connect to wss://${REDACTED}@[::1]:8545/ws failed`);
    expect(
      redactProviderSecrets(
        '{"url":"https:\\/\\/eth-mainnet.g.alchemy.com\\/v2\\/abc123\\/x"}'
      )
    ).toBe(
      `{"url":"https:\\/\\/eth-mainnet.g.alchemy.com\\/v2\\/${REDACTED}\\/x"}`
    );
  });

  it('keeps the slashes of JSON-escaped URLs as they were', () => {
    // User info redaction changes the authority only; every `\/` stays.
    expect(redactProviderSecrets('"https:\\/\\/u:p@host\\/path\\/x"')).toBe(
      `"https:\\/\\/${REDACTED}@host\\/path\\/x"`
    );
    // An unescaped `/` ends an escaped URL and is left as it is.
    expect(redactProviderSecrets('https:\\/\\/u:p@host/path\\/x')).toBe(
      `https:\\/\\/${REDACTED}@host/path\\/x`
    );
    expect(
      redactProviderSecrets('https:\\/\\/x.alchemy.com\\/\\/v2\\/abc?key=a\\/b')
    ).toBe(`https:\\/\\/x.alchemy.com\\/\\/v2\\/${REDACTED}?key=${REDACTED}`);
  });

  it('redacts a JSON-escaped URL exactly like its plain form', () => {
    const segment = fc.oneof(
      fc.constantFrom('v2', 'v3', 'nft', 'ws', 'prices', 'v1', 'getNFTs', ''),
      key
    );
    const plainUrl = fc
      .tuple(
        fc.constantFrom('https', 'http', 'wss'),
        fc.option(key, { nil: undefined }),
        fc.constantFrom(
          'eth-mainnet.g.alchemy.com',
          'mainnet.infura.io',
          'api.6529.io',
          'rpc.example.test:8545'
        ),
        fc.array(segment, { maxLength: 5 }),
        fc.option(fc.tuple(fc.constantFrom('apikey', 'token', 'chain'), key), {
          nil: undefined
        })
      )
      .map(([scheme, user, host, path, query]) => {
        const auth = user ? `${user}:${user}@` : '';
        const tail = query ? `?${query[0]}=${query[1]}&limit=20` : '';
        return `${scheme}://${auth}${host}/${path.join('/')}${tail}`;
      });
    const escape = (text: string) => text.split('/').join('\\/');
    fc.assert(
      fc.property(plainUrl, (url) => {
        expect(redactProviderSecrets(`"${escape(url)}"`)).toBe(
          `"${escape(redactProviderSecrets(url))}"`
        );
      })
    );
  });

  it('keeps public addresses in query strings but not other token values', () => {
    const url = `https://api.6529.io/api/nfts?token=${ADDRESS}&key=${ADDRESS.toUpperCase()}`;
    expect(redactProviderSecrets(url)).toBe(url);
    const hash = `0x${'ab'.repeat(32)}`;
    expect(
      redactProviderSecrets(`https://api.example.test/?token=${hash}`)
    ).toBe(`https://api.example.test/?token=${REDACTED}`);
  });

  it('redacts bare query strings', () => {
    expect(redactQueryString('apikey=abc&chain=1')).toBe(
      `apikey=${REDACTED}&chain=1`
    );
    expect(redactQueryString('?chain=1&token=abc')).toBe(
      `?chain=1&token=${REDACTED}`
    );
    for (const query of ['', 'chain=1&limit=20', `token=${ADDRESS}`]) {
      expect(redactQueryString(query)).toBe(query);
    }
  });

  it('leaves text without provider secrets unchanged', () => {
    fc.assert(
      fc.property(key, plainText, (secret, text) => {
        fc.pre(!text.includes(secret));
        setEnv({
          ALCHEMY_API_KEY: secret,
          ETHEREUM_RPC_URL: 'https://rpc1.6529.io'
        });
        expect(redactProviderSecrets(text)).toBe(text);
      })
    );
    for (const url of [
      'https://api.6529.io/api/drops?wave_id=1&limit=20',
      'https://rpc1.6529.io',
      'https://api.opensea.io/api/v2/collection/the-memes-by-6529',
      'https://arweave.net/abcdefghijklmnopqrstuvwxyz0123456789',
      'http://127.0.0.1:8545/',
      'https:\\/\\/api.6529.io\\/api\\/drops'
    ]) {
      expect(redactProviderSecrets(`GET ${url} failed`)).toBe(
        `GET ${url} failed`
      );
    }
  });

  it('ignores short or unusable configured values', () => {
    setEnv({
      ALCHEMY_API_KEY: 'test',
      ETHEREUM_RPC_URL: 'not a url',
      NFT_INDEXER_RPC: 'https://rpc.example.test/eth/mainnet'
    });
    const text = 'test eth mainnet not a url';
    expect(redactProviderSecrets(text)).toBe(text);
    expect(redactProviderSecrets('')).toBe('');
  });

  it('reuses one environment read for a second, but not before keys load', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = 'FirstProviderKey0123456789abcdef';
    const second = 'SecondProviderKey0123456789abcde';
    // Nothing configured yet: a key set later is used on the next call.
    expect(redactProviderSecrets(first)).toBe(first);
    process.env.ALCHEMY_API_KEY = first;
    expect(redactProviderSecrets(first)).toBe(REDACTED);
    process.env.ALCHEMY_API_KEY = second;
    expect(redactProviderSecrets(second)).toBe(second);
    now.mockReturnValue(1_001_000);
    expect(redactProviderSecrets(second)).toBe(REDACTED);
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(key, mixedText, (secret, text) => {
        setEnv({ ALCHEMY_API_KEY: secret });
        const once = redactProviderSecrets(text);
        expect(redactProviderSecrets(once)).toBe(once);
      })
    );
  });

  it.each([
    ['a://' + '"'.repeat(100_000)],
    ['https://a://' + '"'.repeat(100_000)],
    ['https://' + 'a'.repeat(100_000)],
    ['https://' + '@'.repeat(100_000)],
    ['https://a' + ':'.repeat(100_000) + '@b'],
    ['https://' + '.'.repeat(100_000) + 'alchemy.com/v2/k'],
    ['https://' + 'a.'.repeat(50_000) + '/v2/k'],
    ['https://x.alchemy.com' + '/'.repeat(100_000) + 'v2/k'],
    ['https://x.alchemy.com/' + 'nft/'.repeat(25_000)],
    ['https://x.alchemy.com/v2/' + '1'.repeat(100_000) + '"'],
    ['https://x.infura.io/v' + '1'.repeat(100_000)],
    ['https:' + '\\/'.repeat(100_000)],
    ['https:\\/\\/' + 'a\\'.repeat(50_000)],
    ['https://a/' + '?key='.repeat(20_000)],
    ['https://a/' + '&api_key=&'.repeat(10_000)],
    ['https://a/?token=0x' + 'a'.repeat(100_000)],
    ['https://'.repeat(12_500)],
    ['urlhttps'.repeat(12_500)],
    ['http' + ':'.repeat(100_000)]
  ])('redacts adversarial input in linear time (%#)', (input) => {
    setEnv({
      ALCHEMY_API_KEY: 'a'.repeat(31) + 'b',
      ETHEREUM_RPC_URL: `https://rpc.example.test/${'a'.repeat(40)}`
    });
    const started = Date.now();
    redactProviderSecrets(input);
    redactProviderSecrets(input.repeat(2));
    redactQueryString(input);
    // A quadratic pass over 100k+ characters takes seconds, not milliseconds.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('removes the key from ethers RPC error messages and stacks', async () => {
    const secret = 'PlantedProviderKey0123456789abcd';
    setEnv({ ALCHEMY_API_KEY: secret });
    const error = await ethersHttpError(
      `https://eth-mainnet.g.alchemy.com/v2/${secret}`
    );
    expect(error.message).toContain(secret);
    expect(redactProviderSecrets(error.message)).not.toContain(secret);
    expect(redactProviderSecrets(error.stack ?? '')).not.toContain(secret);
    delete process.env.ALCHEMY_API_KEY;
    reloadProviderSecrets();
    expect(redactProviderSecrets(error.message)).not.toContain(secret);
  });
});

describe('redactErrorInPlace', () => {
  const secret = 'PlantedThrownKey0123456789abcdef';
  const url = `https://eth-mainnet.g.alchemy.com/v2/${secret}`;

  it('cleans a thrown ethers error as the Lambda runtime would log it', async () => {
    const error = await ethersHttpError(url);
    const info = (error as Error & { info: { requestUrl: string } }).info;
    expect(JSON.stringify(error)).toContain(secret);

    expect(redactErrorInPlace(error)).toBe(error);
    const logged = JSON.stringify({
      ...error,
      errorType: error.name,
      errorMessage: error.message,
      stack: error.stack
    });
    expect(logged).not.toContain(secret);
    expect(logged).toContain(`/v2/${REDACTED}`);
    expect(String(error)).not.toContain(secret);
    // The nested info object is replaced with a copy, not mutated.
    expect(info.requestUrl).toBe(url);
  });

  it('follows causes and aggregated errors, including cycles', () => {
    // Runtime AggregateError and ES2022 `cause` (own, non-enumerable).
    const { AggregateError: Aggregate } = globalThis as unknown as {
      AggregateError: new (
        errors: unknown[],
        message: string
      ) => Error & { errors: unknown[] };
    };
    const withCause = (error: Error, cause: unknown) =>
      Object.defineProperty(error, 'cause', {
        value: cause,
        enumerable: false,
        writable: true,
        configurable: true
      });
    const root = new Error(`root ${url}`);
    const wrapper = withCause(new Error('wrapper'), root);
    const aggregate = new Aggregate([wrapper, `text ${url}`], 'many');
    withCause(root, aggregate);
    redactErrorInPlace(aggregate);
    expect(root.message).toBe(
      `root https://eth-mainnet.g.alchemy.com/v2/${REDACTED}`
    );
    expect(root.stack).not.toContain(secret);
    expect(aggregate.errors[1]).not.toContain(secret);
  });

  it('handles thrown strings, plain objects, primitives and read-only fields', () => {
    expect(redactErrorInPlace(`failed ${url}`)).not.toContain(secret);
    const thrown = { message: `failed ${url}`, detail: { url } };
    expect(redactErrorInPlace(thrown)).toBe(thrown);
    expect(JSON.stringify(thrown)).not.toContain(secret);
    for (const value of [undefined, null, 42, true]) {
      expect(redactErrorInPlace(value)).toBe(value);
    }
    const frozen = Object.freeze(new Error(`frozen ${url}`));
    expect(() => redactErrorInPlace(frozen)).not.toThrow();
    const readOnly = new Error('read only');
    Object.defineProperty(readOnly, 'detail', {
      value: url,
      enumerable: true,
      writable: false,
      configurable: true
    });
    Object.defineProperty(readOnly, 'broken', {
      enumerable: true,
      get: () => {
        throw new Error('getter failed');
      }
    });
    redactErrorInPlace(readOnly);
    expect((readOnly as Error & { detail: string }).detail).not.toContain(
      secret
    );
  });
});
