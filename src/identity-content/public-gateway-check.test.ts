import {
  checkThroughGateways,
  DEFAULT_PUBLIC_GATEWAYS,
  sampleOf
} from './public-gateway-check';
import { rawCidOf } from './raw-cid';

const GOOD = Buffer.from('a made-up document');
const CID = rawCidOf(GOOD);
const OTHER = rawCidOf(Buffer.from('another made-up document'));

function respond(status: number, bytes = Buffer.alloc(0)) {
  return { ok: status === 200, status, buffer: async () => bytes };
}

describe('checkThroughGateways', () => {
  it('asks each gateway for the raw block until one gives matching bytes', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(respond(521))
      .mockResolvedValueOnce(respond(200, GOOD));

    const report = await checkThroughGateways([CID], {
      gateways: ['https://one.example', 'https://two.example/'],
      fetchImpl: fetchImpl as any
    });

    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      `https://one.example/ipfs/${CID}?format=raw`,
      `https://two.example/ipfs/${CID}?format=raw`
    ]);
    expect(fetchImpl.mock.calls[0][1].headers).toEqual({
      Accept: 'application/vnd.ipld.raw'
    });
    expect(report).toMatchObject({
      checked: 1,
      verified: 1,
      mismatched: 0,
      unreachable: 0
    });
    expect(report.byGateway['https://one.example'].failures).toEqual({
      '521': 1
    });
  });

  it('never counts bytes that do not match as verified', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(respond(200, GOOD));

    const report = await checkThroughGateways([OTHER], {
      gateways: ['https://one.example'],
      fetchImpl: fetchImpl as any
    });

    expect(report).toMatchObject({ verified: 0, mismatched: 1 });
    expect(report.mismatchedCids).toEqual([OTHER]);
  });

  it('names what no gateway gives', async () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const fetchImpl = jest.fn().mockRejectedValue(timeout);

    const report = await checkThroughGateways([CID, CID], {
      gateways: ['https://one.example'],
      fetchImpl: fetchImpl as any
    });

    expect(report).toMatchObject({ checked: 1, unreachable: 1 });
    expect(report.unreachableCids).toEqual([CID]);
    expect(report.byGateway['https://one.example'].failures).toEqual({
      timeout: 1
    });
  });
});

describe('DEFAULT_PUBLIC_GATEWAYS', () => {
  it('asks a gateway of another operator second', () => {
    expect(DEFAULT_PUBLIC_GATEWAYS).toEqual([
      'https://trustless-gateway.link',
      'https://ipfs.filebase.io',
      'https://ipfs.io',
      'https://dweb.link'
    ]);
    // ipfs.io and dweb.link can send raw requests on to trustless-gateway.link.
    const oneOperator = new Set<string>([
      'https://trustless-gateway.link',
      'https://ipfs.io',
      'https://dweb.link'
    ]);
    expect(
      DEFAULT_PUBLIC_GATEWAYS.slice(0, 2).filter(
        (gateway) => !oneOperator.has(gateway)
      )
    ).toEqual(['https://ipfs.filebase.io']);
  });

  it('is what the check asks, in order, when no gateway is named', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(respond(521));

    const report = await checkThroughGateways([CID], {
      fetchImpl: fetchImpl as any
    });

    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual(
      DEFAULT_PUBLIC_GATEWAYS.map(
        (gateway) => `${gateway}/ipfs/${CID}?format=raw`
      )
    );
    expect(report).toMatchObject({ checked: 1, unreachable: 1 });
  });
});

describe('sampleOf', () => {
  it('picks without repeats, at most what there is', () => {
    const items = ['a', 'b', 'c', 'd'];
    const picked = sampleOf(items, 3, () => 0.5);
    expect(new Set(picked).size).toBe(3);
    expect(sampleOf(items, 10)).toHaveLength(4);
  });
});
