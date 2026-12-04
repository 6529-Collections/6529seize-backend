import { CustomApiCompliantException } from '@/exceptions';
import { Logger } from '@/logging';
import { ethers } from 'ethers';
import { NextFunction, Request, Response } from 'express';
import { getAlchemyInstance } from '../../../alchemy';
import { Time } from '../../../time';
import { cacheRequest } from '../request-cache';
import { handleContractMetadataBatch } from '@/api/alchemy-proxy/contract-metadata-batch.handler';
import { asyncRouter } from '@/api/async.router';
import {
  ContractLookup,
  contractLookupCacheKey,
  contractQuerySchema,
  MAX_TOKENS_PER_REQUEST,
  OwnerNftsLookup,
  ownerNftsLookupCacheKey,
  parseOwnerNftsQuery,
  resolveChainNetwork,
  toContractLookup,
  TokenMetadataRequest,
  tokenMetadataCacheKey,
  tokenMetadataRequestSchema
} from '@/api/alchemy-proxy/alchemy-proxy.validation';
import { providerErrorSummary } from '@/api/alchemy-proxy/provider-error-summary';

const router = asyncRouter();
const logger = Logger.get('ALCHEMY_PROXY');
const VALIDATED_TOKEN_METADATA = 'validatedTokenMetadataRequest';
const VALIDATED_CONTRACT_LOOKUP = 'validatedContractLookup';
const VALIDATED_OWNER_NFTS_LOOKUP = 'validatedOwnerNftsLookup';
/**
 * Each proxied provider call, retries and Retry-After waits included, is
 * cancelled after this long, well within the API's 30-second limit.
 */
export const ALCHEMY_PROXY_LOOKUP_BUDGET_MS = 15_000;

function proxyLookupBudget() {
  return { signal: AbortSignal.timeout(ALCHEMY_PROXY_LOOKUP_BUDGET_MS) };
}

// Legacy proxy routes live outside /api; the generated router mounts inside it.
router.post('/contracts', (req, res, next) => {
  void handleContractMetadataBatch(req, res).catch(next);
});

function isValidEthAddress(address: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(address);
}

/** The canonical checksum address; lowercasing first means it never throws. */
function checksumAddress(address: string): string | null {
  if (!isValidEthAddress(address)) return null;
  return ethers.getAddress(address.toLowerCase());
}

function providerStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    return typeof error.status === 'number' ? error.status : undefined;
  }
  return undefined;
}

/**
 * Provider failures answer with a fixed message. A sanitized summary of the
 * provider error goes to the server log and is never returned to the caller.
 */
function providerFailure(
  res: Response,
  operation: string,
  error: unknown
): Response {
  logger.warn(
    `Provider lookup for ${operation} failed with status ${providerStatus(error) ?? 'unknown'}: ${providerErrorSummary(error)}`
  );
  return res.status(502).json({ error: `Failed to fetch ${operation}` });
}

// Keep a terminal response for older clients without contacting the retired API.
// This retired search route is intentionally omitted from the public OpenAPI spec.
router.get('/collections', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  throw new CustomApiCompliantException(
    410,
    'Collection name search is no longer available. Use a contract address.'
  );
});

function validateContractQuery(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const { error, value } = contractQuerySchema.validate(req.query);
  if (error) {
    res.status(400).json({ error: 'address is required' });
    return;
  }
  res.locals[VALIDATED_CONTRACT_LOOKUP] = toContractLookup(value);
  next();
}

function validatedContractLookup(res: Response): ContractLookup {
  return res.locals[VALIDATED_CONTRACT_LOOKUP] as ContractLookup;
}

// This legacy proxy route is intentionally omitted from the public OpenAPI spec.
router.get(
  '/contract',
  validateContractQuery,
  cacheRequest({
    ttl: Time.minutes(5),
    key: (req) =>
      contractLookupCacheKey(req.res?.locals[VALIDATED_CONTRACT_LOOKUP])
  }),
  async (_req: Request, res: Response) => {
    const { network, address } = validatedContractLookup(res);
    try {
      const alchemy = getAlchemyInstance(network);
      const result = await alchemy.nft.getContractMetadata(
        address,
        proxyLookupBudget()
      );
      return res.json({ ...result, _checksum: address });
    } catch (error: unknown) {
      if (providerStatus(error) === 404) {
        return res.json(null);
      }
      return providerFailure(res, 'contract metadata', error);
    }
  }
);

function validateOwnerNftsQuery(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const { lookup, error } = parseOwnerNftsQuery(req.query);
  if (!lookup) {
    res.status(400).json({ error });
    return;
  }
  res.locals[VALIDATED_OWNER_NFTS_LOOKUP] = lookup;
  next();
}

function validatedOwnerNftsLookup(res: Response): OwnerNftsLookup {
  return res.locals[VALIDATED_OWNER_NFTS_LOOKUP] as OwnerNftsLookup;
}

// This legacy proxy route is intentionally omitted from the public OpenAPI spec.
router.get(
  '/owner-nfts',
  validateOwnerNftsQuery,
  cacheRequest({
    ttl: Time.minutes(1),
    key: (req) =>
      ownerNftsLookupCacheKey(req.res?.locals[VALIDATED_OWNER_NFTS_LOOKUP])
  }),
  async (_req: Request, res: Response) => {
    const { network, contract, owner, pageKey } = validatedOwnerNftsLookup(res);
    try {
      const alchemy = getAlchemyInstance(network);
      const result = await alchemy.nft.getNftsForOwner(
        owner,
        { contractAddresses: [contract], pageKey },
        proxyLookupBudget()
      );
      return res.json(result);
    } catch (error: unknown) {
      return providerFailure(res, 'NFTs for owner', error);
    }
  }
);

function validateTokenMetadataRequest(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const body = req.body ?? {};
  const oversized = [body.tokens, body.tokenIds].some(
    (list) => Array.isArray(list) && list.length > MAX_TOKENS_PER_REQUEST
  );
  if (oversized) {
    throw new CustomApiCompliantException(
      413,
      `Maximum ${MAX_TOKENS_PER_REQUEST} tokens per request`
    );
  }
  const { error, value } = tokenMetadataRequestSchema.validate(body);
  if (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  res.locals[VALIDATED_TOKEN_METADATA] = value;
  next();
}

function validatedTokenMetadataRequest(res: Response): TokenMetadataRequest {
  return res.locals[VALIDATED_TOKEN_METADATA] as TokenMetadataRequest;
}

// This legacy proxy route is intentionally omitted from the public OpenAPI spec.
router.post(
  '/token-metadata',
  validateTokenMetadataRequest,
  cacheRequest({
    ttl: Time.minutes(5),
    methods: ['POST'],
    key: (req) =>
      tokenMetadataCacheKey(req.res?.locals[VALIDATED_TOKEN_METADATA])
  }),
  async (req: Request, res: Response) => {
    const { address, tokenIds, tokens, chain } =
      validatedTokenMetadataRequest(res);

    let tokensToFetch: { contractAddress: string; tokenId: string }[] = [];

    if (tokens && tokens.length > 0) {
      tokensToFetch = tokens.map((t) => ({
        contractAddress: t.contract,
        tokenId: t.tokenId
      }));
    } else if (address && tokenIds && tokenIds.length > 0) {
      const checksum = checksumAddress(address);
      if (!checksum) {
        return res.json({ tokens: [] });
      }
      tokensToFetch = tokenIds.map((tokenId) => ({
        contractAddress: checksum,
        tokenId
      }));
    }

    if (tokensToFetch.length === 0) {
      return res.status(400).json({
        error: 'Either tokens OR (address and tokenIds) are required'
      });
    }

    try {
      const network = resolveChainNetwork(chain);
      const alchemy = getAlchemyInstance(network);
      const batchResult = await alchemy.nft.getNftMetadataBatch(
        tokensToFetch,
        proxyLookupBudget()
      );
      return res.json({ tokens: batchResult.nfts });
    } catch (error: unknown) {
      return providerFailure(res, 'token metadata', error);
    }
  }
);

export default router;
