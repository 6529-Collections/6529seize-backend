import { createHash } from 'node:crypto';
import {
  bytesMatchCid,
  ChainGatewayClient,
  ChainGatewayConfig,
  chainGatewayConfigFromEnv,
  ChainGatewayError,
  cidHex,
  cidPath,
  LruCache,
  rawCidHexOf
} from './chain-gateway.client';

const BASE = 'https://gateway.test';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

type Reply =
  | {
      status: number;
      json?: unknown;
      bytes?: Buffer;
      headers?: Record<string, string>;
    }
  | Error;

function stamp(height: number, at: 'finalized' | 'head' = 'finalized') {
  return {
    at,
    height,
    root: '0x' + '11'.repeat(32),
    slot: height + 10,
    time: 1_764_000_000_000 + height,
    finalizedHeight: height,
    headHeight: height + 3,
    network: '0x' + '22'.repeat(32)
  };
}

function status(finalized: number) {
  return {
    status: 200,
    json: {
      read: stamp(finalized, 'head'),
      data: {
        api: '1',
        node: 'rc',
        ready: true,
        head: stamp(finalized + 3, 'head'),
        finalized: stamp(finalized),
        pinnable: { from: finalized - 63, to: finalized },
        ruleVersion: 6
      },
      next: null
    }
  };
}

function setup(
  route: (call: Call) => Reply,
  config: Partial<ChainGatewayConfig> = {}
) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let now = 1_000_000;
  const fetchImpl = async (
    url: string,
    init: {
      method: string;
      headers: Record<string, string>;
      body?: string | Uint8Array;
    }
  ) => {
    const call = {
      method: init.method,
      url,
      headers: init.headers,
      body: init.body
    };
    calls.push(call);
    const reply = route(call);
    if (reply instanceof Error) {
      throw reply;
    }
    const text = reply.json === undefined ? '' : JSON.stringify(reply.json);
    return {
      status: reply.status,
      headers: {
        get: (name: string) => reply.headers?.[name.toLowerCase()] ?? null
      },
      text: async () => text,
      arrayBuffer: async () => {
        const bytes = reply.bytes ?? Buffer.from(text);
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ) as ArrayBuffer;
      }
    };
  };
  const client = new ChainGatewayClient(() => ({
    baseUrl: BASE,
    serviceKey: 'service-key',
    timeoutMs: 1_000,
    retries: 2,
    headTtlMs: 2_000,
    cacheEntries: 100,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => now,
    ...config
  }));
  return {
    client,
    calls,
    sleeps,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

const path = (call: Call) => new URL(call.url).pathname;
const OTHER_NETWORK = '0x' + '99'.repeat(32);
const PA = '0x' + 'ab'.repeat(32);
const P01 = '0x' + '01'.repeat(32);
const P02 = '0x' + '02'.repeat(32);
const P03 = '0x' + '03'.repeat(32);
const TX = '0x' + 'aa'.repeat(32);
const WALLET1 = '0x' + '01'.repeat(20);
const JOINER = '0x' + '02'.repeat(20);
const ZERO_PRINCIPAL = '0x' + '0'.repeat(64);

/** A draft as the node answers an IDENTITY_JOIN of PA signed by WALLET1. */
function joinDraft(over: Record<string, unknown> = {}) {
  return {
    txId: '0x' + 'cd'.repeat(32),
    opType: 0x010f,
    opName: 'IDENTITY_JOIN',
    envelope: { networkId: stamp(1).network, header: { principal: PA } },
    typedData: { domain: { salt: stamp(1).network } },
    signatures: [
      { role: 0, keyType: 1, signer: WALLET1 },
      { role: 4, keyType: 1, signer: JOINER }
    ],
    fee: { maxWork: '500000' },
    ...over
  };
}

const JOIN_REQUEST = {
  opType: 'IDENTITY_JOIN',
  principal: PA,
  signer: WALLET1,
  body: { wallet: JOINER }
};

/** A route that answers the status at `finalized`, and `rest` otherwise. */
function withStatus(rest: (call: Call) => Reply, finalized = 1000) {
  return (call: Call): Reply =>
    path(call) === '/v1/status' ? status(finalized) : rest(call);
}

function withoutNetwork<T extends { network?: string }>(value: T): T {
  const copy = { ...value };
  delete copy.network;
  return copy;
}

/** IDENTITY as the identity of the principal a route asked for. */
function echo(call: Call) {
  const asked = decodeURIComponent(path(call).split('/')[3] ?? '');
  return {
    ...IDENTITY,
    principalId: asked.startsWith('0x') ? asked : IDENTITY.principalId
  };
}

const reads = (calls: Call[]) => calls.filter((c) => path(c) !== '/v1/status');

/** A feed block as the node writes it. */
function feedBlock(height: number, complete = true, recordsFrom = 0) {
  return {
    height,
    slot: 0,
    root: '0x',
    time: 1,
    complete,
    recordsFrom,
    records: []
  };
}
const param = (call: Call, name: string) =>
  new URL(call.url).searchParams.get(name);

const IDENTITY = {
  principalId: '0x' + 'ab'.repeat(32),
  handle: 'alice',
  wallets: ['0x' + '01'.repeat(20)]
};

describe('ChainGatewayClient reads', () => {
  it('pins a read to the finalized height and caches it by height', async () => {
    let finalized = 1200;
    const { client, calls, advance } = setup((call) => {
      if (path(call) === '/v1/status') return status(finalized);
      return {
        status: 200,
        json: {
          read: stamp(Number(param(call, 'height'))),
          data: IDENTITY,
          next: null
        }
      };
    });
    expect(await client.getIdentityByHandle('Alice')).toEqual(IDENTITY);
    expect(await client.getIdentityByHandle('alice')).toEqual(IDENTITY);
    const reads = calls.filter((c) => path(c) !== '/v1/status');
    expect(reads).toHaveLength(1);
    expect(path(reads[0])).toBe('/v1/identities/by-handle/alice');
    expect(param(reads[0], 'height')).toBe('1200');
    expect(reads[0].headers.authorization).toBe('Bearer service-key');
    expect(calls.filter((c) => path(c) === '/v1/status')).toHaveLength(1);

    // The head is cached for headTtlMs, then the new height reads again.
    finalized = 1201;
    advance(2_500);
    await client.getIdentityByHandle('alice');
    const later = calls.filter((c) => path(c) !== '/v1/status');
    expect(later).toHaveLength(2);
    expect(param(later[1], 'height')).toBe('1201');
  });

  it("reads the chain's network id with the head", async () => {
    const { client } = setup(() => status(1200));
    expect((await client.getHead()).network).toBe('0x' + '22'.repeat(32));
  });

  it('drops cached answers when the network changes (a relaunch)', async () => {
    let network = '0x' + '22'.repeat(32);
    let handle = 'old-chain';
    const { client, calls, advance } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(1200);
        answer.json.data.finalized = { ...answer.json.data.finalized, network };
        return answer;
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(1200), network },
          data: { ...IDENTITY, rep: { total: handle, raters: 1 } },
          next: null
        }
      };
    });
    expect((await client.getIdentityByHandle('alice'))?.rep.total).toBe(
      'old-chain'
    );
    network = '0x' + '33'.repeat(32);
    handle = 'new-chain';
    advance(2_500);
    expect((await client.getIdentityByHandle('alice'))?.rep.total).toBe(
      'new-chain'
    );
    expect(calls.filter((c) => path(c) !== '/v1/status')).toHaveLength(2);
  });

  it('reads at a given height, asking for the head once for its network', async () => {
    const { client, calls } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(900), data: { level: 8 }, next: null }
      }))
    );
    await client.getLevel(PA, { height: 900 });
    await client.getLevel(PA, { height: 900 });
    expect(calls.filter((c) => path(c) === '/v1/status')).toHaveLength(1);
    expect(reads(calls)).toHaveLength(1);
    expect(path(reads(calls)[0])).toBe('/v1/levels/' + PA);
    expect(param(reads(calls)[0], 'height')).toBe('900');
  });

  it("throws not_held for a transaction the node's chain and pool don't hold", async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 404,
        json: {
          read: stamp(5, 'head'),
          error: {
            code: 'not_found',
            message:
              "neither a block on this node's chain nor its pool holds that transaction"
          }
        }
      }))
    );
    await expect(client.getTx(TX)).rejects.toMatchObject({
      code: 'not_held'
    });
  });

  it('reads the head unpinned and uncached', async () => {
    const { client, calls } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(5, 'head'),
          data: { txId: TX, status: 'pending' },
          next: null
        }
      }))
    );
    await client.getTx(TX);
    await client.getTx(TX);
    expect(reads(calls)).toHaveLength(2);
    expect(param(reads(calls)[0], 'at')).toBe('head');
    expect(param(reads(calls)[0], 'height')).toBeNull();
  });

  it('takes a pinned answer only when read finalized at that height', async () => {
    let at: 'finalized' | 'head' = 'head';
    let height = 900;
    const { client, calls } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(height, at), data: { level: 8 }, next: null }
      }))
    );
    // The node has 900 only as its head: gone for a finalized read, after
    // asking again (three tries).
    await expect(client.getLevel(P01, { height: 900 })).rejects.toMatchObject({
      code: 'height_gone'
    });
    expect(reads(calls)).toHaveLength(3);
    at = 'finalized';
    height = 899;
    await expect(client.getLevel(P01, { height: 900 })).rejects.toMatchObject({
      code: 'bad_answer'
    });
    expect(reads(calls)).toHaveLength(4);
    height = 900;
    await client.getLevel(P01, { height: 900 });
    await client.getLevel(P01, { height: 900 });
    expect(reads(calls)).toHaveLength(5);
  });

  it('re-pins a read without a height that a node answers from its head', async () => {
    const { client, calls } = setup(
      withStatus((call) => {
        const height = param(call, 'height');
        return {
          status: 200,
          json: {
            read: stamp(
              height === null ? 51 : 50,
              height ? 'head' : 'finalized'
            ),
            data: echo(call),
            next: null
          }
        };
      }, 50)
    );
    expect(await client.getIdentityByPrincipal(PA)).toEqual(IDENTITY);
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '50',
      '50',
      null
    ]);
  });

  it('keeps an answer under the network it was read from', async () => {
    const A = stamp(1).network;
    const B = OTHER_NETWORK;
    let network = A;
    let identityReads = 0;
    const statusOf = () => {
      const answer = status(10);
      answer.json.data.finalized = { ...answer.json.data.finalized, network };
      return answer;
    };
    const respond = (reply: { status: number; json: unknown }) => {
      const text = JSON.stringify(reply.json);
      return {
        status: reply.status,
        headers: { get: () => null },
        arrayBuffer: async () => {
          const bytes = Buffer.from(text);
          return bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength
          ) as ArrayBuffer;
        }
      };
    };
    const client: ChainGatewayClient = new ChainGatewayClient(() => ({
      baseUrl: BASE,
      serviceKey: null,
      timeoutMs: 1_000,
      retries: 0,
      headTtlMs: 60_000,
      cacheEntries: 10,
      fetchImpl: async (url: string) => {
        if (new URL(url).pathname === '/v1/status') return respond(statusOf());
        identityReads++;
        if (identityReads === 1) {
          // The chain flips while the read is in flight; B answers it.
          network = B;
          await client.getHead(true);
        }
        return respond({
          status: 200,
          json: { read: { ...stamp(10), network }, data: IDENTITY, next: null }
        });
      }
    }));
    await client.getHead();
    expect(await client.getLevel(P01, { height: 10 })).toEqual(IDENTITY);
    // Read on B, kept on B: the head names B now, so it is served.
    expect(await client.getLevel(P01, { height: 10 })).toEqual(IDENTITY);
    expect(identityReads).toBe(1);
    // Back on A: B's answer is not A's.
    network = A;
    await client.getHead(true);
    await client.getLevel(P01, { height: 10 });
    expect(identityReads).toBe(2);
  });

  it('reads a pinned height again after a relaunch, once the head is old', async () => {
    let network = stamp(1).network;
    const { client, calls, advance } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(10);
        answer.json.data.finalized = { ...answer.json.data.finalized, network };
        return answer;
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(10), network },
          data: { level: network === OTHER_NETWORK ? 2 : 1 },
          next: null
        }
      };
    });
    expect(await client.getLevel(P01, { height: 10 })).toEqual({ level: 1 });
    network = OTHER_NETWORK;
    advance(2_500);
    expect(await client.getLevel(P01, { height: 10 })).toEqual({ level: 2 });
    expect(reads(calls)).toHaveLength(2);
  });

  it.each([
    [
      'a wallet history',
      '/v1/membership/wallets/0x01/history',
      (n: number) => ({ wallet: '0x01', changes: [], ranges: [[1, n]] })
    ],
    [
      'a membership day',
      '/v1/membership/days/26',
      (n: number) => ({ record: { day: 26 }, saved: n })
    ],
    ['a TDH day', '/v1/tdh/days/26', (n: number) => ({ day: 26, rows: n })],
    [
      'an identity without its level',
      '/v1/identities/0xab',
      (n: number) => ({ ...IDENTITY, level: null, rep: n })
    ],
    [
      'identities without their level',
      '/v1/identities/by-wallets',
      (n: number) => ({ '0x01': { ...IDENTITY, level: null, rep: n } })
    ]
  ])(
    'reads %s again at the same height: the node may add to it',
    async (_name, route, data) => {
      let n = 1;
      const { client, calls } = setup(
        withStatus(() => ({
          status: 200,
          json: { read: stamp(10), data: data(n), next: null }
        }))
      );
      expect((await client.read(route, {}, { height: 10 }))?.data).toEqual(
        data(1)
      );
      n = 2;
      expect((await client.read(route, {}, { height: 10 }))?.data).toEqual(
        data(2)
      );
      expect(reads(calls)).toHaveLength(2);
    }
  );

  it.each([
    ['the TDH of a wallet before the lists arrive', '/v1/tdh/wallets/0x01'],
    ['the current TDH day', '/v1/tdh'],
    ['a level the node does not have yet', '/v1/levels/0x01']
  ])('reads %s again after a null', async (_name, route) => {
    let ready = false;
    const { client, calls } = setup(
      withStatus(() =>
        ready
          ? {
              status: 200,
              json: { read: stamp(100), data: { listsHeld: 2 }, next: null }
            }
          : route === '/v1/levels/0x01'
            ? {
                status: 200,
                json: { read: stamp(100), data: null, next: null }
              }
            : {
                status: 404,
                json: {
                  read: stamp(100),
                  error: { code: 'not_found', message: 'no lists yet' }
                }
              }
      )
    );
    expect(await client.read(route, {}, { height: 100 })).toEqual(
      route === '/v1/levels/0x01'
        ? expect.objectContaining({ data: null })
        : null
    );
    ready = true;
    expect((await client.read(route, {}, { height: 100 }))?.data).toEqual({
      listsHeld: 2
    });
    expect(reads(calls)).toHaveLength(2);
  });

  it("reads a wallet's TDH again once the day's lists arrive", async () => {
    let ready = false;
    const { client } = setup(
      withStatus(() =>
        ready
          ? {
              status: 200,
              json: {
                read: stamp(100),
                data: { wallet: '0x' + '01'.repeat(20), tdh: '5' },
                next: null
              }
            }
          : {
              status: 404,
              json: {
                read: stamp(100),
                error: { code: 'not_found', message: 'no lists yet' }
              }
            }
      )
    );
    expect(
      await client.getTdh({ wallet: '0x' + '01'.repeat(20) }, { height: 100 })
    ).toBeNull();
    ready = true;
    expect(
      (await client.getTdh({ wallet: '0x' + '01'.repeat(20) }, { height: 100 }))
        ?.data
    ).toEqual({ wallet: '0x' + '01'.repeat(20), tdh: '5' });
  });

  it('reads the membership summary and a proof without its state proof again', async () => {
    let n = 1;
    const { client, calls } = setup(
      withStatus((call) => ({
        status: 200,
        json: {
          read: stamp(10),
          data:
            path(call) === '/v1/membership'
              ? { daysSaved: n }
              : { key: '0x01', stateProof: n === 1 ? null : { root: '0x' } },
          next: null
        }
      }))
    );
    await client.getMembership({ height: 10 });
    await client.getProof('0x01', { height: 10 });
    n = 2;
    expect(await client.getMembership({ height: 10 })).toEqual({
      daysSaved: 2
    });
    expect(await client.getProof('0x01', { height: 10 })).toEqual({
      key: '0x01',
      stateProof: { root: '0x' }
    });
    // A proof with its state proof is kept.
    await client.getProof('0x01', { height: 10 });
    expect(reads(calls)).toHaveLength(4);
  });

  it('keeps an identity with its level, and a level read, at that height', async () => {
    const { client, calls } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(10),
          data: { ...IDENTITY, level: { level: 1, raw: '5' } },
          next: null
        }
      }))
    );
    await client.read('/v1/identities/0xab', {}, { height: 10 });
    await client.read('/v1/identities/0xab', {}, { height: 10 });
    expect(reads(calls)).toHaveLength(1);
  });

  it('serves a cached answer as a copy the caller can change', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(1000),
          data: { ...IDENTITY, wallets: ['0x02', '0x01'] },
          next: null
        }
      }))
    );
    const first = await client.getIdentityByHandle('alice');
    first!.wallets.sort();
    const second = await client.getIdentityByHandle('alice');
    second!.wallets.push('0x03');
    expect((await client.getIdentityByHandle('alice'))?.wallets).toEqual([
      '0x02',
      '0x01'
    ]);
  });

  it('answers null for 404 and caches it at that height', async () => {
    const { client, calls } = setup((call) =>
      path(call) === '/v1/status'
        ? status(10)
        : {
            status: 404,
            json: {
              read: stamp(10),
              error: { code: 'not_found', message: 'none' }
            }
          }
    );
    expect(await client.getIdentityByWallet('0x' + '02'.repeat(20))).toBeNull();
    expect(await client.getIdentityByWallet('0x' + '02'.repeat(20))).toBeNull();
    expect(calls.filter((c) => path(c) !== '/v1/status')).toHaveLength(1);
  });

  it.each([
    ['without a body', undefined],
    ['without the node envelope', { message: 'no route' }],
    ["with the node's code but no read stamp", { error: 'not_found' }],
    [
      'with another code',
      { read: stamp(10), error: { code: 'no_route', message: 'x' } }
    ]
  ])('refuses a 404 %s', async (_name, json) => {
    const { client } = setup(withStatus(() => ({ status: 404, json }), 10));
    await expect(
      client.getIdentityByWallet('0x' + '02'.repeat(20))
    ).rejects.toMatchObject({ code: 'bad_answer', status: 404 });
  });

  it('refuses a not_found for a route the node lacks, and keeps nothing of it', async () => {
    let known = false;
    const { client } = setup(
      withStatus(
        () =>
          known
            ? {
                status: 200,
                json: {
                  read: stamp(10),
                  data: { principalId: PA, legacyId: 'p-1' },
                  next: null
                }
              }
            : {
                status: 404,
                json: {
                  read: stamp(10),
                  error: { code: 'not_found', message: 'no such route' }
                }
              },
        10
      )
    );
    await expect(client.getImportedIdentity(PA)).rejects.toMatchObject({
      code: 'not_held',
      status: 404
    });
    known = true;
    expect(await client.getImportedIdentity(PA)).toEqual({
      principalId: PA,
      legacyId: 'p-1'
    });
  });

  it.each([
    ['no height', { height: undefined }],
    ['a height that is not a number', { height: '10' }],
    ['no finalized height', { finalizedHeight: undefined }],
    ['an unknown at', { at: 'latest' }],
    ['a short network id', { network: '0x22' }]
  ])('refuses a read stamp with %s', async (_name, change) => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: {
            read: { ...stamp(10), ...change },
            data: { level: 1 },
            next: null
          }
        }),
        10
      )
    );
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('keeps the pin a number when an unpinned answer has no height', async () => {
    let unpinnedHeight: number | undefined = undefined;
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(50);
      const height = param(call, 'height');
      if (height === '50') {
        return {
          status: 409,
          json: {
            read: stamp(60),
            error: { code: 'height_gone', message: 'x' }
          }
        };
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(60), height: unpinnedHeight },
          data: echo(call),
          next: null
        }
      };
    });
    await expect(client.getIdentityByPrincipal(P01)).rejects.toMatchObject({
      code: 'bad_answer'
    });
    unpinnedHeight = 60;
    await client.getIdentityByPrincipal(P02);
    expect(reads(calls).every((it) => param(it, 'height') !== 'NaN')).toBe(
      true
    );
  });

  it('forgets the pins with the cache', async () => {
    let finalized = 1000;
    const { client, calls } = setup((call) =>
      path(call) === '/v1/status'
        ? status(finalized)
        : {
            status: 200,
            json: {
              read: stamp(Number(param(call, 'height'))),
              data: echo(call),
              next: null
            }
          }
    );
    await client.getIdentityByPrincipal(P01);
    client.clearCache();
    finalized = 900;
    await client.getIdentityByPrincipal(P01);
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '1000',
      '900'
    ]);
  });

  it.each([
    ['the route', '/v1/identities/0xab/imported', 'no such route', 'not_held'],
    [
      "the read's TDH day lists",
      '/v1/tdh/wallets/0x01',
      "this node holds no lists of the read's TDH day",
      'not_held'
    ],
    [
      'a transaction',
      '/v1/tx/0xaa',
      "neither a block on this node's chain nor its pool holds that transaction",
      'not_held'
    ],
    [
      'the import file',
      '/v1/identities/0xab/imported',
      "this node's chain imports no identities file",
      'not_held'
    ],
    [
      'a saved day',
      '/v1/membership/days/26/wallets',
      "this node didn't save day 26's membership (it started after that day's height)",
      'not_held'
    ],
    [
      "a day's record",
      '/v1/membership/days/26',
      'no MembershipDay record of day 26 here',
      'not_held'
    ],
    [
      "a TDH day's lists",
      '/v1/tdh/days/26/wallets',
      'this node holds no lists of TDH day 26; it keeps the latest two',
      'not_held'
    ],
    [
      'token rows',
      '/v1/tdh/days/26/tokens',
      'this node has no token rows of TDH day 26: only a node in API mode keeps them',
      'not_held'
    ]
  ])(
    'refuses a not_found of a node that lacks %s',
    async (_name, route, message, code) => {
      const { client } = setup(
        withStatus(
          () => ({
            status: 404,
            json: { read: stamp(10), error: { code: 'not_found', message } }
          }),
          10
        )
      );
      await expect(
        client.read(route, {}, { height: 10 })
      ).rejects.toMatchObject({
        code,
        status: 404
      });
    }
  );

  it.each([
    [
      'a principal',
      (c: ChainGatewayClient) =>
        c.getIdentityByPrincipal('0x' + 'cd'.repeat(32))
    ],
    ['a handle', (c: ChainGatewayClient) => c.getIdentityByHandle('bob')],
    [
      'a wallet',
      (c: ChainGatewayClient) => c.getIdentityByWallet('0x' + '02'.repeat(20))
    ],
    [
      'a legacy id',
      (c: ChainGatewayClient) =>
        c.getIdentityByLegacyProfileId('00000000-0000-4000-8000-000000000001')
    ],
    [
      'a wallet among many',
      (c: ChainGatewayClient) =>
        c.getIdentitiesByWallets(['0x' + '02'.repeat(20)])
    ]
  ])(
    'refuses an identity other than the one asked for by %s',
    async (_name, ask) => {
      const { client } = setup(
        withStatus(
          (call) => ({
            status: 200,
            json: {
              read: stamp(10),
              data:
                path(call) === '/v1/identities/by-wallets'
                  ? { ['0x' + '02'.repeat(20)]: IDENTITY }
                  : {
                      ...IDENTITY,
                      legacyId: '00000000-0000-4000-8000-000000000002'
                    },
              next: null
            }
          }),
          10
        )
      );
      await expect(ask(client)).rejects.toMatchObject({ code: 'bad_answer' });
    }
  );

  it('takes an identity that is the one asked for, as the node normalises it', async () => {
    const legacy = '00000000-0000-4000-8000-000000000001';
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: {
            read: stamp(10),
            data: { ...IDENTITY, legacyId: legacy },
            next: null
          }
        }),
        10
      )
    );
    expect(await client.getIdentityByHandle(' ALICE ')).not.toBeNull();
    expect(
      await client.getIdentityByWallet(
        IDENTITY.wallets[0].toUpperCase().replace('0X', '0x')
      )
    ).not.toBeNull();
    expect(
      await client.getIdentityByLegacyProfileId(
        legacy.replace(/-/g, '').toUpperCase()
      )
    ).not.toBeNull();
    expect(
      await client.getIdentityByPrincipal(
        IDENTITY.principalId.toUpperCase().replace('0X', '0x')
      )
    ).not.toBeNull();
  });

  it('refuses a read of another chain than the one asked for', async () => {
    const { client, calls } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: { level: 1 }, next: null }
        }),
        10
      )
    );
    await expect(
      client.read('/v1/levels/0x01', {}, { height: 10, network: OTHER_NETWORK })
    ).rejects.toMatchObject({ code: 'wrong_network' });
    // Not served from the cache either, once read.
    await client.read('/v1/levels/0x01', {}, { height: 10 });
    await expect(
      client.read('/v1/levels/0x01', {}, { height: 10, network: OTHER_NETWORK })
    ).rejects.toMatchObject({ code: 'wrong_network' });
    await expect(
      client.read('/v1/levels/0x01', {}, { at: 'head', network: OTHER_NETWORK })
    ).rejects.toMatchObject({ code: 'wrong_network' });
    expect(reads(calls)).toHaveLength(2);
  });

  it('reads a free handle with no principal, since or reservation', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: {
            read: stamp(10),
            data: {
              handle: 'bob',
              valid: true,
              available: true,
              status: 'free'
            },
            next: null
          }
        }),
        10
      )
    );
    expect(await client.getHandle('bob')).toEqual({
      handle: 'bob',
      valid: true,
      available: true,
      status: 'free',
      principalId: null,
      since: null,
      reservedUntil: null
    });
  });

  it.each([
    [
      'an import entry',
      (c: ChainGatewayClient) => c.getImportedIdentity(P01),
      { principalId: '0x02', legacyId: null }
    ],
    [
      'a wallet',
      (c: ChainGatewayClient) => c.getMembershipWallet(WALLET1),
      { wallet: '0x02', principalId: null }
    ],
    [
      'a handle',
      (c: ChainGatewayClient) => c.getHandle('alice'),
      { handle: 'bob', valid: true, available: true, status: 'free' }
    ]
  ])('refuses %s answered for something else', async (_name, ask, data) => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data, next: null }
        }),
        10
      )
    );
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('keeps the network asked through many wallets, re-pinned included', async () => {
    const wallet = '0x' + '01'.repeat(20);
    let network = stamp(1).network;
    let gone = true;
    const { client } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(50);
        answer.json.data.finalized = { ...answer.json.data.finalized, network };
        return answer;
      }
      if (gone) {
        gone = false;
        // A node past the pin that no longer holds it; then a relaunch.
        network = OTHER_NETWORK;
        return {
          status: 409,
          json: {
            read: stamp(60),
            error: { code: 'height_gone', message: 'x' }
          }
        };
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(50), network },
          data: { [wallet]: null },
          next: null
        }
      };
    });
    await expect(
      client.getIdentitiesByWallets([wallet], { network: stamp(1).network })
    ).rejects.toMatchObject({ code: 'wrong_network' });
    // Asked of the new chain on its default path: refused as well.
    await expect(
      client.getIdentitiesByWallets([wallet], { network: stamp(1).network })
    ).rejects.toMatchObject({ code: 'wrong_network' });
  });

  it("refuses a last-resort unpinned answer from a node's head", async () => {
    const { client } = setup(
      withStatus(
        (call) =>
          param(call, 'height') !== null
            ? {
                status: 409,
                json: {
                  read: stamp(60),
                  error: { code: 'height_gone', message: 'x' }
                }
              }
            : {
                status: 200,
                json: { read: stamp(60, 'head'), data: echo(call), next: null }
              },
        50
      )
    );
    await expect(client.getIdentityByPrincipal(PA)).rejects.toMatchObject({
      code: 'height_gone'
    });
  });

  it.each([
    [
      'an empty principal',
      (c: ChainGatewayClient) => c.getIdentityByPrincipal('')
    ],
    [
      'a short principal',
      (c: ChainGatewayClient) => c.getIdentityByPrincipal('0xab')
    ],
    ['a blank wallet', (c: ChainGatewayClient) => c.getMembershipWallet(' ')],
    ['an empty handle', (c: ChainGatewayClient) => c.getHandle('')],
    [
      'a handle with a slash',
      (c: ChainGatewayClient) => c.getIdentityByHandle('a/b')
    ],
    ['a level of no principal', (c: ChainGatewayClient) => c.getLevel('')],
    [
      'ratings of no target',
      (c: ChainGatewayClient) => c.getRatings({ target: '' })
    ],
    [
      'delegations of no holder',
      (c: ChainGatewayClient) => c.getDelegations({ holder: '' })
    ],
    ['a short transaction id', (c: ChainGatewayClient) => c.getTx('0x01')],
    ['an empty state key', (c: ChainGatewayClient) => c.getState('')],
    [
      "a wallet's delegations of no wallet",
      (c: ChainGatewayClient) => c.getDelegationsOfWallet('')
    ],
    [
      'a legacy id that is no UUID',
      (c: ChainGatewayClient) => c.getIdentityByLegacyProfileId('x')
    ]
  ])('refuses %s before asking', async (_name, ask) => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('refuses an answer that is a list, or lacks what was asked', async () => {
    let data: unknown = [{ principalId: PA }];
    const { client } = setup(
      withStatus(
        () => ({ status: 200, json: { read: stamp(10), data, next: null } }),
        10
      )
    );
    await expect(client.getIdentityByPrincipal(PA)).rejects.toMatchObject({
      code: 'bad_answer'
    });
    data = { handle: 'alice' };
    await expect(client.getImportedIdentity(P01)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it.each([
    [
      'a list',
      (c: ChainGatewayClient) => c.listIdentities({ height: 10 }),
      { items: [] },
      []
    ],
    [
      'an identity',
      (c: ChainGatewayClient) => c.getIdentityByPrincipal(PA, { height: 10 }),
      { ...IDENTITY, principalId: P01 },
      IDENTITY
    ],
    [
      'many wallets',
      (c: ChainGatewayClient) =>
        c.getIdentitiesByWallets([WALLET1], { height: 10 }),
      {},
      { [WALLET1]: null }
    ]
  ])(
    'asks again for %s it refused, never keeping it',
    async (_name, ask, bad, good) => {
      let refused = true;
      const { client, calls } = setup(
        withStatus(
          () => ({
            status: 200,
            json: { read: stamp(10), data: refused ? bad : good, next: null }
          }),
          10
        )
      );
      await expect(ask(client)).rejects.toMatchObject({ code: 'bad_answer' });
      refused = false;
      await ask(client);
      expect(reads(calls)).toHaveLength(2);
    }
  );

  it.each([
    [
      'a state record of another key',
      (c: ChainGatewayClient) => c.getState('0x0102', { height: 10 }),
      { key: '0x0103' }
    ],
    [
      'a proof of another key',
      (c: ChainGatewayClient) => c.getProof('0x0102', { height: 10 }),
      { key: '0x0103', stateProof: '0x' }
    ],
    [
      'another transaction',
      (c: ChainGatewayClient) => c.getTx(TX),
      { txId: '0x' + 'bb'.repeat(32), status: 'pending' }
    ],
    [
      'ratings of another target',
      (c: ChainGatewayClient) => c.getRatings({ target: PA }, { height: 10 }),
      [{ rater: P01, target: P02, matter: 'rep' }]
    ],
    [
      'ratings of another matter',
      (c: ChainGatewayClient) =>
        c.getRatings({ rater: P01, matter: 'rep' }, { height: 10 }),
      [{ rater: P01, target: PA, matter: 'nic' }]
    ],
    [
      'delegations of another holder',
      (c: ChainGatewayClient) =>
        c.getDelegations({ holder: WALLET1 }, { height: 10 }),
      [{ holder: '0x' + '02'.repeat(20), useCase: 1 }]
    ],
    [
      'delegations outside the filter',
      (c: ChainGatewayClient) =>
        c.getDelegations({ byUseCase: 3, collection: WALLET1 }, { height: 10 }),
      [{ useCase: 3, collection: '0x' + '02'.repeat(20) }]
    ],
    [
      'an expired delegation when live ones were asked',
      (c: ChainGatewayClient) =>
        c.getDelegations({ byUseCase: 3, live: true }, { height: 10 }),
      [{ useCase: 3, expired: true }]
    ],
    [
      'a membership day of another day',
      (c: ChainGatewayClient) => c.getMembershipDay(26, { height: 10 }),
      { record: { day: 25 }, saved: null }
    ],
    [
      "another day's wallets",
      (c: ChainGatewayClient) => c.listMembershipDayWallets(26, { height: 10 }),
      { record: { day: 25 }, wallets: [] }
    ],
    [
      'a TDH day of another day',
      (c: ChainGatewayClient) =>
        c.getTdh({ day: 26, list: 'wallets' }, { height: 10 }),
      { day: 25, rows: [] }
    ],
    [
      'rating totals that are no list',
      (c: ChainGatewayClient) => c.getRatingTotals(PA, { height: 10 }),
      { matter: 'rep' }
    ],
    [
      "a wallet's delegations that are no list",
      (c: ChainGatewayClient) =>
        c.getDelegationsOfWallet('0x' + '01'.repeat(20), { height: 10 }),
      { records: [] }
    ]
  ])('refuses %s, and keeps nothing of it', async (_name, ask, data) => {
    const { client, calls } = setup(
      withStatus(
        (call) => ({
          status: 200,
          json: {
            read: param(call, 'at') === 'head' ? stamp(10, 'head') : stamp(10),
            data,
            next: null
          }
        }),
        10
      )
    );
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_answer' });
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_answer' });
    expect(reads(calls)).toHaveLength(2);
  });

  it.each([
    ['a dot', '.'],
    ['two dots', '..'],
    ['a slash', 'a/b']
  ])(
    'answers a handle of %s as invalid without asking',
    async (_name, handle) => {
      const { client, calls } = setup(withStatus(() => new Error('not asked')));
      expect(await client.getHandle(handle)).toEqual(
        expect.objectContaining({
          valid: false,
          available: false,
          status: 'invalid'
        })
      );
      await expect(client.getIdentityByHandle(handle)).rejects.toMatchObject({
        code: 'bad_request'
      });
      expect(calls).toHaveLength(0);
    }
  );

  it.each([
    [
      'two wallets in one',
      (c: ChainGatewayClient) =>
        c.getIdentitiesByWallets([`${WALLET1},${WALLET1}`])
    ],
    [
      'a negative height',
      (c: ChainGatewayClient) => c.getLevel(PA, { height: -1 })
    ],
    [
      'a fractional height',
      (c: ChainGatewayClient) => c.getLevel(PA, { height: 1.5 })
    ],
    [
      'a negative limit',
      (c: ChainGatewayClient) => c.listIdentities({ limit: -1 })
    ],
    ['a fractional day', (c: ChainGatewayClient) => c.getMembershipDay(2.5)],
    ['a negative TDH day', (c: ChainGatewayClient) => c.getTdh({ day: -1 })],
    [
      'a negative use case filter',
      (c: ChainGatewayClient) =>
        c.getDelegations({ holder: WALLET1, useCase: -1 })
    ],
    [
      'a short collection filter',
      (c: ChainGatewayClient) =>
        c.getDelegations({ holder: WALLET1, collection: '0x01' })
    ],
    [
      'a short delegate filter',
      (c: ChainGatewayClient) =>
        c.getDelegations({ holder: WALLET1, delegate: '0x01' })
    ]
  ])('refuses %s before asking', async (_name, ask) => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('takes only a 404 as none: a 200 of nothing is refused', async () => {
    const { client, calls } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: null, next: null }
        }),
        10
      )
    );
    await expect(
      client.getIdentityByPrincipal(PA, { height: 10 })
    ).rejects.toMatchObject({
      code: 'bad_answer'
    });
    await expect(
      client.getMembershipWalletHistory(WALLET1, { height: 10 })
    ).rejects.toMatchObject({ code: 'bad_answer' });
    // Refused, so asked again.
    await expect(
      client.getIdentityByPrincipal(PA, { height: 10 })
    ).rejects.toMatchObject({
      code: 'bad_answer'
    });
    expect(reads(calls)).toHaveLength(3);
  });

  it('asks a height it was given again when one node has dropped it', async () => {
    let gone = 2;
    const { client, calls, sleeps } = setup(
      withStatus(
        () =>
          gone-- > 0
            ? {
                status: 409,
                json: {
                  read: stamp(60),
                  error: { code: 'height_gone', message: 'x' }
                }
              }
            : {
                status: 200,
                json: {
                  read: stamp(50),
                  data: { level: 3, raw: '1' },
                  next: null
                }
              },
        60
      )
    );
    expect(await client.getLevel(P01, { height: 50 })).toEqual({
      level: 3,
      raw: '1'
    });
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '50',
      '50',
      '50'
    ]);
    expect(sleeps).toEqual([250, 500]);
  });

  it.each([
    [
      'a negative feed limit',
      (c: ChainGatewayClient) => c.getChanges(1, { limit: -1 })
    ],
    [
      'a family that is no family',
      (c: ChainGatewayClient) => c.getChanges(1, { families: ['0x01,0x02'] })
    ],
    [
      'a negative ranking limit',
      (c: ChainGatewayClient) => c.getLevelRanking({ limit: -1 })
    ],
    [
      'a TDH list that is none',
      (c: ChainGatewayClient) => c.getTdh({ day: 3, list: 'rows' as never })
    ]
  ])('refuses %s before asking', async (_name, ask) => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('answers a handle with a backslash as invalid without asking', async () => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    expect((await client.getHandle('a\\b'))?.status).toBe('invalid');
    expect(calls).toHaveLength(0);
  });

  it('answers a handle past any length as invalid, and no identity, without asking', async () => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    const long = 'a'.repeat(65);
    expect((await client.getHandle(long))?.status).toBe('invalid');
    expect(await client.getIdentityByHandle(long)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('keeps answers of the public read apart from the checked ones', async () => {
    let data: unknown = { ...IDENTITY, principalId: P01 };
    const { client, calls } = setup(
      withStatus(
        () => ({ status: 200, json: { read: stamp(10), data, next: null } }),
        10
      )
    );
    // An unchecked read keeps another identity's answer under that path...
    await client.read(`/v1/identities/${PA}`, {}, { height: 10 });
    // ...which the checked lookup doesn't take: it asks, and refuses.
    await expect(
      client.getIdentityByPrincipal(PA, { height: 10 })
    ).rejects.toMatchObject({
      code: 'bad_answer'
    });
    data = IDENTITY;
    expect(await client.getIdentityByPrincipal(PA, { height: 10 })).toEqual(
      IDENTITY
    );
    expect(reads(calls)).toHaveLength(3);
  });

  it.each([['the cursor it was asked from', [IDENTITY], 'c1']])(
    'refuses a list page that gives %s as its next',
    async (_name, rows, next) => {
      const { client, calls } = setup(
        withStatus(
          () => ({ status: 200, json: { read: stamp(10), data: rows, next } }),
          10
        )
      );
      await expect(
        client.listIdentities({ after: 'c1', height: 10 })
      ).rejects.toMatchObject({ code: 'bad_answer' });
      // Refused, never kept: asked again.
      await expect(
        client.listIdentities({ after: 'c1', height: 10 })
      ).rejects.toMatchObject({ code: 'bad_answer' });
      expect(reads(calls)).toHaveLength(2);
    }
  );

  it('takes an empty page whose cursor moves on: the node stops scanning', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: [], next: 'c2' }
        }),
        10
      )
    );
    expect(await client.listIdentities({ after: 'c1', height: 10 })).toEqual(
      expect.objectContaining({ items: [], next: 'c2' })
    );
  });

  it('refuses a TDH list page that gives the cursor it was asked from', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: { day: 3, rows: [] }, next: 'c1' }
        }),
        10
      )
    );
    await expect(
      client.getTdh({ day: 3, list: 'wallets' }, { after: 'c1', height: 10 })
    ).rejects.toMatchObject({ code: 'bad_answer' });
    // A first page, or one that moves on, is taken.
    expect(
      (
        await client.getTdh(
          { day: 3, list: 'wallets' },
          { after: 'c0', height: 10 }
        )
      )?.next
    ).toBe('c1');
  });

  it('refuses an empty wallet for its TDH before asking', async () => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(client.getTdh({ wallet: '' })).rejects.toMatchObject({
      code: 'bad_request'
    });
    await expect(client.getTdh({ wallet: '', day: 3 })).rejects.toMatchObject({
      code: 'bad_request'
    });
    expect(calls).toHaveLength(0);
  });

  it('takes an empty last page', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: [], next: null }
        }),
        10
      )
    );
    expect(
      (await client.listIdentities({ after: 'c1', height: 10 }))?.items
    ).toEqual([]);
  });

  it.each([
    ['a NUL', 'ab' + String.fromCharCode(0) + 'c'],
    ['a control character', 'a' + String.fromCharCode(1) + 'b'],
    ['a lone surrogate', 'ab' + String.fromCharCode(0xd800)]
  ])(
    'answers a handle with %s as invalid, and refuses it as a lookup',
    async (_name, handle) => {
      const { client, calls } = setup(withStatus(() => new Error('not asked')));
      expect((await client.getHandle(handle))?.status).toBe('invalid');
      await expect(client.getIdentityByHandle(handle)).rejects.toMatchObject({
        code: 'bad_request'
      });
      expect(calls).toHaveLength(0);
    }
  );

  it.each([
    [
      'families past a query',
      (c: ChainGatewayClient) =>
        c.getChanges(1, { families: Array(400).fill('ratings') })
    ],
    [
      'a TDH list without its day',
      (c: ChainGatewayClient) => c.getTdh({ list: 'wallets' })
    ],
    [
      "a wallet's TDH with a day",
      (c: ChainGatewayClient) => c.getTdh({ wallet: WALLET1, day: 3 })
    ]
  ])('refuses %s before asking', async (_name, ask) => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(ask(client)).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('refuses an empty 200 as an answer it cannot read', async () => {
    const { client } = setup(withStatus(() => ({ status: 200 }), 10));
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'bad_answer',
      status: 200
    });
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({
      code: 'outcome_unknown'
    });
  });

  it('refuses an answer without data or without its read stamp', async () => {
    let json: unknown = { read: stamp(10), next: null };
    const { client } = setup(withStatus(() => ({ status: 200, json }), 10));
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'bad_answer'
    });
    json = { data: { level: 1 }, next: null };
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'bad_answer'
    });
    // No level: the node lacks that day's lists, another node may not.
    json = { read: stamp(10), data: null, next: null };
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'not_held',
      read: expect.objectContaining({ height: 10 })
    });
  });

  it('answers null for the level of a principal no identity has', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 404,
          json: {
            read: stamp(10),
            error: {
              code: 'not_found',
              message: 'no identity has that principal id'
            }
          }
        }),
        10
      )
    );
    expect(await client.getLevel(P01, { height: 10 })).toBeNull();
  });

  it('refuses a list that is not one, and a wallet left out', async () => {
    let data: unknown = { items: [] };
    const { client } = setup(
      withStatus(
        () => ({ status: 200, json: { read: stamp(10), data, next: null } }),
        10
      )
    );
    await expect(client.listIdentities()).rejects.toMatchObject({
      code: 'bad_answer'
    });
    data = { record: { day: 26 } };
    await expect(client.listMembershipDayWallets(26)).rejects.toMatchObject({
      code: 'bad_answer'
    });
    const left = '0x' + '01'.repeat(20);
    const asked = '0x' + '02'.repeat(20);
    data = { [asked]: null };
    await expect(client.getIdentitiesByWallets([left])).rejects.toMatchObject({
      code: 'bad_answer'
    });
    expect(await client.getIdentitiesByWallets([asked])).toEqual({
      [asked]: null
    });
  });

  it('refuses a 404 of another chain and keeps nothing of it', async () => {
    let network = OTHER_NETWORK;
    const { client } = setup(
      withStatus(
        (call) => ({
          status: network === OTHER_NETWORK ? 404 : 200,
          json:
            network === OTHER_NETWORK
              ? {
                  read: { ...stamp(10), network },
                  error: { code: 'not_found', message: 'none' }
                }
              : { read: stamp(10), data: echo(call), next: null }
        }),
        10
      )
    );
    await expect(client.getIdentityByPrincipal(PA)).rejects.toMatchObject({
      code: 'wrong_network',
      status: 404
    });
    network = stamp(10).network;
    expect(await client.getIdentityByPrincipal(PA)).toEqual(IDENTITY);
  });

  it('refuses another chain on the unpinned read after height_gone, and on the feed', async () => {
    const { client } = setup(
      withStatus((call) => {
        if (path(call) === '/v1/feed') {
          return {
            status: 200,
            json: {
              read: { ...stamp(50), network: OTHER_NETWORK },
              data: { through: 49, blocks: [] },
              next: '50'
            }
          };
        }
        if (param(call, 'height') !== null) {
          return {
            status: 409,
            json: {
              read: stamp(48),
              error: { code: 'height_gone', message: 'holds 1..48' }
            }
          };
        }
        return {
          status: 200,
          json: {
            read: { ...stamp(48), network: OTHER_NETWORK },
            data: IDENTITY,
            next: null
          }
        };
      }, 50)
    );
    await expect(client.getIdentityByPrincipal(PA)).rejects.toMatchObject({
      code: 'wrong_network'
    });
    await expect(client.getChanges(50)).rejects.toMatchObject({
      code: 'wrong_network'
    });
  });

  it('refuses a status or an answer without its network id', async () => {
    let missing: 'status' | 'answer' = 'status';
    const { client } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(10);
        if (missing === 'status') {
          answer.json.data.finalized = withoutNetwork(
            answer.json.data.finalized
          );
        }
        return answer;
      }
      const read = withoutNetwork(stamp(10));
      return { status: 200, json: { read, data: { level: 1 }, next: null } };
    });
    await expect(client.getHead()).rejects.toMatchObject({
      code: 'bad_answer'
    });
    missing = 'answer';
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('reads the head again after an answer of another chain', async () => {
    let network = stamp(1).network;
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(10);
        answer.json.data.finalized = { ...answer.json.data.finalized, network };
        return answer;
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(10), network: OTHER_NETWORK },
          data: { level: 1 },
          next: null
        }
      };
    });
    await client.getHead();
    network = OTHER_NETWORK;
    await expect(client.getLevel(P01, { height: 10 })).rejects.toMatchObject({
      code: 'wrong_network'
    });
    // The relaunch is seen at once: the next read is of the new chain.
    expect(calls.filter((c) => path(c) === '/v1/status')).toHaveLength(2);
    expect(await client.getLevel(P01, { height: 10 })).toEqual({ level: 1 });
  });

  it('re-pins once on height_gone, then reads unpinned', async () => {
    let unpinnedAt = 50;
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(50);
      if (param(call, 'height') !== null) {
        // A node past the height that no longer holds it: no waiting.
        return {
          status: 409,
          json: {
            read: stamp(120),
            error: { code: 'height_gone', message: 'holds 57..120' }
          }
        };
      }
      return {
        status: 200,
        json: { read: stamp(unpinnedAt), data: echo(call), next: null }
      };
    });
    expect(await client.getIdentityByPrincipal(PA)).toEqual(IDENTITY);
    const reads = calls.filter((c) => path(c) !== '/v1/status');
    expect(reads.map((c) => param(c, 'height'))).toEqual(['50', '50', null]);
    expect(calls.filter((c) => path(c) === '/v1/status')).toHaveLength(2);
    // Unpinned, a node behind the height already pinned would go back.
    unpinnedAt = 48;
    await expect(client.getIdentityByPrincipal(PA)).rejects.toMatchObject({
      code: 'height_gone'
    });
  });

  it.each([
    ['a read at a given height', 'explicit'],
    ['many wallets', 'wallets']
  ])(
    'waits for a pin a node has not finalized yet: %s',
    async (_name, kind) => {
      const wallet = '0x' + '01'.repeat(20);
      let tries = 0;
      const { client, calls, sleeps } = setup((call) => {
        if (path(call) === '/v1/status') return status(1001);
        if (tries++ < 2) {
          return {
            status: 409,
            json: {
              read: stamp(1000),
              error: { code: 'height_gone', message: 'x' }
            }
          };
        }
        return {
          status: 200,
          json: {
            read: stamp(1001),
            data: kind === 'wallets' ? { [wallet]: IDENTITY } : echo(call),
            next: null
          }
        };
      });
      if (kind === 'wallets') {
        expect(await client.getIdentitiesByWallets([wallet])).toEqual({
          [wallet]: IDENTITY
        });
      } else {
        expect(
          await client.getIdentityByPrincipal(P01, { height: 1001 })
        ).toEqual({ ...IDENTITY, principalId: P01 });
      }
      expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
        '1001',
        '1001',
        '1001'
      ]);
      expect(sleeps).toEqual([250, 500]);
    }
  );

  it('waits for a pin a node has not finalized yet, then reads it', async () => {
    let tries = 0;
    const { client, calls, sleeps } = setup((call) => {
      if (path(call) === '/v1/status') return status(1001);
      if (tries++ < 2) {
        return {
          status: 409,
          json: {
            read: stamp(1000),
            error: { code: 'height_gone', message: 'x' }
          }
        };
      }
      return {
        status: 200,
        json: { read: stamp(1001), data: echo(call), next: null }
      };
    });
    expect(await client.getIdentityByPrincipal(P01)).toEqual({
      ...IDENTITY,
      principalId: P01
    });
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '1001',
      '1001',
      '1001'
    ]);
    expect(sleeps).toEqual([250, 500]);
  });

  it('raises the pin to the height an unpinned read was answered at', async () => {
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(1210);
      const height = param(call, 'height');
      if (height === '1210') {
        return {
          status: 409,
          json: {
            read: stamp(1205),
            error: { code: 'height_gone', message: 'x' }
          }
        };
      }
      return {
        status: 200,
        json: {
          read: stamp(height === null ? 1212 : Number(height)),
          data: echo(call),
          next: null
        }
      };
    });
    await client.getIdentityByPrincipal(P01);
    await client.getIdentityByPrincipal(P02);
    // A node behind 1210 is waited for (three tries a pin), then read
    // unpinned; the answer at 1212 raises the pin.
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '1210',
      '1210',
      '1210',
      '1210',
      '1210',
      '1210',
      null,
      '1212'
    ]);
  });

  it('keeps each network its own pin while a relaunch flips the status', async () => {
    let network = stamp(1).network;
    let finalized = 1000;
    const { client, calls, advance } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(finalized);
        answer.json.data.finalized = { ...answer.json.data.finalized, network };
        return answer;
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(Number(param(call, 'height'))), network },
          data: echo(call),
          next: null
        }
      };
    });
    await client.getIdentityByPrincipal(P01);
    network = OTHER_NETWORK;
    finalized = 5;
    advance(2_500);
    await client.getIdentityByPrincipal(P02);
    network = stamp(1).network;
    finalized = 997;
    advance(2_500);
    await client.getIdentityByPrincipal(P03);
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '1000',
      '5',
      '1000'
    ]);
  });

  it("keeps the head's height at least the pin", async () => {
    let finalized = 1000;
    const { client, advance } = setup(() => {
      const answer = status(finalized);
      // A node behind: its head is below the height already pinned.
      answer.json.data.head = stamp(finalized + 2, 'head');
      return answer;
    });
    await client.getHead();
    finalized = 990;
    advance(2_500);
    expect(await client.getHead()).toEqual(
      // The head height seen (1002) holds too: it never goes down.
      expect.objectContaining({ headHeight: 1002, finalizedHeight: 1000 })
    );
  });

  it('keeps the time read with the pin, and moves it with a later raise', async () => {
    let feedAt = 1000;
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(995)
        : {
            status: 200,
            json: {
              read: stamp(feedAt),
              data: { through: feedAt, blocks: [] },
              next: String(feedAt + 1)
            }
          }
    );
    await client.getChanges(990);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({
        finalizedHeight: 1000,
        finalizedTime: stamp(1000).time,
        nodeFinalizedTime: stamp(995).time
      })
    );
    feedAt = 1004;
    await client.getChanges(1001);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({
        finalizedHeight: 1004,
        finalizedTime: stamp(1004).time
      })
    );
  });

  it('keeps no time of another network with the pin', async () => {
    let network = stamp(1).network;
    let finalized = 995;
    let page = { height: 1000, time: stamp(1000).time as unknown };
    const { client, advance } = setup((call) => {
      if (path(call) === '/v1/status') {
        const answer = status(finalized);
        answer.json.data.finalized = { ...answer.json.data.finalized, network };
        return answer;
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(page.height), time: page.time, network },
          data: { through: page.height, blocks: [] },
          next: String(page.height + 1)
        }
      };
    });
    await client.getChanges(990);
    expect((await client.getHead()).finalizedTime).toBe(stamp(1000).time);
    // A relaunch: the new chain's head is its own, height and time.
    network = OTHER_NETWORK;
    finalized = 7;
    advance(2_500);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({
        finalizedHeight: 7,
        finalizedTime: stamp(7).time
      })
    );
    // Its pin raised above its node by a read without a time: no time, not
    // the old network's.
    page = { height: 9, time: 1.5 };
    await client.getChanges(8);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({ finalizedHeight: 9, finalizedTime: null })
    );
    // Raised again with a time of its own: that one.
    page = { height: 11, time: 4_242 };
    await client.getChanges(10);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({ finalizedHeight: 11, finalizedTime: 4_242 })
    );
    // And the cache cleared, nothing is kept for any network.
    client.clearCache();
    network = stamp(1).network;
    finalized = 995;
    expect(await client.getHead()).toEqual(
      expect.objectContaining({
        finalizedHeight: 995,
        finalizedTime: stamp(995).time
      })
    );
  });

  it('keeps the time of an unpinned read that raised the pin', async () => {
    const { client } = setup((call) => {
      if (path(call) === '/v1/status') return status(1000);
      if (param(call, 'height') !== null) {
        // A node past 1000 that no longer holds it: no waiting, re-pinned.
        return {
          status: 409,
          json: {
            read: stamp(1100),
            error: { code: 'height_gone', message: 'x' }
          }
        };
      }
      return {
        status: 200,
        json: {
          read: { ...stamp(1012), time: 777 },
          data: echo(call),
          next: null
        }
      };
    });
    await client.getIdentityByPrincipal(PA);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({ finalizedHeight: 1012, finalizedTime: 777 })
    );
  });

  it('keeps the time of a level ranking that raised the pin', async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(1000)
        : {
            status: 200,
            json: {
              read: { ...stamp(1005), time: 555 },
              data: { rankedAt: 1005, count: 0, rows: [] },
              next: null
            }
          }
    );
    await client.getHead();
    await client.getLevelRanking();
    expect(await client.getHead()).toEqual(
      expect.objectContaining({ finalizedHeight: 1005, finalizedTime: 555 })
    );
  });

  it('keeps only a whole time, and fills it in from a later read of that height', async () => {
    let time: unknown = 1.5;
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(995)
        : {
            status: 200,
            json: {
              read: { ...stamp(1000), time },
              data: { through: 1000, blocks: [] },
              next: '1001'
            }
          }
    );
    await client.getChanges(990);
    // Not a whole number of ms: kept as unknown, never passed on.
    expect((await client.getHead()).finalizedTime).toBeNull();
    time = 444;
    await client.getChanges(1000);
    expect((await client.getHead()).finalizedTime).toBe(444);
  });

  it('never raises the pin from a feed page read at the head', async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(995)
        : {
            status: 200,
            json: {
              read: stamp(1010, 'head'),
              data: { through: 1010, blocks: [] },
              next: '1011'
            }
          }
    );
    await client.getChanges(990);
    expect((await client.getHead()).finalizedHeight).toBe(995);
  });

  it('never pins a read below a finalized height already seen', async () => {
    let finalized = 1000;
    const { client, calls, advance } = setup((call) =>
      path(call) === '/v1/status'
        ? status(finalized)
        : {
            status: 200,
            json: {
              read: stamp(Number(param(call, 'height'))),
              data: echo(call),
              next: null
            }
          }
    );
    await client.getIdentityByPrincipal(P01);
    // A node behind the others answers the next status.
    finalized = 997;
    advance(2_500);
    // The head reports the pin, and what the node said beside it: its head
    // height is never below the pin, its time is the node's alone.
    expect(await client.getHead()).toEqual(
      expect.objectContaining({
        finalizedHeight: 1000,
        nodeFinalizedHeight: 997,
        headHeight: 1003,
        // The time read with 1000 when the pin was raised.
        finalizedTime: stamp(1000).time,
        nodeFinalizedTime: stamp(997).time
      })
    );
    await client.getIdentityByPrincipal(P02);
    await client
      .getIdentitiesByWallets(['0x' + '03'.repeat(20)])
      .catch(() => undefined);
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual([
      '1000',
      '1000',
      '1000'
    ]);
  });

  it('throws height_gone for an explicit height', async () => {
    const { client } = setup(() => ({
      status: 409,
      json: { read: stamp(1), error: { code: 'height_gone', message: 'x' } }
    }));
    await expect(client.getLevel(P01, { height: 3 })).rejects.toMatchObject({
      code: 'height_gone',
      status: 409
    });
  });

  it('asks for many wallets in queries the gateway takes, at one height', async () => {
    const wallets = Array.from(
      { length: 150 },
      (_, i) => '0x' + i.toString(16).padStart(40, '0')
    );
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(77);
      const asked = (param(call, 'wallets') ?? '').split(',');
      return {
        status: 200,
        json: {
          read: stamp(77),
          data: Object.fromEntries(
            asked.map((w, i) => [
              w,
              i % 2 === 0 ? { ...IDENTITY, wallets: [w] } : null
            ])
          ),
          next: null
        }
      };
    });
    const result = await client.getIdentitiesByWallets([
      ...wallets.map((w) => w.toUpperCase().replace('0X', '0x')),
      wallets[0]
    ]);
    expect(Object.keys(result)).toHaveLength(150);
    expect(result[wallets[0]]).toEqual({ ...IDENTITY, wallets: [wallets[0]] });
    expect(result[wallets[1]]).toBeNull();
    const reads = calls.filter((c) => path(c) === '/v1/identities/by-wallets');
    // The gateway refuses a query over 2,048 bytes.
    expect(reads.length).toBeGreaterThan(2);
    for (const read of reads) {
      expect(new URL(read.url).search.length - 1).toBeLessThanOrEqual(2048);
      expect(param(read, 'height')).toBe('77');
    }
    const asked = reads.flatMap((c) => (param(c, 'wallets') ?? '').split(','));
    expect(asked).toHaveLength(150);
  });

  it('routes delegation queries with their filters and pages', async () => {
    // Each route answers rows of what it was asked.
    const rowFor = (call: Call) => {
      const [, , , by, key] = path(call).split('/');
      return {
        useCase: Number(
          param(call, 'useCase') ?? (by === 'by-use-case' ? key : 2)
        ),
        delegate:
          by === 'by-delegate' ? key : (param(call, 'delegate') ?? '0x00'),
        collection:
          by === 'by-collection' ? key : (param(call, 'collection') ?? '0x00'),
        holder: by === 'by-holder' ? key : '0x00',
        expired: false
      };
    };
    const { client, calls } = setup((call) =>
      path(call) === '/v1/status'
        ? status(9)
        : {
            status: 200,
            json: { read: stamp(9), data: [rowFor(call)], next: 'cursor-2' }
          }
    );
    const page = await client.getDelegations(
      {
        byDelegate: '0x' + 'DD'.repeat(20),
        useCase: 2,
        collection: '0x' + 'CC'.repeat(20),
        live: true
      },
      { after: 'cursor-1', limit: 10 }
    );
    expect(page).toEqual({
      items: [
        {
          useCase: 2,
          delegate: '0x' + 'dd'.repeat(20),
          collection: '0x' + 'cc'.repeat(20),
          holder: '0x00',
          expired: false
        }
      ],
      next: 'cursor-2',
      read: stamp(9)
    });
    const read = calls.find((c) => path(c) !== '/v1/status')!;
    expect(path(read)).toBe('/v1/delegations/by-delegate/0x' + 'dd'.repeat(20));
    expect(Object.fromEntries(new URL(read.url).searchParams)).toEqual({
      useCase: '2',
      collection: '0x' + 'cc'.repeat(20),
      live: '1',
      after: 'cursor-1',
      limit: '10',
      height: '9',
      network: stamp(9).network
    });
    await client.getDelegations({ holder: '0x' + 'AA'.repeat(20) });
    await client.getDelegations({ byCollection: '0x' + 'BB'.repeat(20) });
    await client.getDelegations({ byUseCase: 997 });
    expect(
      calls
        .filter((c) => path(c) !== '/v1/status')
        .map(path)
        .slice(1)
    ).toEqual([
      '/v1/delegations/by-holder/0x' + 'aa'.repeat(20),
      '/v1/delegations/by-collection/0x' + 'bb'.repeat(20),
      '/v1/delegations/by-use-case/997'
    ]);
  });

  it('reads the membership of a day page by page', async () => {
    const { client, calls } = setup((call) =>
      path(call) === '/v1/status'
        ? status(9)
        : {
            status: 200,
            json: {
              read: stamp(9),
              data: {
                record: { day: 26 },
                wallets: [{ wallet: '0x1', principalId: '0x2' }]
              },
              next: null
            }
          }
    );
    const page = await client.listMembershipDayWallets(26, { limit: 5 });
    expect(page?.items).toEqual([{ wallet: '0x1', principalId: '0x2' }]);
    expect(path(calls[1])).toBe('/v1/membership/days/26/wallets');
  });

  it('follows the change feed by finalized height', async () => {
    const { client, calls: all } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(120),
          data: { from: 100, through: 119, blocks: [] },
          next: 120
        }
      }))
    );
    expect(
      await client.getChanges(100, {
        limit: 20,
        families: ['0x0102', '0x0120']
      })
    ).toEqual({
      from: 100,
      through: 119,
      blocks: [],
      next: '120',
      nextHeight: 120,
      atHead: false,
      network: '0x' + '22'.repeat(32)
    });
    const calls = reads(all);
    expect(path(calls[0])).toBe('/v1/feed');
    expect(param(calls[0], 'families')).toBe('0x0102,0x0120');
    expect(param(calls[0], 'height')).toBeNull();
  });

  it('passes a cursor inside a block back as given, and keeps the whole height', async () => {
    const block = (complete: boolean) => ({
      ...feedBlock(120, complete, complete ? 4096 : 0),
      records: [{ family: '0x0104', name: 'Profile', key: '0x01', value: '0x' }]
    });
    const answers = [
      {
        status: 200,
        json: {
          read: stamp(130),
          data: { from: 120, through: 119, blocks: [block(false)] },
          next: '120:4096'
        }
      },
      {
        status: 200,
        json: {
          read: stamp(130),
          data: { from: '120:4096', through: 120, blocks: [block(true)] },
          next: 121
        }
      },
      {
        status: 200,
        json: {
          read: stamp(130),
          data: { from: 131, through: 130, blocks: [] },
          next: 131
        }
      }
    ];
    const { client, calls: all } = setup(withStatus(() => answers.shift()!));
    const first = await client.getChanges(120, { families: ['0x0104'] });
    expect(first).toEqual(
      expect.objectContaining({
        next: '120:4096',
        nextHeight: 120,
        atHead: false
      })
    );
    const second = await client.getChanges(first.next, {
      families: ['0x0104']
    });
    expect(param(reads(all)[1], 'from')).toBe('120:4096');
    expect(second).toEqual(
      expect.objectContaining({ next: '121', nextHeight: 121, atHead: false })
    );
    expect((await client.getChanges(131)).atHead).toBe(true);
  });

  it.each([
    ['blocks that are not a list', 120, { through: 120, blocks: 'none' }, null],
    [
      'blocks out of order',
      120,
      { through: 121, blocks: [feedBlock(121), feedBlock(120)] },
      '122'
    ],
    [
      'a next inside a block the page does not end in',
      120,
      { through: 120, blocks: [feedBlock(120)] },
      '121:4096'
    ],
    [
      'a whole block past through',
      120,
      { through: 119, blocks: [feedBlock(120)] },
      '120'
    ],
    [
      'two blocks at one height',
      120,
      { through: 120, blocks: [feedBlock(120), feedBlock(120)] },
      '121'
    ],
    [
      'a cut block before the last',
      120,
      { through: 121, blocks: [feedBlock(120, false), feedBlock(121)] },
      '122'
    ],
    [
      'a cut block inside the heights given whole',
      120,
      { through: 121, blocks: [feedBlock(120), feedBlock(121, false)] },
      '121:3'
    ],
    [
      'a cut block named by a cursor in another block',
      120,
      { through: 119, blocks: [feedBlock(120, false)] },
      '125:3'
    ],
    [
      'a whole next that skips heights',
      120,
      { through: 119, blocks: [] },
      '125'
    ],
    [
      'a next behind the height asked from',
      136,
      { through: 130, blocks: [] },
      '131'
    ],
    [
      'a cut block with a whole next',
      120,
      { through: 119, blocks: [feedBlock(120, false)] },
      '120'
    ],
    [
      'a block below the height asked from',
      120,
      { through: 121, blocks: [feedBlock(100), feedBlock(121)] },
      '122'
    ],
    [
      'a block asked from whole that starts inside',
      120,
      { through: 120, blocks: [feedBlock(120, true, 4096)] },
      '121'
    ],
    [
      'the block asked from inside, from its start',
      '120:4096',
      { through: 120, blocks: [feedBlock(120)] },
      '121'
    ],
    [
      'another block where the one asked from inside should be',
      '120:4096',
      { through: 121, blocks: [feedBlock(121)] },
      '122'
    ],
    [
      'a cut block whose next does not move on',
      '120:5',
      { through: 119, blocks: [feedBlock(120, false, 5)] },
      '120:5'
    ],
    [
      'a cursor that is not one',
      120,
      { through: 119, blocks: [feedBlock(120, false)] },
      '120:abc'
    ],
    [
      'a height that is not a number',
      120,
      { through: 120, blocks: [{ ...feedBlock(120), height: '120' }] },
      '121'
    ],
    [
      'no height',
      120,
      { through: 120, blocks: [{ ...feedBlock(120), height: null }] },
      '121'
    ],
    [
      'records that are not a list',
      120,
      { through: 120, blocks: [{ ...feedBlock(120), records: null }] },
      '121'
    ],
    [
      'a record without its key',
      120,
      {
        through: 120,
        blocks: [
          { ...feedBlock(120), records: [{ family: '0x0104', value: '0x' }] }
        ]
      },
      '121'
    ],
    [
      'a record without its value',
      120,
      {
        through: 120,
        blocks: [{ ...feedBlock(120), records: [{ key: '0x01' }] }]
      },
      '121'
    ],
    [
      'a record whose value is not hex or null',
      120,
      {
        through: 120,
        blocks: [{ ...feedBlock(120), records: [{ key: '0x01', value: 5 }] }]
      },
      '121'
    ],
    [
      'a block that does not say whether it is whole',
      120,
      { through: 120, blocks: [{ ...feedBlock(120), complete: undefined }] },
      '121'
    ]
  ])('refuses a feed page with %s', async (_name, from, data, next) => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(130), data, next }
      }))
    );
    await expect(client.getChanges(from)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it.each([
    ['a cut block two past through', 120, 119, 121, '121:1', 0],
    [
      'a filtered cut block whose next is its start',
      '120:5',
      119,
      120,
      '120:5',
      5
    ],
    [
      'a filtered cut block whose next is behind it',
      '120:5',
      119,
      120,
      '120:4',
      5
    ]
  ])('refuses %s', async (_name, from, through, height, next, recordsFrom) => {
    const record = {
      family: '0x0104',
      name: 'Profile',
      key: '0x01',
      value: '0x'
    };
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(130),
          data: {
            through,
            blocks: [
              { ...feedBlock(height, false, recordsFrom), records: [record] }
            ]
          },
          next
        }
      }))
    );
    await expect(
      client.getChanges(from, { families: ['0x0104'] })
    ).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('takes a page from a node behind the height asked from, without moving back', async () => {
    const answers = [
      { through: 130, next: '136' },
      { through: 130, next: '136' }
    ];
    const { client } = setup(
      withStatus(() => {
        const answer = answers.shift()!;
        return {
          status: 200,
          json: {
            read: stamp(130),
            data: { through: answer.through, blocks: [] },
            next: answer.next
          }
        };
      })
    );
    expect(await client.getChanges(136)).toEqual(
      expect.objectContaining({ nextHeight: 136, atHead: true, next: 136 })
    );
    // Asked from inside a block it doesn't have yet: the height stays.
    expect(await client.getChanges('136:40')).toEqual(
      expect.objectContaining({ nextHeight: 136, atHead: true, next: '136:40' })
    );
  });

  it('checks a cut block against its records without a family filter', async () => {
    const records = [
      { family: '0x0104', name: 'Profile', key: '0x01', value: '0x' },
      { family: '0x0104', name: 'Profile', key: '0x02', value: '0x' }
    ];
    let next = '120:5';
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(130),
          data: {
            through: 119,
            blocks: [{ ...feedBlock(120, false), records }]
          },
          next
        }
      }))
    );
    // Five writes from 0 can't be two records: unless a filter left some out.
    await expect(client.getChanges(120)).rejects.toMatchObject({
      code: 'bad_answer'
    });
    expect((await client.getChanges(120, { families: ['0x0104'] })).next).toBe(
      '120:5'
    );
    next = '120:2';
    expect((await client.getChanges(120)).next).toBe('120:2');
  });

  it('refuses a cut block past its read height', async () => {
    const record = {
      family: '0x0104',
      name: 'Profile',
      key: '0x01',
      value: '0x'
    };
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(119),
          data: {
            through: 119,
            blocks: [{ ...feedBlock(120, false), records: [record] }]
          },
          next: '120:1'
        }
      }))
    );
    await expect(client.getChanges(120)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('refuses a feed page through a height past its read stamp', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(120),
          data: { through: 125, blocks: [] },
          next: '126'
        }
      }))
    );
    await expect(client.getChanges(120)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('reads at least at the height of a feed page read before', async () => {
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(995);
      if (path(call) === '/v1/feed') {
        return {
          status: 200,
          json: {
            read: stamp(1000),
            data: { through: 1000, blocks: [feedBlock(1000)] },
            next: '1001'
          }
        };
      }
      return {
        status: 200,
        json: {
          read: stamp(Number(param(call, 'height'))),
          data: echo(call),
          next: null
        }
      };
    });
    await client.getHead();
    await client.getChanges(990);
    // The page saw block 1000: the identity is read there, not at 995.
    await client.getIdentityByPrincipal(PA);
    const read = reads(calls).filter((it) => path(it) !== '/v1/feed');
    expect(read.map((it) => param(it, 'height'))).toEqual(['1000']);
  });

  it("gives the head at the height a feed page was read at, while it's cached", async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(995)
        : {
            status: 200,
            json: {
              read: stamp(1000),
              data: { through: 1000, blocks: [] },
              next: '1001'
            }
          }
    );
    expect((await client.getHead()).finalizedHeight).toBe(995);
    await client.getChanges(990);
    expect(await client.getHead()).toEqual(
      expect.objectContaining({
        finalizedHeight: 1000,
        nodeFinalizedHeight: 995,
        finalizedTime: stamp(1000).time
      })
    );
  });

  it('refuses a feed page of another chain than the cursor is of', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(130),
          data: { through: 120, blocks: [] },
          next: '121'
        }
      }))
    );
    await expect(
      client.getChanges(120, { network: OTHER_NETWORK })
    ).rejects.toMatchObject({ code: 'wrong_network' });
    expect(
      (await client.getChanges(120, { network: stamp(1).network })).nextHeight
    ).toBe(121);
  });

  it('refuses a cursor that is not one before asking', async () => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(client.getChanges('12:x')).rejects.toMatchObject({
      code: 'bad_request'
    });
    expect(calls).toHaveLength(0);
  });

  it('says the head is reached on an empty page through its start', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(130),
          data: { through: 120, blocks: [] },
          next: 121
        }
      }))
    );
    // Nothing past 120 yet, read from 120: 120 itself was given (empty).
    expect((await client.getChanges(120)).atHead).toBe(false);
    expect((await client.getChanges(121)).atHead).toBe(true);
  });

  it('refuses an answer read from another chain than the head', async () => {
    const { client, calls } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: { ...stamp(50), network: '0x' + '99'.repeat(32) },
              data: IDENTITY,
              next: null
            }
          }
    );
    await expect(client.getIdentityByHandle('alice')).rejects.toMatchObject({
      code: 'wrong_network'
    });
    await expect(client.getIdentityByHandle('alice')).rejects.toMatchObject({
      code: 'wrong_network'
    });
    expect(calls.filter((c) => path(c) !== '/v1/status')).toHaveLength(2);
  });

  it('refuses a feed page without a whole-height through', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(130), data: { blocks: [] }, next: null }
      }))
    );
    await expect(client.getChanges(120)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('throws gone when the feed no longer holds the height, asked up to the retries', async () => {
    const { client, calls } = setup(
      withStatus(() => ({
        status: 410,
        json: { read: stamp(1), error: { code: 'gone', message: 'from 50' } }
      }))
    );
    await expect(client.getChanges(1)).rejects.toMatchObject({ code: 'gone' });
    expect(reads(calls)).toHaveLength(3);
  });

  it('asks again when one node says gone: another may hold the height', async () => {
    let n = 0;
    const { client } = setup(
      withStatus(() =>
        n++ < 2
          ? {
              status: 410,
              json: { read: stamp(130), error: { code: 'gone', message: 'x' } }
            }
          : {
              status: 200,
              json: {
                read: stamp(130),
                data: { through: 120, blocks: [feedBlock(120)] },
                next: '121'
              }
            }
      )
    );
    expect((await client.getChanges(120)).nextHeight).toBe(121);
  });
});

describe('ChainGatewayClient status and unpinned routes', () => {
  it("reads a node that isn't ready from its 503 status, without retrying", async () => {
    const { client, calls } = setup(() => {
      const answer = status(10);
      return {
        status: 503,
        json: {
          ...answer.json,
          data: { ...answer.json.data, ready: false, notReady: 'head behind' }
        }
      };
    });
    const head = await client.getHead();
    expect(head).toEqual(
      expect.objectContaining({
        finalizedHeight: 10,
        ready: false,
        notReady: 'head behind'
      })
    );
    expect(calls).toHaveLength(1);
    expect((await client.getHead(true)).ready).toBe(false);
  });

  it('retries a 503 status without a state, then throws starting', async () => {
    const { client, calls } = setup(() => ({
      status: 503,
      json: {
        data: {
          api: '1',
          node: 'rc',
          ready: false,
          notReady: 'no chain state yet',
          head: null,
          finalized: null,
          pinnable: null
        }
      }
    }));
    await expect(client.getHead()).rejects.toMatchObject({
      code: 'starting',
      status: 503,
      message: expect.stringContaining('no chain state yet')
    });
    expect(calls).toHaveLength(3);
  });

  it('says a ready node is ready', async () => {
    const { client } = setup(() => status(10));
    expect(await client.getHead()).toEqual(
      expect.objectContaining({ ready: true, notReady: null })
    );
  });

  it('reads the family table without a read stamp', async () => {
    const { client, calls } = setup(() => ({
      status: 200,
      json: { data: { families: [{ family: '0x0104', name: 'Profile' }] } }
    }));
    expect(await client.getFeedFamilies()).toEqual({
      families: [{ family: '0x0104', name: 'Profile' }]
    });
    expect(calls.map(path)).toEqual(['/v1/feed/families']);
  });

  it('reads the level ranking unpinned', async () => {
    const ranking = { rankedAt: 9, count: 1, rows: [] };
    const { client, calls } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(1000), data: ranking, next: 'cursor' }
      }))
    );
    const answer = await client.getLevelRanking({ after: 'a', limit: 5 });
    expect(answer.data).toEqual(ranking);
    expect(answer.next).toBe('cursor');
    const read = reads(calls)[0];
    expect(path(read)).toBe('/v1/identities/by-level');
    expect(param(read, 'height')).toBeNull();
    expect(param(read, 'at')).toBeNull();
    expect(param(read, 'after')).toBe('a');
  });

  it('refuses a ranking from a node behind the height already read', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: stamp(990),
          data: { rankedAt: 990, count: 0, rows: [] },
          next: null
        }
      }))
    );
    await client.getHead();
    await expect(client.getLevelRanking()).rejects.toMatchObject({
      code: 'height_gone'
    });
  });

  it('refuses a read of the head at a height', async () => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(
      client.read('/v1/levels/0x01', {}, { at: 'head', height: 3 })
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('reads many wallets again at a fresh height when one is gone', async () => {
    let finalized = 50;
    const wallet = '0x' + '01'.repeat(20);
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(finalized);
      if (param(call, 'height') === '50') {
        finalized = 51;
        return {
          status: 409,
          json: {
            read: stamp(51),
            error: { code: 'height_gone', message: 'x' }
          }
        };
      }
      return {
        status: 200,
        json: { read: stamp(51), data: { [wallet]: IDENTITY }, next: null }
      };
    });
    expect(await client.getIdentitiesByWallets([wallet])).toEqual({
      [wallet]: IDENTITY
    });
    expect(reads(calls).map((it) => param(it, 'height'))).toEqual(['50', '51']);
  });
});

describe('ChainGatewayClient retries and errors', () => {
  it("keeps a proxy's error status code for a page that isn't JSON", async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 502,
        bytes: Buffer.from('<html>bad gateway</html>')
      }))
    );
    await expect(client.getLevel(P01, { height: 3 })).rejects.toMatchObject({
      code: 'http_502',
      status: 502
    });
  });

  it('retries 503 and network errors, honouring Retry-After', async () => {
    let n = 0;
    const { client, calls, sleeps } = setup(
      withStatus(() => {
        n++;
        if (n === 1)
          return {
            status: 503,
            json: { error: { code: 'busy', message: 'busy' } },
            headers: { 'retry-after': '1' }
          };
        if (n === 2) return new Error('socket hang up');
        return {
          status: 200,
          json: { read: stamp(3), data: { level: 1 }, next: null }
        };
      })
    );
    expect(await client.getLevel(P01, { height: 3 })).toEqual({ level: 1 });
    expect(reads(calls)).toHaveLength(3);
    expect(sleeps[0]).toBe(1_000);
    expect(sleeps[1]).toBeGreaterThanOrEqual(400);
  });

  it('reads the proxy rate limit answer and retries it', async () => {
    let n = 0;
    const { client, calls } = setup(
      withStatus(() =>
        ++n === 1
          ? {
              status: 429,
              json: { error: 'rate_limited', message: 'slow down' },
              headers: { 'retry-after': '2' }
            }
          : {
              status: 200,
              json: { read: stamp(3), data: { level: 2 }, next: null }
            }
      )
    );
    expect(await client.getLevel(P01, { height: 3 })).toEqual({ level: 2 });
    expect(reads(calls)).toHaveLength(2);
  });

  it('gives up after its retries with the last error', async () => {
    const { client, calls } = setup(() => ({
      status: 504,
      json: { error: { code: 'timeout', message: 'slow' } }
    }));
    await expect(client.getLevel(P01, { height: 3 })).rejects.toMatchObject({
      code: 'timeout',
      status: 504
    });
    expect(calls).toHaveLength(3);
  });

  it('does not retry a refusal', async () => {
    const { client, calls } = setup(() => ({
      status: 400,
      json: { read: stamp(1), error: { code: 'bad_request', message: 'no' } }
    }));
    const error = await client
      .getLevel(P01, { height: 3 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChainGatewayError);
    expect(error).toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls).toHaveLength(1);
  });
});

describe('ChainGatewayClient writes', () => {
  it('drafts and relays signed operations', async () => {
    const { client, calls: all } = setup(
      withStatus((call) =>
        path(call) === '/v1/draft'
          ? {
              status: 200,
              json: {
                read: stamp(5, 'head'),
                data: joinDraft()
              }
            }
          : {
              status: 200,
              json: {
                read: stamp(5, 'head'),
                data: { txId: '0x' + 'cd'.repeat(32), accepted: true }
              }
            }
      )
    );
    const draft = await client.getDraft(JOIN_REQUEST);
    expect(draft.opName).toBe('IDENTITY_JOIN');
    const result = await client.submit({
      unsigned: '0x00',
      signatures: [{ role: 0, keyType: 1, sig: '0x' + 'ee'.repeat(65) }],
      txId: '0x' + 'cd'.repeat(32)
    });
    expect(result).toEqual({ txId: '0x' + 'cd'.repeat(32), accepted: true });
    const calls = reads(all);
    expect(calls.map((c) => [c.method, path(c)])).toEqual([
      ['POST', '/v1/draft'],
      ['POST', '/v1/submit']
    ]);
    expect(JSON.parse(String(calls[1].body))).toEqual({
      unsigned: '0x00',
      signatures: [{ role: 0, keyType: 1, sig: '0x' + 'ee'.repeat(65) }]
    });
    expect(calls[1].headers['content-type']).toBe('application/json');
  });

  it.each([
    ['another code', { opType: 0x0102 }, true],
    ['another name', { opType: 'IDENTITY_LEAVE' }, true],
    ['another hex code', { opType: '0x0102' }, true],
    ['its code', { opType: 0x010f }, false],
    ['its name in another case', { opType: 'identity_join' }, false],
    ['its hex code', { opType: '0x010F' }, false],
    [
      'less work reserved than given',
      { opType: 0x010f, maxWork: 600000 },
      true
    ],
    ['the work given', { opType: 0x010f, maxWork: 500000 }, false]
  ])(
    'checks a draft against the request: %s',
    async (_name, asked, refused) => {
      const { client } = setup(
        withStatus(() => ({
          status: 200,
          json: { read: stamp(5, 'head'), data: joinDraft() }
        }))
      );
      const draft = client.getDraft({ ...JOIN_REQUEST, ...asked });
      if (refused) {
        await expect(draft).rejects.toMatchObject({ code: 'bad_answer' });
      } else {
        expect((await draft).opName).toBe('IDENTITY_JOIN');
      }
    }
  );

  it.each([
    [
      'another principal',
      joinDraft({
        envelope: { networkId: stamp(1).network, header: { principal: P01 } }
      }),
      JOIN_REQUEST
    ],
    [
      'another signer',
      joinDraft({
        signatures: [
          { role: 0, signer: JOINER },
          { role: 4, signer: JOINER }
        ]
      }),
      JOIN_REQUEST
    ],
    [
      'another joining wallet',
      joinDraft({
        signatures: [
          { role: 0, signer: WALLET1 },
          { role: 4, signer: WALLET1 }
        ]
      }),
      JOIN_REQUEST
    ],
    [
      'no joining wallet',
      joinDraft({ signatures: [{ role: 0, signer: WALLET1 }] }),
      JOIN_REQUEST
    ],
    [
      'another chain',
      joinDraft({
        envelope: { networkId: OTHER_NETWORK, header: { principal: PA } }
      }),
      JOIN_REQUEST
    ],
    [
      'another chain to sign for',
      joinDraft({ typedData: { domain: { salt: OTHER_NETWORK } } }),
      JOIN_REQUEST
    ],
    [
      'another grant for the session key',
      joinDraft({
        opType: 0x0101,
        opName: 'IDENTITY_CREATE',
        envelope: {
          networkId: stamp(1).network,
          header: { principal: PA, keyId: P01, authRef: P02 }
        },
        signatures: [{ role: 0, keyType: 2, signer: null }]
      }),
      {
        opType: 'IDENTITY_CREATE',
        principal: PA,
        keyType: 2,
        keyId: P01,
        authRef: P03,
        body: {}
      }
    ],
    [
      'a principal where none was given',
      joinDraft({ opType: 0x0101, opName: 'IDENTITY_CREATE' }),
      { opType: 'IDENTITY_CREATE', signer: WALLET1, body: {} }
    ],
    [
      'another session key',
      joinDraft({
        opType: 0x0101,
        opName: 'IDENTITY_CREATE',
        envelope: {
          networkId: stamp(1).network,
          header: { principal: PA, keyId: P02, authRef: P03 }
        },
        signatures: [{ role: 0, keyType: 2, signer: null }]
      }),
      {
        opType: 'IDENTITY_CREATE',
        principal: PA,
        keyType: 2,
        keyId: P01,
        authRef: P03,
        body: {}
      }
    ]
  ])('refuses a draft of %s than asked', async (_name, data, request) => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(5, 'head'), data }
      }))
    );
    await expect(client.getDraft(request)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('takes a draft of principal zero, and of a session key, as asked', async () => {
    let data: unknown = joinDraft({
      opType: 0x0101,
      opName: 'IDENTITY_CREATE',
      envelope: {
        networkId: stamp(1).network,
        header: { principal: ZERO_PRINCIPAL }
      },
      signatures: [{ role: 0, keyType: 1, signer: WALLET1 }]
    });
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(5, 'head'), data }
      }))
    );
    expect(
      (
        await client.getDraft({
          opType: 'IDENTITY_CREATE',
          signer: WALLET1,
          body: {}
        })
      ).opName
    ).toBe('IDENTITY_CREATE');
    data = joinDraft({
      opType: 0x0101,
      opName: 'IDENTITY_CREATE',
      envelope: {
        networkId: stamp(1).network,
        header: { principal: PA, keyId: P01, authRef: P03 }
      },
      signatures: [{ role: 0, keyType: 2, signer: null }]
    });
    expect(
      (
        await client.getDraft({
          opType: 'IDENTITY_CREATE',
          principal: PA,
          keyType: 2,
          keyId: P01,
          authRef: P03,
          body: {}
        })
      ).opName
    ).toBe('IDENTITY_CREATE');
  });

  it.each([
    [
      "the node's pool timing out",
      {
        status: 504,
        json: { error: { code: 'timeout', message: 'ask GET /v1/tx' } }
      }
    ],
    ['a 502 on the way', { status: 502, json: { error: 'bad_gateway' } }],
    ['a lost connection', new Error('socket hang up')]
  ])(
    'never sends a submit again after %s: the outcome is unknown',
    async (_name, reply) => {
      const { client, calls } = setup(withStatus(() => reply as never));
      await expect(
        client.submit({ signed: '0x00', txId: TX })
      ).rejects.toMatchObject({ code: 'outcome_unknown', txId: TX });
      expect(reads(calls)).toHaveLength(1);
    }
  );

  it('sends a submit again when the node surely did not take it', async () => {
    let n = 0;
    const refused = Object.assign(new Error('connect ECONNREFUSED'), {
      cause: { code: 'ECONNREFUSED' }
    });
    const { client, calls } = setup(
      withStatus(() => {
        n++;
        if (n === 1) {
          return {
            status: 503,
            json: {
              error: {
                code: 'busy',
                message: "the node's pool is busy; try again"
              }
            }
          };
        }
        if (n === 2) return refused;
        return {
          status: 200,
          json: {
            read: stamp(5, 'head'),
            data: { txId: TX, accepted: true }
          }
        };
      })
    );
    expect(await client.submit({ signed: '0x00', txId: TX })).toEqual({
      txId: TX,
      accepted: true
    });
    expect(reads(calls)).toHaveLength(3);
    // The txId is not sent.
    expect(JSON.parse(String(reads(calls)[2].body))).toEqual({
      signed: '0x00'
    });
  });

  it('names the txId of a submit the chain refused', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 422,
        json: {
          read: stamp(5, 'head'),
          error: {
            code: 'inadmissible',
            message: `0x0201 BAD_SIGNATURE, detail 1 (txId ${TX})`
          }
        }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({
      code: 'inadmissible',
      txId: TX
    });
  });

  it.each([
    ['no gateway URL', {}],
    ['a gateway URL that is not one', { CHAIN_GATEWAY_URL: 'not a url' }]
  ])(
    'throws not_configured for a submit with %s, never an unknown outcome',
    async (_name, env) => {
      let sent = 0;
      const client = new ChainGatewayClient(() => ({
        ...chainGatewayConfigFromEnv(env),
        fetchImpl: async () => {
          sent++;
          throw new Error('not sent');
        }
      }));
      await expect(
        client.submit({ signed: '0x00', txId: TX })
      ).rejects.toMatchObject({
        code: 'not_configured'
      });
      expect(sent).toBe(0);
    }
  );

  it.each([
    [
      'a user name and password',
      { CHAIN_GATEWAY_URL: 'https://user:secret@gateway.test' }
    ],
    ['a user name', { CHAIN_GATEWAY_URL: 'https://user@gateway.test' }],
    [
      'a key with a line break',
      {
        CHAIN_GATEWAY_URL: BASE,
        CHAIN_GATEWAY_SERVICE_KEY: 'ab' + String.fromCharCode(10) + 'cd'
      }
    ],
    [
      'a key past ASCII',
      {
        CHAIN_GATEWAY_URL: BASE,
        CHAIN_GATEWAY_SERVICE_KEY: 'ab' + String.fromCharCode(0x100)
      }
    ],
    [
      'a key with a space',
      { CHAIN_GATEWAY_URL: BASE, CHAIN_GATEWAY_SERVICE_KEY: 'ab cd' }
    ]
  ])('refuses settings with %s as not configured', (_name, env) => {
    expect(() => chainGatewayConfigFromEnv(env)).toThrow(
      expect.objectContaining({ code: 'not_configured' })
    );
  });

  it('takes a plain service key', () => {
    expect(
      chainGatewayConfigFromEnv({
        CHAIN_GATEWAY_URL: BASE,
        CHAIN_GATEWAY_SERVICE_KEY: ' key-1_2.3~ '
      }).serviceKey
    ).toBe('key-1_2.3~');
  });

  it('takes a 502 whose body says bad_request as an unknown outcome', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 502,
        json: { error: { code: 'bad_request', message: 'upstream said so' } }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: TX })
    ).rejects.toMatchObject({
      code: 'outcome_unknown',
      txId: TX
    });
  });

  it('refuses a TDH list page whose rows are not a list', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: { day: 3, rows: null }, next: null }
        }),
        10
      )
    );
    await expect(
      client.getTdh({ day: 3, list: 'wallets' }, { height: 10 })
    ).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('refuses a submit without its txId before sending', async () => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(
      client.submit({ signed: '0x00', txId: '0x01' })
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('reports a submit taken as another transaction as an unknown outcome', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(5, 'head'), data: { txId: TX, accepted: true } }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({ code: 'outcome_unknown', txId: TX });
  });

  it('treats a 200 submit without an affirmative acceptance as unknown', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { read: stamp(5, 'head'), data: { txId: TX, accepted: false } }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: TX })
    ).rejects.toMatchObject({
      code: 'outcome_unknown',
      txId: TX
    });
  });

  it.each([
    ['body_too_large', 413],
    ['head_too_large', 431]
  ])('takes a %s refusal of a submit as not taken', async (code, status) => {
    const { client } = setup(
      withStatus(() => ({
        status,
        json: { error: { code, message: 'request too large' } }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: TX })
    ).rejects.toMatchObject({
      code,
      txId: TX
    });
  });

  it.each([
    ['unauthorized', 401],
    ['forbidden', 403],
    ['bad_path', 400],
    ['bad_body', 400],
    ['method_not_allowed', 405],
    ['unsupported_media_type', 415]
  ])(
    "takes the gateway's own %s refusal of a submit as not taken",
    async (code, status) => {
      const { client } = setup(
        withStatus(() => ({
          status,
          json: { error: code, message: 'refused here' }
        }))
      );
      await expect(
        client.submit({ signed: '0x00', txId: TX })
      ).rejects.toMatchObject({
        code,
        txId: TX
      });
    }
  );

  it('refuses a draft or submit answer without its read stamp', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: { data: { txId: '0x' + 'cd'.repeat(32), accepted: true } }
      }))
    );
    // Taken by the node, by all it says: never a refusal, but unknown.
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({
      code: 'outcome_unknown',
      txId: '0x' + 'cd'.repeat(32)
    });
    await expect(
      client.getDraft({ opType: 'IDENTITY_JOIN', body: {} })
    ).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('refuses a draft or submit answer with a stamp it cannot read', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: { ...stamp(5, 'head'), height: 'five' },
          data: { txId: '0x' + 'cd'.repeat(32), accepted: true }
        }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({
      code: 'outcome_unknown',
      txId: '0x' + 'cd'.repeat(32)
    });
  });

  it('refuses a draft or submit answered by another chain', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 200,
        json: {
          read: { ...stamp(5, 'head'), network: OTHER_NETWORK },
          data: { txId: '0x' + 'cd'.repeat(32), accepted: true }
        }
      }))
    );
    await client.getHead();
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({
      code: 'outcome_unknown',
      txId: '0x' + 'cd'.repeat(32)
    });
    await expect(
      client.getDraft({ opType: 'IDENTITY_JOIN', body: {} })
    ).rejects.toMatchObject({ code: 'wrong_network' });
  });

  it('takes an accepted submit without asking for the status', async () => {
    const { client, calls } = setup((call) =>
      path(call) === '/v1/status'
        ? {
            status: 503,
            json: {
              data: {
                ready: false,
                notReady: 'starting',
                head: null,
                finalized: null
              }
            }
          }
        : {
            status: 200,
            json: {
              read: stamp(5, 'head'),
              data: { txId: TX, accepted: true }
            }
          }
    );
    expect(await client.submit({ signed: '0x00', txId: TX })).toEqual({
      txId: TX,
      accepted: true
    });
    expect(calls.map(path)).toEqual(['/v1/submit']);
  });

  it('throws inadmissible with the chain code', async () => {
    const { client } = setup(
      withStatus(() => ({
        status: 422,
        json: {
          read: stamp(5, 'head'),
          error: {
            code: 'inadmissible',
            message: '0x0201 BAD_SIGNATURE, detail 1'
          }
        }
      }))
    );
    await expect(
      client.submit({ signed: '0x00', txId: '0x' + 'cd'.repeat(32) })
    ).rejects.toMatchObject({
      code: 'inadmissible',
      status: 422,
      message: expect.stringContaining('BAD_SIGNATURE')
    });
  });
});

describe('profile documents', () => {
  const doc = Buffer.from('a profile document');
  const cid = '0x01551220' + createHash('sha256').update(doc).digest('hex');

  it('names a CID in base32 as the store does', () => {
    // RFC 4648 test vector: "foobar" is MZXW6YTBOI.
    expect(cidPath('0x' + Buffer.from('foobar').toString('hex'))).toBe(
      'bmzxw6ytboi'
    );
  });

  it('checks the bytes against a raw sha2-256 CID', () => {
    expect(bytesMatchCid(cid, doc)).toBe(true);
    expect(bytesMatchCid(cid, Buffer.from('another'))).toBe(false);
  });

  it('checks a sha2-256 CID of any codec, and no other hash', () => {
    const digest = createHash('sha256').update(doc).digest('hex');
    // dag-json (0x0129, a two-byte varint) and dag-cbor (0x71).
    expect(bytesMatchCid('0x01a9021220' + digest, doc)).toBe(true);
    expect(bytesMatchCid('0x01711220' + digest, doc)).toBe(true);
    expect(bytesMatchCid('0x01711220' + digest, Buffer.from('x'))).toBe(false);
    // sha2-512 (0x13), a short digest, CIDv0-like.
    expect(bytesMatchCid('0x01551340' + digest + digest, doc)).toBe(false);
    expect(bytesMatchCid('0x015512' + '1f' + digest.slice(2), doc)).toBe(false);
    expect(bytesMatchCid('0x1220' + digest, doc)).toBe(false);
    // A 31-byte digest under a 32-byte length, and trailing bytes.
    expect(bytesMatchCid('0x01551220' + digest.slice(2), doc)).toBe(false);
    expect(bytesMatchCid('0x01551220' + digest + '00', doc)).toBe(false);
    // CID version 2.
    expect(bytesMatchCid('0x02551220' + digest, doc)).toBe(false);
  });

  it('refuses to fetch a document whose CID names another hash', async () => {
    const { client, calls } = setup(() => ({ status: 200, bytes: doc }));
    await expect(
      client.getDocument('0x01551340' + '00'.repeat(64))
    ).rejects.toMatchObject({ code: 'bad_request' });
    // A sha2-256 CID with bytes after its digest names no document.
    await expect(
      client.getDocument('0x01551220' + '00'.repeat(33))
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('fetches a document once and checks it', async () => {
    const { client, calls } = setup(() => ({ status: 200, bytes: doc }));
    const first = await client.getProfileDoc(
      cid.toUpperCase().replace('0X', '0x')
    );
    expect(first).toEqual(doc);
    first!.fill(0);
    // The cache keeps its own copy and hands out copies.
    const second = await client.getProfileDoc(cid);
    expect(second).toEqual(doc);
    second!.fill(0);
    expect(await client.getProfileDoc(cid)).toEqual(doc);
    expect(calls).toHaveLength(1);
    expect(path(calls[0])).toBe(`/v1/docs/${cidPath(cid)}`);
  });

  it('refuses a document that does not match its CID', async () => {
    const { client } = setup(() => ({
      status: 200,
      bytes: Buffer.from('tampered')
    }));
    await expect(client.getProfileDoc(cid)).rejects.toMatchObject({
      code: 'cid_mismatch'
    });
  });

  it.each([
    [
      "the proxy's not_found",
      {
        error: 'not_found',
        message: 'this store holds no document with that CID'
      }
    ],
    [
      "the edge's not_found",
      { error: { code: 'not_found', message: 'not a CID this store holds' } }
    ]
  ])('answers null for %s', async (_name, json) => {
    const { client } = setup(() => ({ status: 404, json }));
    expect(await client.getProfileDoc(cid)).toBeNull();
  });

  it("answers null for the bucket's NoSuchKey", async () => {
    const { client } = setup(() => ({
      status: 404,
      bytes: Buffer.from(
        '<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>'
      )
    }));
    expect(await client.getProfileDoc(cid)).toBeNull();
  });

  it.each([
    [
      "the gateway's own route miss",
      { error: 'not_found', message: 'no such route on this gateway' }
    ],
    ['an empty 404', undefined],
    ['a 404 of another kind', { error: 'no_route', message: 'x' }]
  ])('refuses %s for a document', async (_name, json) => {
    const { client } = setup(() => ({ status: 404, json }));
    await expect(client.getProfileDoc(cid)).rejects.toMatchObject({
      code: 'bad_answer',
      status: 404
    });
  });

  it('uploads nothing over service access: not available here', async () => {
    const { client, calls } = setup(() => new Error('not asked'));
    await expect(client.putDocument(doc)).rejects.toMatchObject({
      code: 'not_available'
    });
    expect(calls).toHaveLength(0);
  });

  it('reads a CID in hex or in base32 text', () => {
    expect(cidHex(cidPath(cid))).toBe(cid);
    expect(cidHex(cid.slice(2))).toBe(cid);
    expect(cidHex(cid.toUpperCase().replace('0X', '0x'))).toBe(cid);
    expect(rawCidHexOf(doc)).toBe(cid);
    for (const bad of [
      '',
      'b',
      '0x',
      '0x0155',
      cidPath(cid).toUpperCase(),
      'zabc',
      'b1',
      `${cidPath(cid)}!junk`
    ]) {
      expect(() => cidHex(bad)).toThrow(ChainGatewayError);
    }
  });

  it('fetches any document by its base32 CID', async () => {
    const { client, calls } = setup(() => ({ status: 200, bytes: doc }));
    expect(await client.getDocument(cidPath(cid))).toEqual(doc);
    expect(await client.getProfileDoc(cid)).toEqual(doc);
    expect(calls).toHaveLength(1);
  });

  it('refuses a document larger than the store holds', async () => {
    const huge = Buffer.alloc(2 * 1024 * 1024 + 1);
    const { client } = setup(() => ({ status: 200, bytes: huge }));
    await expect(client.getDocument(rawCidHexOf(huge))).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('refuses a document by its length before reading it', async () => {
    const { client } = setup(() => ({
      status: 200,
      bytes: Buffer.from('never read'),
      headers: { 'content-length': String(2 * 1024 * 1024 + 1) }
    }));
    await expect(
      client.getDocument(rawCidHexOf(Buffer.from('x')))
    ).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('stops reading a streamed document past the cap', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let given = 0;
    let cancelled = false;
    const client = new ChainGatewayClient(() => ({
      baseUrl: BASE,
      serviceKey: null,
      timeoutMs: 1_000,
      retries: 0,
      headTtlMs: 2_000,
      cacheEntries: 10,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => {
          throw new Error('read whole');
        },
        body: {
          getReader: () => ({
            read: async () =>
              given++ < 5
                ? { done: false, value: chunk }
                : { done: true, value: undefined },
            cancel: async () => {
              cancelled = true;
            }
          })
        }
      })
    }));
    await expect(
      client.getDocument(rawCidHexOf(Buffer.from('x')))
    ).rejects.toMatchObject({ code: 'bad_answer' });
    expect(given).toBe(3);
    expect(cancelled).toBe(true);
  });

  it('refuses an answer over its byte cap', async () => {
    const { client } = setup(() => ({
      status: 200,
      json: status(10).json,
      headers: { 'content-length': String(17 * 1024 * 1024) }
    }));
    await expect(client.getHead()).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it('does not cache a document larger than a profile document', async () => {
    const big = Buffer.alloc(524_289, 7);
    const bigCid = rawCidHexOf(big);
    const { client, calls } = setup(() => ({ status: 200, bytes: big }));
    await client.getDocument(bigCid);
    await client.getDocument(bigCid);
    expect(calls).toHaveLength(2);
  });
});

describe('document cache', () => {
  it('drops the old value when a key is set to one too heavy to keep', () => {
    const cache = new LruCache<Buffer>(10, (it) => it.length, 10);
    cache.set('a', Buffer.alloc(4));
    cache.set('a', Buffer.alloc(11));
    expect(cache.get('a')).toBeUndefined();
  });

  it('weighs a document set twice once', () => {
    const cache = new LruCache<Buffer>(10, (it) => it.length, 10);
    cache.set('a', Buffer.alloc(4));
    cache.set('a', Buffer.alloc(4));
    cache.set('b', Buffer.alloc(4));
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('b')).toBeDefined();
  });

  it('drops the oldest documents past its total bytes', () => {
    const cache = new LruCache<Buffer>(10, (it) => it.length, 10);
    cache.set('a', Buffer.alloc(4));
    cache.set('b', Buffer.alloc(4));
    cache.set('c', Buffer.alloc(4));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeDefined();
    cache.set('d', Buffer.alloc(11));
    expect(cache.get('d')).toBeUndefined();
    expect(cache.size).toBe(2);
  });
});

describe('import and membership history', () => {
  const P = '0x' + 'ab'.repeat(32);
  const W = '0x' + '01'.repeat(20);

  it('reads the import entry of an identity, and null when none', async () => {
    const entry = {
      principalId: P,
      legacyId: '00000000-0000-4000-8000-000000000001',
      handle: 'alice',
      wallets: [W],
      primary: W,
      profileDocCid: '0x01551220' + '33'.repeat(32),
      xtdh: '0'
    };
    const { client, calls } = setup((call) => {
      if (path(call) === '/v1/status') return status(50);
      return path(call).endsWith(`${P}/imported`)
        ? { status: 200, json: { read: stamp(50), data: entry, next: null } }
        : {
            status: 404,
            json: {
              read: stamp(50),
              error: { code: 'not_found', message: 'none' }
            }
          };
    });
    expect(
      await client.getImportedIdentity(P.toUpperCase().replace('0X', '0x'))
    ).toEqual(entry);
    expect(await client.getImportedIdentity('0x' + 'cd'.repeat(32))).toBeNull();
    expect(calls.some((it) => param(it, 'height') === '50')).toBe(true);
  });

  it("reads a wallet's binding history with its ranges, to its read height", async () => {
    const history = {
      wallet: W,
      changes: [
        { height: 3, principalId: P.toUpperCase().replace('0X', '0x') },
        { height: 9, principalId: null },
        { height: 60, principalId: P }
      ],
      ranges: [
        [1, 20],
        [30, 70],
        [75, 80]
      ]
    };
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : { status: 200, json: { read: stamp(50), data: history, next: null } }
    );
    // Only the first range is kept, exact from the wallet's first change.
    expect(await client.getMembershipWalletHistory(W)).toEqual({
      wallet: W,
      changes: [
        { height: 3, principalId: P },
        { height: 9, principalId: null }
      ],
      ranges: [[3, 20]],
      readHeight: 50
    });
    // From its start when no wallet was bound before it.
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 2 }))
        ?.ranges
    ).toEqual([[1, 20]]);
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 0 }))
        ?.ranges
    ).toEqual([[3, 20]]);
    // A feed starting at the import's start loaded that block's state: not
    // from its start.
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 1 }))
        ?.ranges
    ).toEqual([[3, 20]]);
  });

  it('keeps nothing of a history past its read height', async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: stamp(50),
              data: {
                wallet: W,
                changes: [
                  { height: 3, principalId: P },
                  { height: 60, principalId: null }
                ],
                ranges: [[1, 70]]
              },
              next: null
            }
          }
    );
    expect(await client.getMembershipWalletHistory(W)).toEqual({
      wallet: W,
      changes: [{ height: 3, principalId: P }],
      ranges: [[3, 50]],
      readHeight: 50
    });
  });

  it('is exact only from the first change of a feed that began after a binding', async () => {
    // Bound to P at 50; this node's feed began at 500 and saw it unbound at 700.
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(900)
        : {
            status: 200,
            json: {
              read: stamp(900),
              data: {
                wallet: W,
                changes: [{ height: 700, principalId: null }],
                ranges: [[500, 900]]
              },
              next: null
            }
          }
    );
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 10 }))
        ?.ranges
    ).toEqual([[700, 900]]);
  });

  it('gives no range for a wallet with no change, unless none was bound before the feed', async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(900)
        : {
            status: 200,
            json: {
              read: stamp(900),
              data: { wallet: W, changes: [], ranges: [[500, 900]] },
              next: null
            }
          }
    );
    expect((await client.getMembershipWalletHistory(W))?.ranges).toEqual([]);
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 600 }))
        ?.ranges
    ).toEqual([[500, 900]]);
  });

  it('gives no range when the read height is below the feed', async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(900)
        : {
            status: 200,
            json: {
              read: stamp(Number(param(call, 'height'))),
              data: { wallet: W, changes: [], ranges: [[500, 900]] },
              next: null
            }
          }
    );
    expect(
      await client.getMembershipWalletHistory(W, {
        height: 400,
        noBindingsBefore: 600
      })
    ).toEqual({ wallet: W, changes: [], ranges: [], readHeight: 400 });
  });

  it('drops the changes after a gap in the feed', async () => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: stamp(50),
              data: {
                wallet: W,
                changes: [
                  { height: 3, principalId: P },
                  { height: 35, principalId: null }
                ],
                ranges: [
                  [1, 20],
                  [30, 50]
                ]
              },
              next: null
            }
          }
    );
    expect(await client.getMembershipWalletHistory(W)).toEqual({
      wallet: W,
      changes: [{ height: 3, principalId: P }],
      ranges: [[3, 20]],
      readHeight: 50
    });
  });

  it('reads a history again at the same height after its ranges grow', async () => {
    let to = 40;
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: stamp(50),
              data: { wallet: W, changes: [], ranges: [[1, to]] },
              next: null
            }
          }
    );
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 2 }))
        ?.ranges
    ).toEqual([[1, 40]]);
    to = 50;
    expect(
      (await client.getMembershipWalletHistory(W, { noBindingsBefore: 2 }))
        ?.ranges
    ).toEqual([[1, 50]]);
  });

  it("reads a wallet's leaving and a handle's reservation as the node writes them", async () => {
    const left = { leftMs: 1_764_000_000_000, from: P };
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: stamp(50),
              data: path(call).startsWith('/v1/handles/')
                ? {
                    handle: 'alice',
                    valid: true,
                    available: false,
                    status: 'reserved',
                    principalId: P,
                    since: 4,
                    reservedUntil: '1764000000000'
                  }
                : { wallet: W, principalId: null, leftAt: left },
              next: null
            }
          }
    );
    const wallet = await client.getMembershipWallet(W);
    expect(wallet?.leftAt?.leftMs).toBe(left.leftMs);
    expect(wallet?.leftAt?.from).toBe(P);
    const handle = await client.getHandle('alice');
    const until: string | null | undefined = handle?.reservedUntil;
    expect(until).toBe('1764000000000');
  });

  it('answers null for a history it does not have, and no ranges as none', async () => {
    const answers = [
      {
        status: 404,
        json: { read: stamp(50), error: { code: 'not_found', message: 'none' } }
      },
      {
        status: 200,
        json: {
          read: stamp(50),
          data: { wallet: '0x' + '02'.repeat(20), changes: [] },
          next: null
        }
      }
    ];
    const { client } = setup((call) =>
      path(call) === '/v1/status' ? status(50) : answers.shift()!
    );
    expect(await client.getMembershipWalletHistory(W)).toBeNull();
    expect(
      await client.getMembershipWalletHistory('0x' + '02'.repeat(20))
    ).toEqual(
      expect.objectContaining({ changes: [], ranges: [], readHeight: 50 })
    );
  });

  it.each([
    ['a renamed principal field', [{ height: 3, principal: P }]],
    ['a principal that is not one', [{ height: 3, principalId: '0x12' }]],
    ['a height that is not one', [{ height: 'x', principalId: P }]],
    [
      'heights out of order',
      [
        { height: 9, principalId: P },
        { height: 3, principalId: null }
      ]
    ],
    ['no changes at all', undefined],
    ['a height that is null', [{ height: null, principalId: null }]],
    [
      'two changes at one height',
      [
        { height: 3, principalId: P },
        { height: 3, principalId: null }
      ]
    ]
  ])('refuses a history with %s', async (_name, changes) => {
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: stamp(50),
              data: { wallet: W, changes, ranges: [[1, 50]] },
              next: null
            }
          }
    );
    await expect(client.getMembershipWalletHistory(W)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it.each([
    ['a range that is not two heights', { ranges: [[1, 2, 3]] }],
    ['a range that ends before it starts', { ranges: [[9, 4]] }],
    ['a range that ends one before it starts', { ranges: [[5, 4]] }],
    ['a range to infinity', { ranges: [[1, 'Infinity']] }],
    ['a range below zero', { ranges: [[-5, 3]] }],
    ['ranges that are not a list', { ranges: 'all' }],
    ['another wallet', { wallet: '0x' + '02'.repeat(20) }],
    ['no read height', { read: { ...stamp(50), height: undefined } }]
  ])('refuses a history answer with %s', async (_name, change) => {
    const { read: readChange, ...dataChange } = change as {
      read?: unknown;
      [key: string]: unknown;
    };
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(50)
        : {
            status: 200,
            json: {
              read: readChange ?? stamp(50),
              data: {
                wallet: W,
                changes: [{ height: 3, principalId: P }],
                ranges: [[1, 50]],
                ...dataChange
              },
              next: null
            }
          }
    );
    await expect(client.getMembershipWalletHistory(W)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });
});

describe('configuration', () => {
  it('reads the environment', () => {
    expect(
      chainGatewayConfigFromEnv({
        CHAIN_GATEWAY_URL: 'https://gateway.test/',
        CHAIN_GATEWAY_SERVICE_KEY: ' key ',
        CHAIN_GATEWAY_RETRIES: '5',
        CHAIN_GATEWAY_TIMEOUT_MS: 'x'
      })
    ).toEqual({
      baseUrl: 'https://gateway.test',
      serviceKey: 'key',
      timeoutMs: 10_000,
      retries: 5,
      headTtlMs: 2_000,
      cacheEntries: 10_000
    });
  });

  it('never takes a timeout of 0', () => {
    expect(
      chainGatewayConfigFromEnv({
        CHAIN_GATEWAY_URL: BASE,
        CHAIN_GATEWAY_TIMEOUT_MS: '0'
      }).timeoutMs
    ).toBe(10_000);
  });

  it('fails at first use, not at import, without a URL', async () => {
    const client = new ChainGatewayClient(() => chainGatewayConfigFromEnv({}));
    await expect(client.getHead()).rejects.toMatchObject({
      code: 'not_configured'
    });
  });
});

describe('LruCache', () => {
  it('drops the least recently used entry', () => {
    const cache = new LruCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.size).toBe(2);
  });
});

describe("an identity's control and a wallet's own rules", () => {
  const P = '0x' + 'ab'.repeat(32);
  const W = '0x' + '01'.repeat(20);
  const control = (over: Record<string, unknown> = {}) => ({
    principalId: P,
    controlRule: true,
    decides: true,
    policyInForce: false,
    tdhDay: 20_794,
    wallets: [
      { wallet: W, standing: 'senior' },
      { wallet: '0x' + '02'.repeat(20), standing: 'probation' }
    ],
    seniors: 1,
    atOnceSigners: 1,
    memberChangeDelayMs: 604_800_000,
    pending: [
      {
        changeId: '0x' + '07'.repeat(32),
        kind: 'join',
        proposer: W,
        wallet: '0x' + '03'.repeat(20),
        policyMembers: null,
        dueMs: 1_764_604_800_000
      },
      {
        changeId: '0x' + '08'.repeat(32),
        kind: 'firstPolicy',
        proposer: W,
        policyMembers: 2,
        dueMs: 1_764_604_800_000
      }
    ],
    lapsed: [],
    ...over
  });
  const notFound = (code: string) => ({
    status: 404,
    json: { read: stamp(50, 'head'), error: { code, message: 'none' } }
  });

  it("reads an identity's control at the head, and null when no identity has that id", async () => {
    const { client, calls } = setup(
      withStatus(
        (call) =>
          path(call) === `/v1/identities/${P}/control`
            ? {
                status: 200,
                json: { read: stamp(50, 'head'), data: control(), next: null }
              }
            : notFound('not_found'),
        50
      )
    );
    expect(
      await client.getIdentityControl(P.toUpperCase().replace('0X', '0x'))
    ).toEqual({ ...control(), readHeight: 50 });
    const asked = calls.find((it) => path(it).endsWith('/control'))!;
    expect(param(asked, 'at')).toBe('head');
    expect(param(asked, 'height')).toBeNull();
    expect(await client.getIdentityControl('0x' + 'cd'.repeat(32))).toBeNull();
  });

  it('gives the height its read stamp says the control was read at', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(53, 'head'), data: control(), next: null }
        }),
        50
      )
    );
    const read = await client.getIdentityControl(P);
    expect(read?.readHeight).toBe(53);
  });

  it('refuses a control answer without its read stamp: none comes back without the height it was read at', async () => {
    const { client } = setup(
      withStatus(
        () => ({ status: 200, json: { data: control(), next: null } }),
        50
      )
    );
    await expect(client.getIdentityControl(P)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it.each([
    ["another identity's", { principalId: '0x' + 'cd'.repeat(32) }],
    ['no control flag', { controlRule: undefined }],
    [
      'a standing it does not know',
      {
        wallets: [{ wallet: W, standing: 'elder' }]
      }
    ],
    ['a count that is not one', { seniors: -1 }],
    ['pending changes that are not a list', { pending: {} }],
    [
      'a pending change without its due time',
      {
        pending: [{ changeId: '0x01', kind: 'join', proposer: W, wallet: W }]
      }
    ]
  ])('refuses a control answer with %s', async (_name, over) => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(50, 'head'), data: control(over), next: null }
        }),
        50
      )
    );
    await expect(client.getIdentityControl(P)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it("reads a wallet's own rules at the head, and null when it has none", async () => {
    const rules = { wallet: W, policy: { threshold: 2 }, seq: 3 };
    const { client, calls } = setup(
      withStatus(
        (call) =>
          path(call) === `/v1/wallets/${W}`
            ? {
                status: 200,
                json: { read: stamp(50, 'head'), data: rules, next: null }
              }
            : notFound('no_rules'),
        50
      )
    );
    expect(
      await client.getWalletRules(W.toUpperCase().replace('0X', '0x'))
    ).toEqual(rules);
    expect(
      param(calls.find((it) => path(it) === `/v1/wallets/${W}`)!, 'at')
    ).toBe('head');
    expect(await client.getWalletRules('0x' + '02'.repeat(20))).toBeNull();
  });

  it("refuses a wallet's rules of another wallet, and a 404 that does not say it has none", async () => {
    const other = setup(
      withStatus(
        () => ({
          status: 200,
          json: {
            read: stamp(50, 'head'),
            data: { wallet: '0x' + '02'.repeat(20), policy: {} },
            next: null
          }
        }),
        50
      )
    );
    await expect(other.client.getWalletRules(W)).rejects.toMatchObject({
      code: 'bad_answer'
    });
    // A 404 of the node that isn't no_rules: not taken as "none".
    const missing = setup(
      withStatus(() => ({ status: 404, json: { message: 'no route' } }), 50)
    );
    await expect(missing.client.getWalletRules(W)).rejects.toMatchObject({
      code: 'bad_answer',
      status: 404
    });
    const unstamped = setup(
      withStatus(() => ({ status: 404, json: { error: 'no_rules' } }), 50)
    );
    await expect(unstamped.client.getWalletRules(W)).rejects.toMatchObject({
      code: 'bad_answer',
      status: 404
    });
  });
});

describe('ChainGatewayClient handle limits', () => {
  const RULES = {
    claimWaitDays: 30,
    minLength: 5,
    minTdh: '1000',
    seasonDays: 30,
    shortNamesOpen: false
  };

  /** The rules route answering `reply` (a head read). */
  function rulesRoute(reply: () => Reply) {
    return setup(
      withStatus((call) =>
        path(call) === '/v1/handle-rules'
          ? reply()
          : { status: 500, json: { error: 'unexpected' } }
      )
    );
  }

  it('reads the handle rules at the head and keeps them a minute', async () => {
    const { client, calls, advance } = rulesRoute(() => ({
      status: 200,
      json: { read: stamp(5, 'head'), data: RULES, next: null }
    }));
    expect(await client.getHandleRules()).toEqual(RULES);
    advance(59_999);
    expect(await client.getHandleRules()).toEqual(RULES);
    expect(reads(calls)).toHaveLength(1);
    expect(param(reads(calls)[0], 'at')).toBe('head');
    expect(param(reads(calls)[0], 'height')).toBeNull();
    advance(1);
    await client.getHandleRules();
    expect(reads(calls)).toHaveLength(2);
    client.clearCache();
    await client.getHandleRules();
    expect(reads(calls)).toHaveLength(3);
  });

  const LEVEL_RULES = {
    minTdh: null,
    seasonDays: 0,
    minLevel: 6,
    claimWaitDays: 7,
    shortNamesOpen: false,
    minLength: 5,
    testPrefix: 't-',
    testDisplayPrefix: 'T-',
    testMinSuffix: 8,
    testMaxSuffix: 13
  } as const;

  it('switches from TDH to Level rules when the head cache expires', async () => {
    let current: unknown = RULES;
    const { client, advance } = rulesRoute(() => ({
      status: 200,
      json: { read: stamp(5, 'head'), data: current, next: null }
    }));
    expect(await client.getHandleRules()).toEqual(RULES);
    current = LEVEL_RULES;
    advance(60000);
    expect(await client.getHandleRules()).toEqual(LEVEL_RULES);
  });

  it.each([
    { ...RULES, minTdh: null },
    { ...RULES, minLevel: 6 },
    { ...LEVEL_RULES, minLevel: -1 },
    { ...LEVEL_RULES, minLevel: '6' },
    { ...LEVEL_RULES, testMinSuffix: 0 },
    { ...LEVEL_RULES, seasonDays: 30 }
  ])('retries malformed handle rules %#', async (invalid) => {
    let current: unknown = invalid;
    const { client } = rulesRoute(() => ({
      status: 200,
      json: { read: stamp(5, 'head'), data: current, next: null }
    }));
    await expect(client.getHandleRules()).rejects.toMatchObject({
      code: 'bad_answer'
    });
    current = LEVEL_RULES;
    expect(await client.getHandleRules()).toEqual(LEVEL_RULES);
  });

  it('reads no rules before rule version 8 as null', async () => {
    const { client } = rulesRoute(() => ({
      status: 200,
      json: { read: stamp(5, 'head'), data: null, next: null }
    }));
    expect(await client.getHandleRules()).toBeNull();
  });

  it("throws not_held for an older node's missing route, kept for no one", async () => {
    const { client, calls } = rulesRoute(() => ({
      status: 404,
      json: {
        read: stamp(5),
        error: { code: 'not_found', message: 'no such route' }
      }
    }));
    await expect(client.getHandleRules()).rejects.toMatchObject({
      code: 'not_held',
      status: 404
    });
    await expect(client.getHandleRules()).rejects.toMatchObject({
      code: 'not_held'
    });
    expect(reads(calls)).toHaveLength(2);
  });

  it('refuses rules it cannot read', async () => {
    const { client } = rulesRoute(() => ({
      status: 200,
      json: {
        read: stamp(5, 'head'),
        data: { ...RULES, minTdh: 1000 },
        next: null
      }
    }));
    await expect(client.getHandleRules()).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  /** A free handle; read `for` an identity, with `claim`. */
  function handleRoute(claim: Record<string, unknown>) {
    return setup(
      withStatus(
        (call) => ({
          status: 200,
          json: {
            read: stamp(10),
            data: {
              handle: 'alice_2',
              valid: true,
              available: true,
              status: 'free',
              ...(param(call, 'for')
                ? { claimable: claim.eligible, handleClaim: claim }
                : {})
            },
            next: null
          }
        }),
        10
      )
    );
  }

  const CLAIM = {
    eligible: false,
    seasonedTdh: '250',
    minTdh: '1000',
    nextClaimAt: null,
    shortNamesOpen: false,
    reason: 'tdh'
  };

  it('reads a handle for an identity', async () => {
    const { client, calls } = handleRoute(CLAIM);
    expect(
      await client.getHandle('alice_2', { for: PA.toUpperCase() })
    ).toMatchObject({ claimable: false, handleClaim: CLAIM });
    expect(param(reads(calls)[0], 'for')).toBe(PA);
    expect(path(reads(calls)[0])).toBe('/v1/handles/alice_2');
    // Without `for`, the handle alone, read apart from the identity's.
    const plain = await client.getHandle('alice_2');
    expect(plain?.handleClaim).toBeUndefined();
    expect(param(reads(calls)[1], 'for')).toBeNull();
    // A pinned answer for the identity is kept.
    await client.getHandle('alice_2', { for: PA });
    expect(reads(calls)).toHaveLength(2);
  });

  it('rechecks an unchecked Level at the same height and caches the definitive result', async () => {
    const claim = {
      ...CLAIM,
      eligible: true,
      minTdh: null,
      seasonedTdh: null,
      minLevel: 6,
      level: null,
      testEligible: true,
      reason: 'level_unchecked'
    };
    const { client, calls } = handleRoute(claim);
    const read = () => client.getHandle('alice_2', { for: PA });
    expect(await read()).toMatchObject({
      handleClaim: { reason: 'level_unchecked' }
    });
    Object.assign(claim, { eligible: false, level: 5, reason: 'level' });
    expect(await read()).toMatchObject({
      claimable: false,
      handleClaim: { reason: 'level' }
    });
    await read();
    expect(reads(calls)).toHaveLength(2);
  });

  it('asks again when the node could not read the TDH', async () => {
    const { client, calls } = handleRoute({
      ...CLAIM,
      eligible: true,
      seasonedTdh: null,
      reason: 'tdh_unchecked'
    });
    await client.getHandle('alice_2', { for: PA });
    await client.getHandle('alice_2', { for: PA });
    expect(reads(calls)).toHaveLength(2);
  });

  it.each([
    ['a number for a TDH', { seasonedTdh: 250 }],
    ['no eligibility', { eligible: 'no' }],
    ['a date that is not a time', { nextClaimAt: '2027-01-08' }],
    ['a reason that is not a word', { reason: 5 }]
  ])('refuses a claim with %s', async (_name, over) => {
    const { client } = handleRoute({ ...CLAIM, ...over });
    await expect(
      client.getHandle('alice_2', { for: PA })
    ).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it("takes a newer node's reason for the caller to read", async () => {
    const { client } = handleRoute({ ...CLAIM, reason: 'later' });
    expect(
      (await client.getHandle('alice_2', { for: PA }))?.handleClaim?.reason
    ).toBe('later');
  });

  it('refuses a principal id that is not one, asking nothing', async () => {
    const { client, calls } = handleRoute(CLAIM);
    await expect(
      client.getHandle('alice_2', { for: '0x1234' })
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });
});

describe('proxy TDH grants', () => {
  const GRANT = '0x' + 'dd'.repeat(32);
  const OTHER_GRANT = '0x' + 'ee'.repeat(32);
  const grant = (grantId: string) => ({
    grantId,
    index: 0,
    grantor: PA,
    grantee: { kind: 'wallet', principalId: null, wallet: WALLET1 },
    status: 'active'
  });
  const notFound = (message: string) => () => ({
    status: 404,
    json: { read: stamp(10), error: { code: 'not_found', message } }
  });

  it('reads one grant by its id', async () => {
    const { client, calls } = setup(
      withStatus(
        (call) => ({
          status: 200,
          json: {
            read: stamp(10),
            data: grant(decodeURIComponent(path(call).split('/')[4] ?? '')),
            next: null
          }
        }),
        10
      )
    );
    expect(await client.getPtdhGrant('0x' + 'DD'.repeat(32))).toEqual(
      grant(GRANT)
    );
    expect(reads(calls).map(path)).toEqual([`/v1/ptdh/grants/${GRANT}`]);
  });

  it('reads a grant to an identity', async () => {
    const toIdentity = {
      ...grant(GRANT),
      grantee: { kind: 'identity', principalId: PA, wallet: null }
    };
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: toIdentity, next: null }
        }),
        10
      )
    );
    expect(await client.getPtdhGrant(GRANT)).toEqual(toIdentity);
  });

  it('answers null when the node has no such grant', async () => {
    const { client } = setup(
      withStatus(
        notFound(
          'no grant has that id (it never existed, or it ended and settled)'
        ),
        10
      )
    );
    expect(await client.getPtdhGrant(GRANT)).toBeNull();
  });

  it('refuses a node without the route, never as no grant', async () => {
    const { client } = setup(withStatus(notFound('no such route'), 10));
    await expect(client.getPtdhGrant(GRANT)).rejects.toMatchObject({
      code: 'not_held',
      status: 404
    });
  });

  it('refuses an answer of another grant', async () => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: { read: stamp(10), data: grant(OTHER_GRANT), next: null }
        }),
        10
      )
    );
    await expect(client.getPtdhGrant(GRANT)).rejects.toMatchObject({
      code: 'bad_answer'
    });
  });

  it.each([
    ['no grantor', { grantor: undefined }],
    ['a grantor that is not a principal id', { grantor: '0x1234' }],
    ['no grantee', { grantee: null }],
    ['a grantee of another kind', { grantee: { kind: 'group' } }],
    [
      "a grantee whose wallet isn't one",
      { grantee: { kind: 'wallet', principalId: null, wallet: 7 } }
    ],
    [
      "a grantee whose principal id isn't one",
      { grantee: { kind: 'identity', principalId: 'carol', wallet: null } }
    ],
    [
      'an identity grantee without a principal id',
      { grantee: { kind: 'identity', principalId: null, wallet: WALLET1 } }
    ],
    [
      'a wallet grantee without a wallet',
      { grantee: { kind: 'wallet', principalId: PA, wallet: null } }
    ]
  ])('refuses a grant with %s as bad_answer', async (_name, fields) => {
    const { client } = setup(
      withStatus(
        () => ({
          status: 200,
          json: {
            read: stamp(10),
            data: { ...grant(GRANT), ...fields },
            next: null
          }
        }),
        10
      )
    );
    await expect(client.getPtdhGrant(GRANT)).rejects.toMatchObject({
      code: 'bad_answer',
      message: expect.stringContaining(
        'a grant whose grantor or grantee cannot be read'
      )
    });
  });

  it.each([
    ['an empty grant id', ''],
    ['a short grant id', '0xab'],
    ['a wallet for a grant id', WALLET1]
  ])('refuses %s before asking', async (_name, grantId) => {
    const { client, calls } = setup(withStatus(() => new Error('not asked')));
    await expect(client.getPtdhGrant(grantId)).rejects.toMatchObject({
      code: 'bad_request'
    });
    expect(calls).toHaveLength(0);
  });
});

describe('completed display branch', () => {
  const network = stamp(1).network;
  const finalized = { height: 6, root: '0x' + '33'.repeat(32) };
  const read = { ...stamp(7, 'head'), finalizedHeight: 6, headHeight: 7 };
  const block = {
    height: 7,
    slot: 17,
    root: read.root,
    time: read.time,
    recordsFrom: 0,
    complete: true,
    final: false,
    parentRoot: finalized.root,
    records: []
  };
  const page = {
    from: 5,
    through: 7,
    finalized,
    head: { height: 7, root: read.root },
    blocks: [block]
  };
  const make = (data: unknown) =>
    setup((call) =>
      path(call) === '/v1/status'
        ? status(6)
        : { status: 200, json: { read, data, next: '7' } }
    );
  it('returns the complete branch, including empty blocks, uncached', async () => {
    const { client, calls } = make(page);
    for (let i = 0; i < 2; i++)
      expect((await client.getCompletedChanges(5, { network })).head).toEqual([
        block
      ]);
    expect(calls.filter((call) => call.url.includes('at=head'))).toHaveLength(
      2
    );
  });
  it.each([
    ['wallet', WALLET1, { wallets: [WALLET1] }, { wallets: [] }],
    ['handle', 'alpha', { handle: 'alpha' }, { handle: 'beta' }]
  ] as const)(
    'verifies the exact completed %s and preserves its stamp',
    async (kind, key, data, wrong) => {
      const ask = (value: unknown, next: string | null = null) =>
        setup((call) =>
          path(call) === '/v1/status'
            ? status(6)
            : {
                status: 200,
                json: { read, data: value, next }
              }
        ).client.getCompletedIdentityRead(kind, key, network);
      await expect(ask(data)).resolves.toMatchObject({ read, data });
      await expect(ask(wrong)).rejects.toThrow();
      await expect(ask(data, 'incomplete')).rejects.toThrow();
    }
  );

  it('does not use identity scores from a stale node or a finalized response', async () => {
    const principal = '0x' + '44'.repeat(32);
    const makeIdentity = (floor: number, stampValue: unknown) =>
      setup((call) =>
        path(call) === '/v1/status'
          ? status(floor)
          : {
              status: 200,
              json: { read: stampValue, data: { principalId: principal } }
            }
      ).client.getCompletedIdentity(principal, network);
    await expect(makeIdentity(6, read)).resolves.toEqual({
      principalId: principal
    });
    await expect(makeIdentity(8, read)).rejects.toThrow();
    await expect(
      makeIdentity(6, { ...read, at: 'finalized' })
    ).rejects.toThrow();
  });
  it('pins completed identity finality while allowing a head rollback', async () => {
    const principalId = '0x' + '44'.repeat(32);
    let current = { ...stamp(10, 'head'), headHeight: 10, finalizedHeight: 8 };
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(6)
        : { status: 200, json: { read: current, data: { principalId } } }
    );
    const lookup = () => client.getCompletedIdentity(principalId, network);
    await expect(lookup()).resolves.toEqual({ principalId });
    expect(await client.getHead()).toMatchObject({
      finalizedHeight: 8,
      finalizedTime: null
    });
    current = { ...stamp(9, 'head'), headHeight: 9, finalizedHeight: 8 };
    await expect(lookup()).resolves.toEqual({ principalId });
    current = read;
    await expect(lookup()).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('only pins the finalized height of a fully validated branch', async () => {
    let data = { ...page, blocks: [{ ...block, complete: false }] };
    const { client } = setup((call) =>
      path(call) === '/v1/status'
        ? status(5)
        : { status: 200, json: { read, data, next: '7' } }
    );
    const lookup = () => client.getCompletedChanges(5, { network });
    await expect(lookup()).rejects.toThrow();
    expect((await client.getHead()).finalizedHeight).toBe(5);
    data = page;
    await expect(lookup()).resolves.toMatchObject({ head: [block] });
    expect(await client.getHead()).toMatchObject({
      finalizedHeight: 6,
      finalizedTime: null
    });
  });

  it('discards a partial page', async () => {
    expect(
      (
        await make({ ...page, head: undefined }).client.getCompletedChanges(5, {
          network
        })
      ).head
    ).toBeNull();
  });
  it.each([
    { parentRoot: read.root },
    { root: finalized.root },
    { complete: false },
    { final: true }
  ])('rejects a broken branch %j', async (patch) => {
    await expect(
      make({
        ...page,
        blocks: [{ ...block, ...patch }]
      }).client.getCompletedChanges(5, { network })
    ).rejects.toThrow();
  });
});
