import type {
  CheckRepCategoryAvailabilityRequest,
  SearchRepCategoriesRequest
} from '@/api/generated/routes/operations';
import { BadRequestException } from '@/exceptions';
import { abusivenessCheckDb } from '@/profiles/abusiveness-check.db';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import {
  handleCheckRepCategoryAvailability,
  handleSearchRepCategories
} from './rep-category-search.handlers';

function searchRequest(param?: string): SearchRepCategoriesRequest {
  return { query: { param } } as unknown as SearchRepCategoriesRequest;
}

function availabilityRequest(
  param: string
): CheckRepCategoryAvailabilityRequest {
  return { query: { param } } as unknown as CheckRepCategoryAvailabilityRequest;
}

describe('rep category search handlers', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the stored categories unchanged for a search that matches Help6529 Credits', async () => {
    const search = jest
      .spyOn(abusivenessCheckDb, 'searchAllowedTextsLike')
      .mockResolvedValue(['Art']);

    await expect(
      handleSearchRepCategories(searchRequest('help6529'))
    ).resolves.toEqual(['Art']);
    expect(search).toHaveBeenCalledWith({ text: 'help6529', limit: 10 });
  });

  it('returns an empty list without a search when the text is outside 3 to 100 characters', async () => {
    const search = jest.spyOn(abusivenessCheckDb, 'searchAllowedTextsLike');

    await expect(
      handleSearchRepCategories(searchRequest(' ab '))
    ).resolves.toEqual([]);
    await expect(handleSearchRepCategories(searchRequest())).resolves.toEqual(
      []
    );
    expect(search).not.toHaveBeenCalled();
  });

  it('checks Help6529 Credits for availability like any other phrase', async () => {
    const probe = jest
      .spyOn(abusivenessCheckService, 'probeRepPhrase')
      .mockResolvedValue({
        status: 'ALLOWED',
        explanation: null,
        text: 'Help6529 Credits',
        external_check_performed_at: new Date(0)
      });

    await expect(
      handleCheckRepCategoryAvailability(
        availabilityRequest('Help6529 Credits')
      )
    ).resolves.toBe(true);
    expect(probe).toHaveBeenCalledWith('Help6529 Credits');
  });

  it('rejects the phrase only when the abusiveness check disallows it', async () => {
    jest.spyOn(abusivenessCheckService, 'probeRepPhrase').mockResolvedValue({
      status: 'DISALLOWED',
      explanation: 'Rejected',
      text: 'Help6529 Credits',
      external_check_performed_at: new Date(0)
    });

    await expect(
      handleCheckRepCategoryAvailability(
        availabilityRequest('Help6529 Credits')
      )
    ).rejects.toEqual(new BadRequestException('Rejected'));
  });
});
