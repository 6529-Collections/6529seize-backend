import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApiValidation } from '../../generate-openapi-validators';
import type { GetNftLinkDataRequest } from '@/api/generated/routes/operations';
import { NftLinkEntity } from '@/entities/INftLink';
import { BadRequestException } from '@/exceptions';
import { mapNftLinkEntityToApiLink } from '@/nft-links/nft-link-api.mapper';
import { NftLinkResolverValidationError } from '@/nft-links/nft-link-resolver-validation.error';
import { nftLinkResolvingService } from '@/nft-links/nft-link-resolving.service';
import { handleGetNftLinkData } from './nft-links.handlers';

jest.mock('@/nft-links/nft-link-resolving.service', () => ({
  nftLinkResolvingService: { getLinkData: jest.fn() }
}));

const yaml = require('js-yaml') as { load(value: string): unknown };

type Spec = {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};

/** Evaluates a generated validator module; `./runtime` is its only require. */
function evaluateModule(code: string, runtime?: unknown): any {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    (id: string) => {
      if (id !== './runtime') throw new Error(`unexpected require ${id}`);
      return runtime;
    }
  );
  return module.exports;
}

/** The 200 response validator the API runs, built from the real spec. */
function responseValidator(): (body: unknown) => boolean {
  const spec = yaml.load(
    readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
  ) as Spec;
  const build = buildOpenApiValidation(spec as never, [
    {
      operationId: 'getNftLinkData',
      method: 'get',
      openApiPath: '/nft-link',
      responseMode: 'json',
      operation: spec.paths['/nft-link'].get
    }
  ]);
  const code = build.modules.getNftLinkData?.response;
  if (!code) throw new Error('getNftLinkData has no response validator');
  const validate = evaluateModule(code, evaluateModule(build.runtimeCode)).r;
  return (body) => validate(JSON.parse(JSON.stringify(body)));
}

function entity(overrides: Partial<NftLinkEntity> = {}): NftLinkEntity {
  return {
    canonical_id: 'OPENSEA:1:0xabc:7',
    platform: 'OPENSEA',
    chain: '1',
    contract: '0xabc',
    token: '7',
    custom_id: null,
    full_data: {
      asset: { title: 'A card', description: 'Its description' }
    },
    media_uri: 'https://example.com/7.png',
    media_preview_status: 'READY',
    media_preview_kind: 'image',
    media_preview_source_hash: 'hash',
    media_preview_card_url: 'https://example.com/card.webp',
    media_preview_thumb_url: 'https://example.com/thumb.webp',
    media_preview_small_url: 'https://example.com/small.webp',
    media_preview_width: 1200,
    media_preview_height: 800,
    media_preview_mime_type: 'image/webp',
    media_preview_bytes: 1000,
    media_preview_queued_at: 1765400000000,
    media_preview_last_tried_at: 1765400000000,
    media_preview_last_success_at: 1765400000000,
    media_preview_failed_since: null,
    media_preview_error_message: null,
    media_preview_locked_since: null,
    last_error_message: null,
    price: 0.25,
    price_currency: 'ETH',
    last_tried_to_update: 1765400000000,
    last_successfully_updated: 1765400000000,
    failed_since: null,
    ...overrides
  } as unknown as NftLinkEntity;
}

function request(query: Record<string, unknown>): GetNftLinkDataRequest {
  return { query, timer: undefined } as unknown as GetNftLinkDataRequest;
}

const getLinkData = jest.mocked(nftLinkResolvingService.getLinkData);
const matchesSpec = responseValidator();

beforeEach(() => {
  getLinkData.mockReset();
});

describe('handleGetNftLinkData', () => {
  it.each([
    ['with a media preview', entity()],
    [
      'without a media preview or price',
      entity({
        media_preview_status: null,
        price: null,
        price_currency: null,
        full_data: null
      })
    ],
    [
      'after a failed refresh',
      entity({
        last_error_message: 'timeout',
        last_successfully_updated: null,
        failed_since: 1765400000000,
        media_preview_status: 'FAILED'
      })
    ]
  ])(
    'answers an enrichable link %s with data the spec accepts',
    async (_, row) => {
      const data = mapNftLinkEntityToApiLink(row);
      getLinkData.mockResolvedValue(data);
      const url = 'https://opensea.io/item/ethereum/0xabc/7';

      const response = await handleGetNftLinkData(request({ url }));

      expect(response).toEqual({
        is_enrichable: true,
        validation_error: null,
        data
      });
      expect(getLinkData).toHaveBeenCalledWith(url, { timer: undefined });
      expect(matchesSpec(response)).toBe(true);
    }
  );

  it('answers a link it could not resolve as not enrichable', async () => {
    getLinkData.mockResolvedValue(null);

    const response = await handleGetNftLinkData(
      request({ url: 'https://example.com/x' })
    );

    expect(response).toEqual({
      is_enrichable: false,
      validation_error: 'Could not validate link',
      data: null
    });
    expect(matchesSpec(response)).toBe(true);
  });

  it('answers a link the resolver rejects with its reason', async () => {
    getLinkData.mockRejectedValue(
      new NftLinkResolverValidationError('Unsupported host')
    );

    const response = await handleGetNftLinkData(
      request({ url: 'https://example.com/x' })
    );

    expect(response).toEqual({
      is_enrichable: false,
      validation_error: 'Unsupported host',
      data: null
    });
    expect(matchesSpec(response)).toBe(true);
  });

  it('passes any other failure on', async () => {
    const failure = new Error('database down');
    getLinkData.mockRejectedValue(failure);

    await expect(
      handleGetNftLinkData(request({ url: 'https://example.com/x' }))
    ).rejects.toBe(failure);
  });

  it.each([{}, { url: '' }, { url: ['a', 'b'] }])(
    'refuses %p with a 400 before resolving anything',
    async (query) => {
      await expect(handleGetNftLinkData(request(query))).rejects.toBeInstanceOf(
        BadRequestException
      );
      expect(getLinkData).not.toHaveBeenCalled();
    }
  );

  it('spec rejects an answer of the wrong shape', () => {
    expect(matchesSpec([{ is_enrichable: true }])).toBe(false);
    expect(
      matchesSpec({ is_enrichable: true, validation_error: null, data: {} })
    ).toBe(false);
  });
});
