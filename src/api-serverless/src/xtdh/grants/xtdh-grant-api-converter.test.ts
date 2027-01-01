import { identityFetcher } from '@/api/identities/identity.fetcher';
import { XTdhGrantApiConverter } from '@/api/xtdh/grants/xtdh-grant.api-converter';
import { XTdhGrantStatus, XTdhGrantTokenMode } from '@/entities/IXTdhGrant';
import { Time } from '@/time';
import type { XTdhGrantModel } from '@/xtdh/xtdh-grant.models';
import type { XTdhRepository } from '@/xtdh/xtdh.repository';

const KEY = 'PlantedGrantIndexerKey0123456789';

function grant(errorDetails: string | null): XTdhGrantModel {
  return {
    id: 'grant-1',
    target_chain: 1,
    target_contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
    target_collection_name: 'The Memes',
    token_mode: XTdhGrantTokenMode.ALL,
    target_token_count: 1,
    valid_to: null,
    valid_from: null,
    status: XTdhGrantStatus.FAILED,
    error_details: errorDetails,
    created_at: Time.millis(1),
    updated_at: Time.millis(2),
    rate: 1,
    is_irrevocable: false,
    grantor_id: 'grantor-1',
    total_granted: 0
  };
}

describe('XTdhGrantApiConverter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('redacts provider credentials from stored error details', async () => {
    jest.spyOn(identityFetcher, 'getOverviewsByIds').mockResolvedValue({});
    const converter = new XTdhGrantApiConverter({} as XTdhRepository);
    const [stored, empty] = await converter.fromXTdhGrantModelsToApiXTdhGrants(
      [
        grant(
          `Collection indexing failed. server response 401 (info={ "requestUrl": "https://eth-mainnet.g.alchemy.com/v2/${KEY}" })`
        ),
        grant(null)
      ],
      {}
    );
    expect(stored.error_details).toBe(
      'Collection indexing failed. server response 401 (info={ "requestUrl": "https://eth-mainnet.g.alchemy.com/v2/[redacted]" })'
    );
    expect(empty.error_details).toBeNull();
  });
});
