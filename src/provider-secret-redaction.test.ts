import fc from 'fast-check';
import { FetchRequest, JsonRpcProvider } from 'ethers';
import { REDACTED, redactProviderSecrets } from '@/provider-secret-redaction';

const ENV_NAMES = [
  'ALCHEMY_API_KEY',
  'ETHEREUM_RPC_URL',
  'ETHEREUM_GOERLI_RPC_URL',
  'ETHEREUM_SEPOLIA_RPC_URL',
  'NFT_INDEXER_RPC'
];

const key = fc.stringMatching(/^[A-Za-z0-9_-]{16,48}$/);
const printable = fc.string({ maxLength: 80 });
/** Ordinary log text: no URL scheme separator, so nothing URL-shaped. */
const plainText = printable.filter((text) => !text.includes('://'));
const mixedText = fc
  .array(
    fc.oneof(
      printable,
      key,
      key.map((it) => `https://eth-mainnet.g.alchemy.com/v2/${it}/getNFTs`),
      key.map((it) => `https://mainnet.infura.io/v3/${it}`),
      key.map((it) => `wss://user:${it}@rpc.example.test/ws`),
      key.map((it) => `https://api.example.test/x?apikey=${it}&chain=1`),
      fc.constant(REDACTED)
    ),
    { maxLength: 6 }
  )
  .map((parts) => parts.join(' '));

describe('redactProviderSecrets', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('removes the configured Alchemy key wherever it appears', () => {
    fc.assert(
      fc.property(key, printable, printable, (secret, before, after) => {
        process.env.ALCHEMY_API_KEY = secret;
        const output = redactProviderSecrets(
          `${before}${secret}${after} http://127.0.0.1:8545/v2/${secret}`
        );
        expect(output).not.toContain(secret);
      })
    );
  });

  it('removes credentials embedded in configured RPC URLs', () => {
    fc.assert(
      fc.property(key, key, key, key, (user, password, pathKey, queryKey) => {
        process.env.ETHEREUM_RPC_URL = `https://${user}:${password}@rpc.example.test/eth/${pathKey}?token=${queryKey}`;
        process.env.NFT_INDEXER_RPC = `https://indexer.example.test/${pathKey}`;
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
          `https://mainnet.infura.io/v3/${secret}`,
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
  });

  it('leaves text without provider secrets unchanged', () => {
    fc.assert(
      fc.property(key, plainText, (secret, text) => {
        fc.pre(!text.includes(secret));
        process.env.ALCHEMY_API_KEY = secret;
        process.env.ETHEREUM_RPC_URL = 'https://rpc1.6529.io';
        expect(redactProviderSecrets(text)).toBe(text);
      })
    );
    for (const url of [
      'https://api.6529.io/api/drops?wave_id=1&limit=20',
      'https://rpc1.6529.io',
      'https://api.opensea.io/api/v2/collection/the-memes-by-6529',
      'https://arweave.net/abcdefghijklmnopqrstuvwxyz0123456789',
      'http://127.0.0.1:8545/'
    ]) {
      expect(redactProviderSecrets(`GET ${url} failed`)).toBe(
        `GET ${url} failed`
      );
    }
  });

  it('ignores short or unusable configured values', () => {
    process.env.ALCHEMY_API_KEY = 'test';
    process.env.ETHEREUM_RPC_URL = 'not a url';
    process.env.NFT_INDEXER_RPC = 'https://rpc.example.test/eth/mainnet';
    const text = 'test eth mainnet not a url';
    expect(redactProviderSecrets(text)).toBe(text);
    expect(redactProviderSecrets('')).toBe('');
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(key, mixedText, (secret, text) => {
        process.env.ALCHEMY_API_KEY = secret;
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
    ['https://x.alchemy.com/v2/' + '1'.repeat(100_000) + '"'],
    ['https://x.infura.io/v' + '1'.repeat(100_000)],
    ['https://a/' + '?key='.repeat(20_000)],
    ['https://a/' + '&api_key=&'.repeat(10_000)],
    ['https://'.repeat(12_500)],
    ['http' + ':'.repeat(100_000)]
  ])('redacts adversarial input in linear time (%#)', (input) => {
    process.env.ALCHEMY_API_KEY = 'a'.repeat(31) + 'b';
    process.env.ETHEREUM_RPC_URL = `https://rpc.example.test/${'a'.repeat(40)}`;
    const started = Date.now();
    redactProviderSecrets(input);
    redactProviderSecrets(input.repeat(2));
    // A quadratic pass over 100k+ characters takes seconds, not milliseconds.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('removes the key from ethers RPC error messages and stacks', async () => {
    const secret = 'PlantedProviderKey0123456789abcd';
    process.env.ALCHEMY_API_KEY = secret;
    const request = new FetchRequest(
      `https://eth-mainnet.g.alchemy.com/v2/${secret}`
    );
    request.retryFunc = async () => false;
    request.getUrlFunc = async () => ({
      statusCode: 401,
      statusMessage: 'Unauthorized',
      headers: {},
      body: new Uint8Array()
    });
    const provider = new JsonRpcProvider(request, 1, { staticNetwork: true });
    try {
      const error: Error = await provider
        .send('eth_blockNumber', [])
        .then(() => {
          throw new Error('expected the RPC request to fail');
        })
        .catch((e: Error) => e);
      expect(error.message).toContain(secret);
      expect(redactProviderSecrets(error.message)).not.toContain(secret);
      expect(redactProviderSecrets(error.stack ?? '')).not.toContain(secret);
      delete process.env.ALCHEMY_API_KEY;
      expect(redactProviderSecrets(error.message)).not.toContain(secret);
    } finally {
      provider.destroy();
    }
  });
});
