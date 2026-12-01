import { TypedDataEncoder, TypedDataField } from 'ethers';

// The 6529 chain's EIP-712 typed data as the node drafts it, read without
// the relay service (and its database and gateway imports): what an
// operation's txId is of, and what an identity join says.

/** keyType 1: an Ethereum wallet's secp256k1 signature over the txId. */
export const WALLET_KEY_TYPE = 1;
/** The one operation the relay holds for a second signature, and its code. */
export const IDENTITY_JOIN = 'IDENTITY_JOIN';
const IDENTITY_JOIN_CODE = 0x010f;
/** A join's roles: the identity's wallet, and the wallet joining it. */
export const JOIN_ROLE_SIGNER = 0;
export const JOIN_ROLE_JOINER = 4;

/** Whether an operation type, by name or code, is IDENTITY_JOIN. */
export function isIdentityJoin(opType: string | number): boolean {
  const it = String(opType).trim();
  return (
    it.toUpperCase() === IDENTITY_JOIN || Number(it) === IDENTITY_JOIN_CODE
  );
}

export const TX_ID = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
export const ZERO_WORD = '0x' + '0'.repeat(64);
/** A wallet's key id in a header: 12 zero bytes, then its address. */
const ADDRESS_WORD = /^0x0{24}([0-9a-f]{40})$/;

export interface ChainTypedData {
  readonly domain: Record<string, unknown>;
  readonly primaryType: string;
  readonly types: Record<string, TypedDataField[]>;
  readonly message: Record<string, unknown>;
}

/**
 * The EIP-712 digest of typed data (what a wallet signs), or null. Its
 * types must make its primaryType the struct signed, so what is read from
 * the message is what the digest is of.
 */
export function typedDataDigest(typedData: ChainTypedData): string | null {
  try {
    const { EIP712Domain: _domain, ...types } = typedData.types ?? {};
    if (TypedDataEncoder.getPrimaryType(types) !== typedData.primaryType) {
      return null;
    }
    return TypedDataEncoder.hash(
      typedData.domain as never,
      types,
      typedData.message
    ).toLowerCase();
  } catch {
    return null;
  }
}

/** What an identity join's typed data says, so what its signers sign. */
export interface JoinTerms {
  readonly principal: string;
  /** The identity's wallet, which signs it in role 0. */
  readonly signer: string;
  /** The wallet joining the identity, which signs it in role 4. */
  readonly joiner: string;
  /** Unix ms: the window the chain takes it in. */
  readonly notBefore: number;
  readonly expiresAt: number;
}

/** The EIP-712 types of the fields read from a join, as the node drafts it. */
const JOIN_FIELDS: Record<string, Record<string, string>> = {
  IdentityJoin: { header: 'TxHeader', body: 'IdentityJoinBody' },
  TxHeader: {
    principal: 'bytes32',
    keyType: 'uint8',
    keyId: 'bytes32',
    notBefore: 'uint64',
    expiresAt: 'uint64'
  },
  IdentityJoinBody: { wallet: 'address' }
};

/**
 * The terms of an identity join a wallet signs, read from its typed data
 * (the node's draft: an IdentityJoin of a TxHeader and an IdentityJoinBody),
 * or null when it is no such join. The typed data hashes to the txId every
 * signature is of, so these are what was signed.
 */
export function joinTermsOf(typedData: ChainTypedData): JoinTerms | null {
  if (typedData?.primaryType !== 'IdentityJoin') return null;
  for (const [struct, fields] of Object.entries(JOIN_FIELDS)) {
    const members = typedData.types?.[struct];
    if (!Array.isArray(members)) return null;
    for (const [name, type] of Object.entries(fields)) {
      if (!members.some((it) => it?.name === name && it?.type === type)) {
        return null;
      }
    }
  }
  const { header, body } = (typedData.message ?? {}) as {
    header?: Record<string, unknown>;
    body?: Record<string, unknown>;
  };
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim().toLowerCase() : '';
  const principal = text(header?.principal);
  const keyId = ADDRESS_WORD.exec(text(header?.keyId));
  const joiner = text(body?.wallet);
  const notBefore = Number(header?.notBefore);
  const expiresAt = Number(header?.expiresAt);
  if (
    !TX_ID.test(principal) ||
    principal === ZERO_WORD ||
    Number(header?.keyType) !== WALLET_KEY_TYPE ||
    !keyId ||
    !ADDRESS.test(joiner) ||
    !Number.isSafeInteger(notBefore) ||
    !Number.isSafeInteger(expiresAt)
  ) {
    return null;
  }
  return {
    principal,
    signer: '0x' + keyId[1],
    joiner,
    notBefore,
    expiresAt
  };
}
