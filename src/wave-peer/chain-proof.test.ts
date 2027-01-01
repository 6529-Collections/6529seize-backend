import type { PeerChainInput } from './chain-proof';

const mockId = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const address = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const mockUuid = (n: number) =>
  '12345678-9876-4321-8123-' + n.toString(16).padStart(12, '0');
const actor = (n: number) => ({
  wallet: address(n),
  profileId: mockUuid(n),
  principalId: mockId(n)
});
const mockInput: PeerChainInput = {
  waveUuid: mockUuid(710),
  waveChainId: mockId(731),
  creatorPrincipalId: mockId(901),
  actors: [actor(1), actor(2)]
};
const base = Date.now() - 5000;

function fresh() {
  const stamp = (head: boolean) => ({
    at: head ? 'head' : 'finalized',
    network: mockId(999),
    height: head ? 100 : 94,
    headHeight: 100,
    finalizedHeight: 94,
    slot: head ? 201 : 192,
    time: head ? base : base - 108000,
    root: head ? mockId(500) : mockId(494)
  });
  return {
    api: '1',
    node: 'fixture',
    ready: true,
    ruleVersion: 18,
    head: stamp(true),
    finalized: stamp(false)
  };
}
function policy() {
  return {
    waveId: mockInput.waveChainId,
    controller: mockInput.creatorPrincipalId,
    origin: 'legacy',
    type: 'chat',
    status: 'open',
    legacyId: mockInput.waveUuid,
    membersOnly: false,
    readGroup: { groupId: mockId(0), version: 0 },
    postGroup: { groupId: mockId(0), version: 0 },
    adminGroup: { groupId: mockId(92), version: 0 },
    policyHash: mockId(893),
    policyVersion: 1,
    metadataCid: '0x01551220'
  };
}

type Mutation = (row: Record<string, unknown>) => void;
let mockBefore = fresh();
let mockAfter = fresh();
let mockWave = policy();
let mockCalls = 0;
let mockBatches: number[] = [];
let mockNetwork: string | null = mockId(999);
let mockActor: Mutation | null = null;
let mockFault = '';
let mockHeadOnly = true;
let mockVersion = 0;
// The closing status read of the next this-many attempts shows a new head.
let mockMoves = 0;
// The next gateway reads fail with these [status, code] pairs, in order.
let mockGatewayErrors: [number | null, string][] = [];
// A 'late' fault holds reads made after this many status reads.
let mockLateAfter = 0;
const mockLogger = { info: jest.fn(), warn: jest.fn() };

const mockCapture = jest.fn();

jest.mock('@/logging', () => ({ Logger: { get: () => mockLogger } }));
jest.mock('@/sentry.context', () => ({
  captureMessageAtMostEvery: (...args: unknown[]) => mockCapture(...args)
}));

jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  expectedChainNetwork: () => mockNetwork
}));
jest.mock('@/chain-gateway/chain-gateway.client', () => {
  class ChainGatewayError extends Error {
    constructor(
      message: string,
      readonly status: number | null,
      readonly code: string,
      readonly path: string
    ) {
      super(message);
      Object.setPrototypeOf(this, new.target.prototype);
    }
  }
  return {
    ChainGatewayError,
    identityReadsGatewayConfigFromEnv: () => ({ timeoutMs: 3000 }),
    ChainGatewayClient: class {
      async getStatus() {
        if (++mockCalls % 2) return mockBefore;
        if (mockMoves > 0) {
          mockMoves--;
          return {
            ...mockAfter,
            head: { ...mockAfter.head, root: mockId(224) }
          };
        }
        return mockAfter;
      }
      async getHead(force: boolean) {
        if (force !== true) throw Error('uncached head required');
        const { network, height, time } = mockBefore.finalized;
        return {
          network,
          ready: mockFault !== 'unready',
          headHeight: 100,
          finalizedHeight: height,
          nodeFinalizedHeight: mockFault === 'floor' ? 93 : height,
          finalizedTime: time
        };
      }
      async read(
        path: string,
        query: { wallets?: string },
        options: { at?: string; height?: number; network: string }
      ) {
        const head = options.at === 'head';
        const read = { ...(head ? mockBefore.head : mockBefore.finalized) };
        if (
          options.network !== mockNetwork ||
          (head ? options.height !== undefined : options.height !== 94)
        ) {
          throw Error('unbound read');
        }
        if (mockFault === 'exception') throw Error('gone');
        const failed = mockGatewayErrors.shift();
        if (failed) throw new ChainGatewayError('failed', ...failed, path);
        if (mockFault === 'late' && mockCalls > mockLateAfter)
          await new Promise<void>((resolve) => setTimeout(resolve, 2200));
        if (mockFault === 'root' && head) read.root = mockId(1000);
        if (mockFault === 'network' && !head) read.network = mockId(1000);
        if (mockFault === 'height' && !head) read.height--;
        const next = mockFault === 'partial' ? 'more' : null;
        if (path === '/v1/waves/' + mockInput.waveChainId) {
          const data = { ...mockWave };
          if (head && mockVersion) data.policyVersion = mockVersion;
          return { read, next, data };
        }
        if (path !== '/v1/identities/by-wallets' || !query.wallets)
          throw Error('route');
        const rows: Record<string, unknown> = {};
        const wallets = query.wallets.split(',');
        mockBatches.push(wallets.length);
        for (const w of wallets) {
          const n = Number(w);
          const row: Record<string, unknown> = {
            kind: 'person',
            status: 'active',
            mergedInto: null,
            wallets: [w],
            legacyId: mockUuid(n),
            principalId: mockId(n)
          };
          if (mockHeadOnly === head && n === 2) mockActor?.(row);
          if (mockFault !== 'omitted' || n !== 2) rows[w] = row;
        }
        return { read, next, data: rows };
      }
    }
  };
});

async function verify(x = mockInput) {
  const { verifyPeerChain } = await import('./chain-proof');
  return verifyPeerChain(x);
}
async function prove(x = mockInput) {
  const { provePeerChain } = await import('./chain-proof');
  return provePeerChain(x);
}

beforeEach(() => {
  mockBefore = fresh();
  mockAfter = fresh();
  mockWave = policy();
  mockCalls = 0;
  mockBatches = [];
  mockNetwork = mockId(999);
  mockActor = null;
  mockFault = '';
  mockHeadOnly = true;
  mockVersion = 0;
  mockMoves = 0;
  mockGatewayErrors = [];
  mockLateAfter = 0;
  mockLogger.info.mockClear();
  mockLogger.warn.mockClear();
  mockCapture.mockClear();
});

test('one commitment covers the public Wave, independent of audience size', async () => {
  const binding = await verify({ ...mockInput, actors: [] });
  expect(binding).toMatch(/^0x[0-9a-f]{64}$/);
  const actors = Array.from({ length: 129 }, (_, i) => actor(i + 1));
  expect(await verify({ ...mockInput, actors })).toBe(binding);
  expect(mockBatches).toEqual([36, 36, 36, 21, 36, 36, 36, 21]);
  expect(
    await verify({ ...mockInput, actors: actors.concat(actor(130)) })
  ).toBeNull();
  expect(await verify({ ...mockInput, actors: [actor(1), actor(1)] })).toBe(
    binding
  );
  expect(
    await verify({
      ...mockInput,
      actors: [actor(1), { ...actor(2), wallet: address(1) }]
    })
  ).toBeNull();
  mockWave.metadataCid = '0x0102';
  const changed = await verify();
  expect(changed).toMatch(/^0x[0-9a-f]{64}$/);
  expect(changed).not.toBe(binding);
});

test('production rule and governance are bound to the same view', async () => {
  const old = await verify();
  mockBefore.ruleVersion = mockAfter.ruleVersion = 19;
  const next = await verify();
  expect(next).toMatch(/^0x[0-9a-f]{64}$/);
  expect(next).not.toBe(old);
  mockAfter.ruleVersion = 18;
  expect(await verify()).toBeNull();
  mockBefore.ruleVersion = mockAfter.ruleVersion = 20;
  expect(await verify()).toBeNull();
});

for (const [key, value] of Object.entries({
  principalId: mockId(8),
  legacyId: mockUuid(9),
  wallets: [address(1)],
  kind: 'shared',
  status: 'held',
  mergedInto: mockId(7)
})) {
  test('reject identity change on either side: ' + key, async () => {
    mockActor = (row) => {
      row[key] = value;
    };
    expect(await verify()).toBeNull();
    mockHeadOnly = false;
    expect(await verify()).toBeNull();
  });
}

for (const [key, value] of Object.entries({
  waveId: mockId(66),
  controller: mockId(67),
  legacyId: mockUuid(54),
  origin: 'native',
  status: 'closed',
  type: 'other',
  membersOnly: true,
  readGroup: { groupId: mockId(0), version: 1 },
  postGroup: { groupId: mockId(9), version: 0 }
})) {
  test('reject changed Wave: ' + key, async () => {
    Object.assign(mockWave, { [key]: value });
    expect(await verify()).toBeNull();
  });
}
for (const fault of [
  'partial',
  'floor',
  'root',
  'network',
  'height',
  'exception',
  'unready',
  'omitted'
]) {
  test('reject incomplete evidence: ' + fault, async () => {
    mockFault = fault;
    expect(await verify()).toBeNull();
  });
}
test('reject movement, stale head, missing network and split policy', async () => {
  mockAfter.head.root = mockId(223);
  expect(await verify()).toBeNull();
  mockAfter = fresh();
  mockBefore.head.time = mockAfter.head.time = Date.now() - 60_000;
  expect(await verify()).toBeNull();
  mockBefore = fresh();
  mockAfter = fresh();
  mockVersion = 2;
  expect(await verify()).toBeNull();
  mockVersion = 0;
  mockNetwork = null;
  expect(await verify()).toBeNull();
});

it('rejects a recording or missing node even with a current timestamp', async () => {
  Object.assign(mockBefore, { frozen: true });
  expect(await verify()).toBeNull();
  mockBefore = fresh();
  Object.assign(mockBefore, { snapshot: {} });
  expect(await verify()).toBeNull();
  mockBefore = fresh();
  mockBefore.node = '';
  expect(await verify()).toBeNull();
});

it('releases at the overall deadline and ignores late reads', async () => {
  jest.useFakeTimers();
  try {
    mockFault = 'late';
    const proof = verify();
    await jest.advanceTimersByTimeAsync(1749);
    expect(mockCalls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(proof).resolves.toBeNull();
    await jest.advanceTimersByTimeAsync(500);
    expect(mockCalls).toBe(1);
    mockFault = '';
    await expect(verify()).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('asks once more when a block lands mid-proof, and proves the same commitment', async () => {
  const binding = await verify();
  expect(mockLogger.info).not.toHaveBeenCalled();
  mockCalls = 0;
  mockMoves = 1;
  expect(await prove()).toEqual({
    proof: binding,
    failures: ['moved'],
    retryable: false
  });
  expect(mockCalls).toBe(4);
  expect(mockLogger.info).toHaveBeenCalledWith(
    expect.stringContaining(
      '[PEER_CHAIN_PROOF] {"proved":true,"failures":["moved"]'
    )
  );
  expect(mockLogger.warn).not.toHaveBeenCalled();
});

test('asks only once more, and says a later request can pass', async () => {
  mockMoves = 2;
  expect(await prove()).toEqual({
    proof: null,
    failures: ['moved', 'moved'],
    retryable: true
  });
  expect(mockCalls).toBe(4);
  expect(mockLogger.warn).toHaveBeenCalledWith(
    expect.stringContaining(
      '[PEER_CHAIN_PROOF] {"proved":false,"failures":["moved","moved"],"retryable":true'
    )
  );
});

test('asks again after a gateway read times out, fails or meets a lagging node', async () => {
  const binding = await verify();
  const transient: [number | null, string][] = [
    [null, 'timeout'],
    [null, 'network'],
    [409, 'height_gone'],
    [429, 'rate_limited'],
    [503, 'unavailable']
  ];
  for (const failed of transient) {
    mockGatewayErrors = [failed];
    expect(await prove()).toEqual({
      proof: binding,
      failures: ['gateway'],
      retryable: false
    });
  }
  mockCalls = 0;
  mockGatewayErrors = [[400, 'bad_request']];
  expect(await prove()).toEqual({
    proof: null,
    failures: ['error'],
    retryable: false
  });
  expect(mockCalls).toBe(1);
});

test('does not ask again when the chain or the input refuses', async () => {
  const refusals: [() => void, string][] = [
    [() => (mockWave.status = 'closed'), 'policy'],
    [() => (mockFault = 'omitted'), 'identity'],
    [() => (mockBefore.ruleVersion = mockAfter.ruleVersion = 20), 'rule'],
    [() => (mockFault = 'partial'), 'status'],
    [() => (mockFault = 'exception'), 'error'],
    [() => (mockNetwork = null), 'config']
  ];
  for (const [refuse, failure] of refusals) {
    mockBefore = fresh();
    mockAfter = fresh();
    mockWave = policy();
    mockNetwork = mockId(999);
    mockFault = '';
    mockCalls = 0;
    refuse();
    expect(await prove()).toEqual({
      proof: null,
      failures: [failure],
      retryable: false
    });
    expect(mockCalls).toBeLessThanOrEqual(2);
  }
  mockNetwork = mockId(999);
  expect(
    await prove({
      ...mockInput,
      actors: [actor(1), { ...actor(2), wallet: address(1) }]
    })
  ).toEqual({ proof: null, failures: ['input'], retryable: false });
});

it('keeps a retry inside the overall deadline', async () => {
  jest.useFakeTimers();
  try {
    mockMoves = 1;
    mockFault = 'late';
    mockLateAfter = 2;
    const proof = prove();
    await jest.advanceTimersByTimeAsync(1750);
    await expect(proof).resolves.toEqual({
      proof: null,
      failures: ['moved', 'deadline'],
      retryable: true
    });
    expect(mockCalls).toBe(3);
    await jest.advanceTimersByTimeAsync(2200);
    expect(mockCalls).toBe(3);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('a stale head or a finalizing change is retryable later, not asked again now', async () => {
  mockBefore.head.time = mockAfter.head.time = Date.now() - 60_000;
  expect(await prove()).toEqual({
    proof: null,
    failures: ['stale'],
    retryable: true
  });
  expect(mockCalls).toBe(1);
  mockBefore = fresh();
  mockAfter = fresh();
  mockCalls = 0;
  mockVersion = 2;
  expect(await prove()).toEqual({
    proof: null,
    failures: ['unsettled'],
    retryable: true
  });
  expect(mockCalls).toBe(1);
});

test('tells Sentry once retryable failures run on for a minute with no proof between', async () => {
  const hex = /^0x[0-9a-f]{64}$/;
  expect(await verify()).toMatch(hex);
  mockMoves = 1000;
  const now = Date.now();
  jest.useFakeTimers({ now });
  try {
    for (let i = 0; i < 3; i++) expect((await prove()).retryable).toBe(true);
    // Three, but within a second.
    expect(mockCapture).not.toHaveBeenCalled();
    // A refusal for another reason neither starts nor ends it.
    mockMoves = 0;
    mockWave.status = 'closed';
    expect(await prove()).toMatchObject({ retryable: false });
    mockWave = policy();
    mockMoves = 1000;
    // A minute on, the head is stale as well: still retryable.
    jest.setSystemTime(now + 61_000);
    expect(await prove()).toMatchObject({ failures: ['stale'] });
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith(
      'wave-peer-chain-proof-outage',
      600_000,
      'Wave peer chain proof unavailable for over a minute',
      { failure: 'stale', proofs: '4' },
      now + 61_000
    );
    // Failures over two minutes apart are separate blips, not one outage.
    mockCapture.mockClear();
    for (let i = 1; i <= 3; i++) {
      jest.setSystemTime(now + 61_000 + i * 121_000);
      expect((await prove()).retryable).toBe(true);
    }
    expect(mockCapture).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
  // A proof ends it.
  mockMoves = 0;
  expect(await verify()).toMatch(hex);
  mockMoves = 1000;
  jest.useFakeTimers({ now: Date.now() + 61_000 });
  try {
    expect((await prove()).retryable).toBe(true);
  } finally {
    jest.useRealTimers();
  }
  expect(mockCapture).not.toHaveBeenCalled();
});
