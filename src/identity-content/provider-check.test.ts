import { checkProviders } from './provider-check';

// Made-up peer IDs and CIDs.
const PEER = '12D3KooWMadeUpPeerForTestsOnly000000000000000000001';
const OTHER = '12D3KooWMadeUpPeerForTestsOnly000000000000000000002';

const answer = (status: number, body: unknown = null) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
});

describe('checkProviders', () => {
  it('counts the CIDs the peer provides, those it does not, and failed asks', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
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
        fetchImpl: fetchImpl as any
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
