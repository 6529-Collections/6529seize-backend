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
import { RememeProviderLookups } from './rememe-provider-lookups';

/** Each token id costs provider lookups, so one request is bounded. */
export const MAX_REMEME_TOKEN_IDS = 100;
/** Token lookups run a few at a time. */
export const REMEME_LOOKUP_CONCURRENCY = 5;
const MAX_REMEME_REFERENCES = 1000;

type RememeRejection = { valid: false; error: string };

function rejection(error: string): RememeRejection {
  return { valid: false, error };
}

const rememeSchema = Joi.object({
  contract: Joi.string().max(100).required(),
  token_ids: Joi.array()
    .items(Joi.string().max(100))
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
  const validation = await validateRememeBody(req.body);
  req.validatedBody = validation;
  next();
}

/**
 * Checks the request shape and the wallet signature before any provider
 * lookup, so only signed submissions reach the metadata provider.
 */
export async function validateRememeAdd(req: any, res: any, next: any) {
  req.validatedBody = await validateRememeAddBody(req.body);
  next();
}

async function validateRememeAddBody(body: any): Promise<any> {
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
  const signatureValidation = await validateSignature(
    value.address,
    value.signature,
    value.rememe,
    value.signature_message ?? null
  );
  if (!signatureValidation) {
    return { valid: false, error: 'Invalid signature' };
  }
  // Provider lookups start only after the signature check, and the
  // contract deployer is looked up only for a signer without enough TDH.
  const lookups = new RememeProviderLookups();
  const submitter = await checkSubmitter(
    value.address,
    value.rememe.contract,
    lookups
  );
  if (!submitter.eligible) {
    return submitter.rejection;
  }
  const rememeValidation = await validateRememeBody(
    body.rememe,
    lookups,
    submitter.contract
  );
  if (!rememeValidation.valid) {
    return rememeValidation;
  }
  return {
    ...rememeValidation,
    address: value.address,
    references: value.rememe.references
  };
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
  if (await hasSubmissionTdh(address)) {
    return { eligible: true };
  }
  const contract = await fetchContract(contractAddress, lookups);
  if (!contract) {
    return { eligible: false, rejection: rejection('Invalid Contract') };
  }
  if (!isContractDeployer(address, contract.contractDeployer)) {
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

async function validateRememeBody(
  body: any,
  lookups?: RememeProviderLookups,
  knownContract?: NftContract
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
  const providerLookups = lookups ?? new RememeProviderLookups();
  // /add passes the contract record its deployer check already fetched, so
  // a request never looks the contract up twice.
  const myContract =
    knownContract ?? (await fetchContract(value.contract, providerLookups));
  if (!myContract) {
    return rejection('Invalid Contract');
  }
  const myNfts = await lookupTokens(
    value.contract,
    uniqueTokenIds(value.token_ids),
    providerLookups
  );
  return {
    valid: !myNfts.some((n: any) => n.raw?.error || n.metadataError),
    contract: {
      ...myContract,
      address: myContract.address ?? value.contract
    },
    nfts: myNfts
  };
}

/** Repeated token ids are looked up and reported once, in first-seen order. */
function uniqueTokenIds(tokenIds: string[]): string[] {
  return Array.from(new Set(tokenIds));
}

async function lookupTokens(
  contract: string,
  tokenIds: string[],
  lookups: RememeProviderLookups
): Promise<Nft[]> {
  // lookupToken answers every failure itself, so every index is filled; an
  // unexpected rejection would be rethrown by forEachConcurrent, not skipped.
  const nfts: Nft[] = [];
  await forEachConcurrent(
    tokenIds.keys(),
    async (index) => {
      nfts[index] = await lookupToken(contract, tokenIds[index], lookups);
    },
    { concurrency: REMEME_LOOKUP_CONCURRENCY }
  );
  return nfts;
}

async function lookupToken(
  contract: string,
  tokenId: string,
  lookups: RememeProviderLookups
): Promise<Nft> {
  try {
    const nftMeta = await lookups.nftMetadata(contract, tokenId);
    const exists = await rememeExists(contract, tokenId);
    if (exists) {
      nftMeta.raw = nftMeta.raw ?? {};
      nftMeta.raw.error = 'Rememe already exists';
    }
    return nftMeta;
  } catch (e: any) {
    return {
      metadataError: `Error fetching metadata for token_id ${tokenId}: ${redactProviderSecrets(String(e?.message))}`
    };
  }
}

async function validateSignature(
  address: string,
  signature: string,
  rememe: unknown,
  signatureMessage: string | null
): Promise<boolean> {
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
    return signingAddress !== null;
  }

  if (isStructuredSignaturesRequired()) {
    return false;
  }

  try {
    const verifySigner = ethers.recoverAddress(
      hashMessage(JSON.stringify(rememe)),
      signature
    );
    return equalIgnoreCase(address, verifySigner);
  } catch (e) {
    return false;
  }
}

function isContractDeployer(address: string, deployer?: string): boolean {
  return !!deployer && equalIgnoreCase(address, deployer);
}

export async function hasSubmissionTdh(address: string): Promise<boolean> {
  const tdh = await getTdhForAddress(address);
  return tdh >= seizeSettings().rememes_submission_tdh_threshold;
}
