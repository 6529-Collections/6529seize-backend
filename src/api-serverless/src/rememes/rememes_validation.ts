import { ethers, hashMessage } from 'ethers';
import * as Joi from 'joi';
import { Nft, NftContract } from '@/alchemy-sdk';
import { redactProviderSecrets } from '@/provider-secret-redaction';
import { getTdhForAddress, rememeExists } from '@/db-api';
import { forEachConcurrent } from '@/for-each-concurrent';
import { seizeSettings } from '@/api/seize-settings';
import { equalIgnoreCase } from '@/strings';
import {
  ETHEREUM_MAINNET_CHAIN_ID,
  hashStructuredWalletSignaturePayload,
  isStructuredSignaturesRequired,
  verifyStructuredWalletSignature
} from '@/api/wallet-signatures/structured-wallet-signatures';
import {
  recordWriteSignatureFormat,
  WriteSignatureCheck
} from '@/api/wallet-signatures/write-signature-format-metrics';
import {
  canonicalTokenId,
  ETH_ADDRESS_PATTERN,
  TOKEN_ID_PATTERN
} from '@/api/nft-identifiers';
import { RememeProviderLookups } from './rememe-provider-lookups';

/** Each token id costs provider lookups, so one request is bounded. */
export const MAX_REMEME_TOKEN_IDS = 100;
/** Existing-rememe checks run a few at a time. */
export const REMEME_LOOKUP_CONCURRENCY = 5;
const MAX_REMEME_REFERENCES = 1000;

type RememeRejection = { valid: false; error: string };

function rejection(error: string): RememeRejection {
  return { valid: false, error };
}

/**
 * A token id as sent: decimal or 0x hex within uint256. Validation keeps
 * the value as sent (the wallet signature covers it); lookups use its
 * canonical form.
 */
const tokenIdSchema = Joi.string()
  .pattern(TOKEN_ID_PATTERN)
  .custom((value: string, helpers) =>
    canonicalTokenId(value) === null ? helpers.error('any.invalid') : value
  );

const rememeSchema = Joi.object({
  contract: Joi.string().pattern(ETH_ADDRESS_PATTERN).required(),
  token_ids: Joi.array()
    .items(tokenIdSchema)
    .max(MAX_REMEME_TOKEN_IDS)
    .required(),
  references: Joi.array()
    .items(Joi.number())
    .max(MAX_REMEME_REFERENCES)
    .required()
});

const rememeAddSchema = Joi.object({
  address: Joi.string().max(100).required(),
  signature: Joi.string().max(10_000).required(),
  signature_message: Joi.string().max(10_000).optional().allow(null),
  rememe: rememeSchema.required()
});

export async function validateRememe(req: any, res: any, next: any) {
  // Lookup budgets count from the request's arrival.
  const startedAt = Date.now();
  const validation = await validateRememeBody(req.body, { startedAt });
  req.validatedBody = validation;
  next();
}

/**
 * Checks the request shape and the wallet signature before any provider
 * lookup, so only signed submissions reach the metadata provider.
 */
export async function validateRememeAdd(req: any, res: any, next: any) {
  const startedAt = Date.now();
  req.validatedBody = await validateRememeAddBody(req.body, startedAt);
  next();
}

async function validateRememeAddBody(
  body: any,
  startedAt: number
): Promise<any> {
  if (!body?.rememe) {
    return { valid: false, error: 'Empty request body' };
  }
  const { error, value } = rememeAddSchema.validate(body);
  if (error) {
    return { valid: false, error: error.message };
  }
  if (value.rememe.token_ids.length === 0) {
    return { valid: false, error: 'token_ids must be an array of strings' };
  }
  const signatureCheck = await validateSignature(
    value.address,
    value.signature,
    value.rememe,
    value.signature_message ?? null
  );
  recordWriteSignatureFormat({ surface: 'rememe', ...signatureCheck });
  if (!signatureCheck.valid) {
    return { valid: false, error: 'Invalid signature' };
  }
  // Provider lookups start only after the signature check, and the
  // contract deployer is looked up only for a signer without enough TDH.
  const lookups = new RememeProviderLookups({ startedAt });
  try {
    const submitter = await checkSubmitter(
      value.address,
      value.rememe.contract,
      lookups
    );
    if (!submitter.eligible) {
      return submitter.rejection;
    }
    // What is added is stored: tokens with an error are looked up once more
    // with a provider metadata refresh.
    const rememeValidation = await validateRememeBody(body.rememe, {
      lookups,
      knownContract: submitter.contract,
      refreshOnError: true
    });
    if (!rememeValidation.valid) {
      return rememeValidation;
    }
    return {
      ...rememeValidation,
      address: value.address,
      references: value.rememe.references
    };
  } finally {
    await lookups.flushCacheWrites();
  }
}

type SubmitterCheck =
  | { eligible: true; contract?: NftContract }
  | { eligible: false; rejection: RememeRejection };

/**
 * A signer with enough TDH may submit any contract; a signer without it
 * only a contract they deployed, which needs the provider's contract record.
 */
async function checkSubmitter(
  address: string,
  contractAddress: string,
  lookups: RememeProviderLookups
): Promise<SubmitterCheck> {
  let tdhFailed = false;
  let tdhError: unknown;
  try {
    if (await hasSubmissionTdh(address)) {
      return { eligible: true };
    }
  } catch (error) {
    tdhFailed = true;
    tdhError = error;
  }
  const contract = await fetchContract(contractAddress, lookups);
  if (!contract) {
    if (tdhFailed) {
      throw tdhError;
    }
    return { eligible: false, rejection: rejection('Invalid Contract') };
  }
  if (!isContractDeployer(address, contract.contractDeployer)) {
    if (tdhFailed) {
      throw tdhError;
    }
    return { eligible: false, rejection: rejection('Insufficient TDH') };
  }
  return { eligible: true, contract };
}

async function fetchContract(
  contractAddress: string,
  lookups: RememeProviderLookups
): Promise<NftContract | null> {
  try {
    return await lookups.contractMetadata(contractAddress);
  } catch {
    return null;
  }
}

interface RememeBodyValidation {
  startedAt?: number;
  lookups?: RememeProviderLookups;
  /** The contract record a deployer check already fetched. */
  knownContract?: NftContract;
  /** Look tokens with an error up once more, refreshing the provider. */
  refreshOnError?: boolean;
}

async function validateRememeBody(
  body: any,
  {
    startedAt,
    lookups,
    knownContract,
    refreshOnError = false
  }: RememeBodyValidation = {}
) {
  if (!body) {
    return {
      valid: false,
      error: 'Empty request body'
    };
  }

  const { error, value } = rememeSchema.validate(body);

  if (error) {
    return {
      valid: false,
      error: error.message
    };
  } else if (value.token_ids.length === 0) {
    const error = 'token_ids must be an array of strings';
    return {
      valid: false,
      error: error
    };
  }
  const providerLookups = lookups ?? new RememeProviderLookups({ startedAt });
  try {
    // /add passes the contract record its deployer check already fetched, so
    // a request never looks the contract up twice.
    const myContract =
      knownContract ?? (await fetchContract(value.contract, providerLookups));
    if (!myContract) {
      return rejection('Invalid Contract');
    }
    const myNfts = await lookupTokens(
      value.contract,
      value.token_ids,
      providerLookups,
      refreshOnError
    );
    return {
      valid: !myNfts.some((n: any) => n.raw?.error || n.metadataError),
      contract: {
        ...myContract,
        address: myContract.address ?? value.contract
      },
      nfts: myNfts
    };
  } finally {
    if (!lookups) {
      await providerLookups.flushCacheWrites();
    }
  }
}

/**
 * One result per token id as sent, in the same order: ids naming the same
 * token ("1", "01", "0x1") share one lookup, while each response item
 * carries the id submitted at that position. Token metadata comes in batch
 * calls, so 100 tokens cost one provider call.
 */
async function lookupTokens(
  contract: string,
  tokenIds: string[],
  lookups: RememeProviderLookups,
  refreshOnError: boolean
): Promise<Nft[]> {
  // Validation admitted only ids with a canonical form.
  const canonicalIds = tokenIds.map((id) => canonicalTokenId(id) ?? id);
  const uniqueIds = Array.from(new Set(canonicalIds));
  const results = await fetchNfts(contract, uniqueIds, lookups, false);
  if (refreshOnError) {
    await refreshFailedTokens(contract, uniqueIds, lookups, results);
  }
  await markExistingRememes(contract, uniqueIds, lookups, results);
  return tokenIds.map((submittedId, index) => {
    const result = results.get(canonicalIds[index]) as Nft;
    if (result.metadataError) {
      return { ...result };
    }
    return { ...result, tokenId: submittedId };
  });
}

function lookupFailure(tokenId: string, error: any): Nft {
  return {
    metadataError: `Error fetching metadata for token_id ${tokenId}: ${redactProviderSecrets(String(error?.message))}`
  };
}

function hasLookupError(nft: Nft | undefined): boolean {
  return Boolean(nft?.metadataError || nft?.raw?.error);
}

/** Every id gets metadata or a metadataError entry. */
async function fetchNfts(
  contract: string,
  tokenIds: string[],
  lookups: RememeProviderLookups,
  refresh: boolean
): Promise<Map<string, Nft>> {
  let answers: Map<string, Nft | Error>;
  try {
    answers = await lookups.nftMetadataBatch(contract, tokenIds, { refresh });
  } catch (e: any) {
    answers = new Map(tokenIds.map((tokenId) => [tokenId, e]));
  }
  return new Map(
    tokenIds.map((tokenId) => {
      const answer = answers.get(tokenId);
      return [
        tokenId,
        answer === undefined || answer instanceof Error
          ? lookupFailure(tokenId, answer ?? new Error('no answer'))
          : answer
      ];
    })
  );
}

/**
 * /add stores what it adds, so tokens that came back with an error are
 * looked up once more, together, with a provider metadata refresh. A
 * refresh that could not be made keeps the provider's first answer.
 */
async function refreshFailedTokens(
  contract: string,
  tokenIds: string[],
  lookups: RememeProviderLookups,
  results: Map<string, Nft>
): Promise<void> {
  const failed = tokenIds.filter((tokenId) =>
    hasLookupError(results.get(tokenId))
  );
  if (failed.length === 0) {
    return;
  }
  const refreshed = await fetchNfts(contract, failed, lookups, true);
  for (const tokenId of failed) {
    const fresh = refreshed.get(tokenId) as Nft;
    if (!fresh.metadataError || results.get(tokenId)?.metadataError) {
      results.set(tokenId, fresh);
    }
  }
}

/** Existing-rememe checks run a few at a time, bounded by the request budget. */
async function markExistingRememes(
  contract: string,
  tokenIds: string[],
  lookups: RememeProviderLookups,
  results: Map<string, Nft>
): Promise<void> {
  const found = tokenIds.filter(
    (tokenId) => !results.get(tokenId)?.metadataError
  );
  await forEachConcurrent(
    found,
    async (tokenId) => {
      try {
        lookups.assertNotAborted();
        if (await lookups.withinBudget(rememeExists(contract, tokenId))) {
          const nftMeta = results.get(tokenId) as Nft;
          nftMeta.raw = nftMeta.raw ?? {};
          nftMeta.raw.error = 'Rememe already exists';
        }
      } catch (e: any) {
        results.set(tokenId, lookupFailure(tokenId, e));
      }
    },
    { concurrency: REMEME_LOOKUP_CONCURRENCY }
  );
}

/**
 * Checks the rememe signature and reports the branch taken. Rememes have no
 * Memes-submission form: any `signature_message` is checked as structured.
 */
async function validateSignature(
  address: string,
  signature: string,
  rememe: unknown,
  signatureMessage: string | null
): Promise<WriteSignatureCheck> {
  if (signatureMessage) {
    const signingAddress = await verifyStructuredWalletSignature({
      message: signatureMessage,
      signature,
      expectedAddress: address,
      expectedChainId: ETHEREUM_MAINNET_CHAIN_ID,
      expectedAction: 'add_rememe',
      expectedKind: 'action',
      expectedPayloadHash: hashStructuredWalletSignaturePayload(rememe)
    });
    return { format: 'structured', valid: signingAddress !== null };
  }

  if (isStructuredSignaturesRequired()) {
    return { format: 'legacy_text', valid: false };
  }

  try {
    const verifySigner = ethers.recoverAddress(
      hashMessage(JSON.stringify(rememe)),
      signature
    );
    return {
      format: 'legacy_text',
      valid: equalIgnoreCase(address, verifySigner)
    };
  } catch (e) {
    return { format: 'legacy_text', valid: false };
  }
}

function isContractDeployer(address: string, deployer?: string): boolean {
  return !!deployer && equalIgnoreCase(address, deployer);
}

export async function hasSubmissionTdh(address: string): Promise<boolean> {
  const tdh = await getTdhForAddress(address);
  return tdh >= seizeSettings().rememes_submission_tdh_threshold;
}
