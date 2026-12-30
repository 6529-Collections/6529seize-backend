const doInDbContext = jest.fn();
const run = jest.fn();

jest.mock('../secrets', () => ({
  doInDbContext: (fn: () => Promise<unknown>, opts: unknown) =>
    doInDbContext(fn, opts)
}));
jest.mock('@/rep-ratings-removal/rep-ratings-removal', () => ({
  repRatingsRemovalJob: { run: (...args: unknown[]) => run(...args) }
}));

import { handler } from './index';

const lambdaContext = { getRemainingTimeInMillis: () => 123_000 } as any;

function invoke(event: unknown) {
  return handler(event, lambdaContext, () => undefined);
}

describe('customReplayLoop handler', () => {
  beforeEach(() => {
    doInDbContext.mockReset().mockImplementation((fn) => fn());
    run.mockReset().mockResolvedValue({ complete: true });
  });

  it('does nothing without a job', async () => {
    await expect(invoke({})).resolves.toBeUndefined();
    await expect(invoke(undefined)).resolves.toBeUndefined();
    expect(doInDbContext).not.toHaveBeenCalled();
  });

  it('refuses an unknown job', async () => {
    await expect(invoke({ job: 'SOMETHING_ELSE' })).rejects.toThrow(
      'Unknown custom replay job "SOMETHING_ELSE"'
    );
    expect(doInDbContext).not.toHaveBeenCalled();
  });

  it('refuses a bad removal payload before connecting to the database', async () => {
    await expect(
      invoke({ job: 'REP_RATINGS_REMOVE', mode: 'DRY_RUN' })
    ).rejects.toThrow('rater_profile_id');
    expect(doInDbContext).not.toHaveBeenCalled();
  });

  it.each([
    [
      'WYVERN_GRADIENT_DUTCH_PRICE_REPAIR',
      '0xc035fa4d762759025c8ec53b4700a570ca403d9ce0efcf264024a078c46fdcb4'
    ],
    [
      'SEAPORT_MEMES_SALE_PRICE_REPAIR',
      '0x58eb6a17b75e4ce39b5d329621a877d819430fe47c0bf05eca6a1f2c23aad2c5'
    ]
  ])(
    'rejects another collection’s hash for %s before opening the database',
    async (job, hash) => {
      await expect(
        invoke({ job, transaction_hash: hash, mode: 'APPLY' })
      ).rejects.toThrow('requires a known transaction_hash');
      expect(doInDbContext).not.toHaveBeenCalled();
    }
  );

  it('refuses an unreviewed Seaport transaction before connecting to the database', async () => {
    await expect(
      invoke({
        job: 'SEAPORT_MEMES_SALE_PRICE_REPAIR',
        mode: 'APPLY',
        transaction_hash: `0x${'1'.repeat(64)}`
      })
    ).rejects.toThrow('requires a known transaction_hash');
    expect(doInDbContext).not.toHaveBeenCalled();
  });

  it.each(['DRY_RUN', 'APPLY'])(
    'rejects the retired Museum repair in %s mode before connecting',
    async (mode) => {
      await expect(
        invoke({ job: 'MUSEUM_DISTRIBUTION_REPAIR', mode })
      ).rejects.toThrow(
        'Unknown custom replay job "MUSEUM_DISTRIBUTION_REPAIR"'
      );
      expect(doInDbContext).not.toHaveBeenCalled();
    }
  );

  it('runs the removal job with the invocation time left', async () => {
    const result = await invoke({
      job: 'REP_RATINGS_REMOVE',
      mode: 'DRY_RUN',
      rater_profile_id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
      categories: ['Tag Alpha']
    });

    expect(result).toEqual({ complete: true });
    expect(doInDbContext).toHaveBeenCalledTimes(1);
    const [request, limits] = run.mock.calls[0];
    expect(request).toMatchObject({
      mode: 'DRY_RUN',
      rater: { profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001' },
      categories: ['Tag Alpha']
    });
    expect(limits.remainingMillis()).toBe(123_000);
  });
});
