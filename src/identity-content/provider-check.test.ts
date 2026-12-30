import { checkProviders } from './provider-check';

// Made-up peer IDs and CIDs.
const PEER = '12D3KooWMadeUpPeerForTestsOnly000000000000000000001';
const OTHER = '12D3KooWMadeUpPeerForTestsOnly000000000000000000002';

const answer = (status: number, body: unknown = null) =>
  new Response(JSON.stringify(body), { status });

describe('checkProviders', () => {
  it('keeps a 404 as not listed when discarding the body fails', async () => {
    const cancel = jest.fn().mockRejectedValue(new Error('stream failed'));
    const reply = new Response(new ReadableStream({ cancel }), { status: 404 });
    const report = await checkProviders(['missing'], {
      peerId: PEER,
      fetchImpl: jest.fn().mockResolvedValue(reply)
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(report.notListedCids).toEqual(['missing']);
    expect(report.failures).toEqual({});
  });

  it('enforces the routing limit on actual body bytes', async () => {
    const payload = JSON.stringify({ Providers: [{ ID: PEER }] });
    const exact = new Response(payload.padEnd(1_048_576));
    const large = new Response(payload.padEnd(1_048_577));
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(exact)
      .mockResolvedValueOnce(large);
    const report = await checkProviders(['one', 'two'], {
      peerId: PEER,
      fetchImpl,
      concurrency: 1
    });
    expect(report).toMatchObject({ listed: 1, failures: { error: 1 } });
  });

  it('counts the CIDs the peer provides, those it does not, and failed asks', async () => {
    const fetchImpl = jest.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith('/listed')) {
        return answer(200, {
          Providers: [
            { Schema: 'peer', ID: OTHER },
            { Schema: 'peer', ID: PEER }
          ]
        });
      }
      if (url.endsWith('/others')) {
        return answer(200, { Providers: [{ Schema: 'peer', ID: OTHER }] });
      }
      if (url.endsWith('/none')) return answer(404);
      if (url.endsWith('/empty')) return answer(200, { Providers: null });
      if (url.endsWith('/odd')) return answer(200, { Providers: 'x' });
      if (url.endsWith('/slow')) {
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      }
      return answer(502);
    });

    const report = await checkProviders(
      ['listed', 'others', 'none', 'empty', 'odd', 'slow', 'down', 'listed'],
      {
        peerId: PEER,
        routingUrl: 'https://routing.example/',
        fetchImpl
      }
    );

    expect(fetchImpl).toHaveBeenCalledWith(
      'https://routing.example/routing/v1/providers/listed',
      expect.objectContaining({ headers: { Accept: 'application/json' } })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    expect(report).toEqual({
      checked: 7,
      listed: 1,
      notListed: 3,
      failures: { bad_answer: 1, timeout: 1, '502': 1 },
      notListedCids: expect.arrayContaining(['others', 'none', 'empty'])
    });
  });
});
