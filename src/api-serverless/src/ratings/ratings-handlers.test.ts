import type { GetCreditLeftRequest } from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { BadRequestException } from '@/exceptions';
import { ratingsService } from '@/rates/ratings.service';
import { handleGetCreditLeft } from './ratings.handlers';

function creditRequest(query: Record<string, unknown>): GetCreditLeftRequest {
  return { query, timer: undefined } as unknown as GetCreditLeftRequest;
}

const NO_CREDIT = { cic_credit: 0, rep_credit: 0, wave_rep_credit: 0 };

describe('credit left handler', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the rater credit for a known rater', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockResolvedValue('rater-id');
    const credit = { cic_credit: 5, rep_credit: 7, wave_rep_credit: 9 };
    const getCreditLeft = jest
      .spyOn(ratingsService, 'getCreditLeft')
      .mockResolvedValue(credit);

    await expect(
      handleGetCreditLeft(creditRequest({ rater: 'punk6529' }))
    ).resolves.toEqual(credit);
    expect(getCreditLeft).toHaveBeenCalledWith({
      rater_id: 'rater-id',
      rater_representative_id: null
    });
  });

  it('passes the representative profile when one is given', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockImplementation(async ({ identityKey }) =>
        identityKey === 'rater' ? 'rater-id' : 'representative-id'
      );
    const getCreditLeft = jest
      .spyOn(ratingsService, 'getCreditLeft')
      .mockResolvedValue(NO_CREDIT);

    await handleGetCreditLeft(
      creditRequest({ rater: 'rater', rater_representative: 'proxy' })
    );
    expect(getCreditLeft).toHaveBeenCalledWith({
      rater_id: 'rater-id',
      rater_representative_id: 'representative-id'
    });
  });

  it('returns zero credit without a lookup when the rater is unknown', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockResolvedValue(null);
    const getCreditLeft = jest.spyOn(ratingsService, 'getCreditLeft');

    await expect(
      handleGetCreditLeft(creditRequest({ rater: 'nobody' }))
    ).resolves.toEqual(NO_CREDIT);
    expect(getCreditLeft).not.toHaveBeenCalled();
  });

  it('returns zero credit when the representative is unknown', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockImplementation(async ({ identityKey }) =>
        identityKey === 'rater' ? 'rater-id' : null
      );
    const getCreditLeft = jest.spyOn(ratingsService, 'getCreditLeft');

    await expect(
      handleGetCreditLeft(
        creditRequest({ rater: 'rater', rater_representative: 'nobody' })
      )
    ).resolves.toEqual(NO_CREDIT);
    expect(getCreditLeft).not.toHaveBeenCalled();
  });

  it.each([{}, { rater: '' }])(
    'refuses a request without a rater (%j)',
    async (query) => {
      const lookup = jest.spyOn(identityFetcher, 'getProfileIdByIdentityKey');

      await expect(
        handleGetCreditLeft(creditRequest(query))
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(lookup).not.toHaveBeenCalled();
    }
  );
});
