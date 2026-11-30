import { createHash } from 'node:crypto';
import { ethers } from 'ethers';
import * as Joi from 'joi';
import { Network } from '@/ethereum-rpc/ethereum-rpc-network';
import { ETH_ADDRESS_PATTERN, TOKEN_ID_PATTERN } from '@/api/nft-identifiers';

/** Same bound as the web app's own token metadata route. */
export const MAX_TOKENS_PER_REQUEST = 100;

const ENS_NAME_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i;

const addressSchema = Joi.string().pattern(ETH_ADDRESS_PATTERN);
/** An address rewritten to its canonical checksum, whatever its casing. */
const checksummedAddressSchema = addressSchema.custom((value: string) =>
  ethers.getAddress(value.toLowerCase())
);
const chainSchema = Joi.string().max(32).default('ethereum');
const tokenIdSchema = Joi.alternatives()
  .try(
    Joi.string().pattern(TOKEN_ID_PATTERN),
    Joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER)
  )
  .custom((value: string | number) => String(value));

export interface ContractQuery {
  address: string;
  chain: string;
}

export const contractQuerySchema = Joi.object<ContractQuery>({
  address: addressSchema.required(),
  chain: chainSchema
}).unknown(true);

const CHAIN_NETWORKS: ReadonlyMap<string, Network> = new Map([
  ['ethereum', Network.ETH_MAINNET]
]);

/**
 * The network for a chain name. Other names resolve to mainnet, as before,
 * and cache keys use the network so chain names never split the cache.
 */
export function resolveChainNetwork(chain: string = 'ethereum'): Network {
  return CHAIN_NETWORKS.get(chain) ?? Network.ETH_MAINNET;
}

/** A validated contract lookup: its network and canonical checksum address. */
export interface ContractLookup {
  network: Network;
  address: string;
}

export function toContractLookup(query: ContractQuery): ContractLookup {
  return {
    network: resolveChainNetwork(query.chain),
    // Lowercasing first gives every casing of an address one checksum.
    address: ethers.getAddress(query.address.toLowerCase())
  };
}

/** Built only from the validated lookup, so other query values share it. */
export function contractLookupCacheKey(
  lookup: ContractLookup | undefined
): string | null {
  if (!lookup) {
    return null;
  }
  return `alchemy-contract:${lookup.network}:${lookup.address}`;
}

export interface OwnerNftsQuery {
  chainId: number;
  contract: string;
  owner: string;
  pageKey?: string;
}

export const ownerNftsQuerySchema = Joi.object<OwnerNftsQuery>({
  chainId: Joi.number().integer().min(1).required(),
  contract: addressSchema.required(),
  owner: Joi.alternatives()
    .try(addressSchema, Joi.string().max(255).pattern(ENS_NAME_PATTERN))
    .required(),
  pageKey: Joi.string().max(1024).optional()
}).unknown(true);

/** The chains the web and desktop apps ask about: mainnet and Sepolia. */
const OWNER_NFTS_NETWORKS: ReadonlyMap<number, Network> = new Map([
  [1, Network.ETH_MAINNET],
  [11155111, Network.ETH_SEPOLIA]
]);

/** A validated owner NFTs lookup, addresses and names in lowercase. */
export interface OwnerNftsLookup {
  network: Network;
  contract: string;
  owner: string;
  pageKey?: string;
}

export type OwnerNftsQueryResult =
  | { lookup: OwnerNftsLookup; error?: undefined }
  | { lookup?: undefined; error: string };

/** Validates an owner NFTs query, with the route's existing error messages. */
export function parseOwnerNftsQuery(
  query: Record<string, unknown>
): OwnerNftsQueryResult {
  if (!Number.isFinite(Number(query.chainId))) {
    return { error: 'chainId is required' };
  }
  if (!query.contract || !query.owner) {
    return { error: 'contract and owner are required' };
  }
  const { error, value } = ownerNftsQuerySchema.validate(query);
  if (error) {
    return { error: error.message };
  }
  const network = OWNER_NFTS_NETWORKS.get(value.chainId);
  if (!network) {
    return { error: 'Unsupported chainId' };
  }
  return {
    lookup: {
      network,
      contract: value.contract.toLowerCase(),
      owner: value.owner.toLowerCase(),
      pageKey: value.pageKey
    }
  };
}

/** A fixed-length key built only from the validated lookup. */
export function ownerNftsLookupCacheKey(
  lookup: OwnerNftsLookup | undefined
): string | null {
  if (!lookup) {
    return null;
  }
  const canonical = JSON.stringify([
    lookup.network,
    lookup.contract,
    lookup.owner,
    lookup.pageKey ?? null
  ]);
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `alchemy-owner-nfts:${digest}`;
}

export interface TokenMetadataRequest {
  address?: string;
  tokenIds?: string[];
  tokens?: { contract: string; tokenId: string }[];
  chain: string;
}

export const tokenMetadataRequestSchema = Joi.object<TokenMetadataRequest>({
  address: checksummedAddressSchema.optional(),
  tokenIds: Joi.array()
    .items(tokenIdSchema.required())
    .max(MAX_TOKENS_PER_REQUEST)
    .optional(),
  tokens: Joi.array()
    .items(
      Joi.object({
        contract: checksummedAddressSchema.required(),
        tokenId: tokenIdSchema.required()
      })
    )
    .max(MAX_TOKENS_PER_REQUEST)
    .optional(),
  chain: chainSchema
})
  .unknown(true)
  .required();

/**
 * A fixed-length cache key for a validated token metadata request. Only the
 * fields the handler reads contribute, so unrelated body fields do not
 * produce distinct entries, and validation has already checksummed the
 * addresses, so their casing does not either.
 */
export function tokenMetadataCacheKey(
  request: TokenMetadataRequest | undefined
): string | null {
  if (!request) {
    return null;
  }
  const canonical = JSON.stringify([
    resolveChainNetwork(request.chain),
    (request.tokens ?? []).map((token) => [token.contract, token.tokenId]),
    request.address ?? '',
    request.tokenIds ?? []
  ]);
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `alchemy-token-metadata:${digest}`;
}
