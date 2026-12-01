import { createPublicKey, KeyObject } from 'node:crypto';
import {
  GetPublicKeyCommand,
  GetPublicKeyCommandOutput,
  KMSClient,
  SignCommand,
  SignCommandInput,
  SignCommandOutput
} from '@aws-sdk/client-kms';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { getBytes, hashMessage, Signature } from 'ethers';
import { ethereumAddressOfSpki, recoverKmsSignature } from './kms-secp256k1';

/** Temporary credentials, as an AWS SDK client's `credentials` takes them. */
export interface AwsTemporaryCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly expiration?: Date;
}

export type AwsCredentialsProvider = () => Promise<AwsTemporaryCredentials>;

/** The two KMS calls a signing key needs (a seam for tests). */
export interface KmsPort {
  getPublicKey(keyId: string): Promise<GetPublicKeyCommandOutput>;
  sign(input: SignCommandInput): Promise<SignCommandOutput>;
}

/**
 * Short timeouts, as Drop Forge's report signing uses: a signature is
 * waited on by a write, which falls back to unsigned when it fails.
 */
export function shortTimeoutHandler(): NodeHttpHandler {
  return new NodeHttpHandler({
    connectionTimeout: 2_000,
    requestTimeout: 5_000
  });
}

export function kmsClient(
  region: string,
  credentials?: AwsCredentialsProvider
): KMSClient {
  return new KMSClient({
    region,
    maxAttempts: 2,
    requestHandler: shortTimeoutHandler(),
    ...(credentials ? { credentials } : {})
  });
}

export function kmsPortOf(client: KMSClient): KmsPort {
  return {
    getPublicKey: (KeyId) => client.send(new GetPublicKeyCommand({ KeyId })),
    sign: (input) => client.send(new SignCommand(input))
  };
}

const PARTITION = '(aws|aws-cn|aws-us-gov)';
const KMS_KEY_ARN = new RegExp(
  `^arn:${PARTITION}:kms:([a-z]{2}(?:-[a-z]+)+-\\d):(\\d{12}):(key/[0-9a-zA-Z-]{1,128}|alias/[a-zA-Z0-9/_-]{1,250})$`
);

/** A KMS key (or alias) ARN, read into its parts. */
export interface KmsKeyArn {
  readonly arn: string;
  readonly partition: string;
  readonly region: string;
  readonly account: string;
}

/** A KMS key or alias ARN's parts, or null when it is no such ARN. */
export function parseKmsKeyArn(text: string): KmsKeyArn | null {
  const arn = text.trim();
  const match = KMS_KEY_ARN.exec(arn);
  return match
    ? { arn, partition: match[1], region: match[2], account: match[3] }
    : null;
}

/** A KMS Ed25519 key's public key: raw (0x and 64 hex) and as a KeyObject. */
export interface KmsEd25519PublicKey {
  readonly raw: string;
  readonly key: KeyObject;
}

const ED25519_RAW_BYTES = 32;

/** KMS answered, but the key is not the kind of key asked for. */
export class KmsKeyKindError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'KmsKeyKindError';
  }
}

/**
 * The public key of a KMS Ed25519 signing key (ECC_NIST_EDWARDS25519,
 * SIGN_VERIFY). Throws when the key is anything else.
 */
export async function readKmsEd25519PublicKey(
  kms: KmsPort,
  keyId: string
): Promise<KmsEd25519PublicKey> {
  const answer = await kms.getPublicKey(keyId);
  if (
    answer.KeySpec !== 'ECC_NIST_EDWARDS25519' ||
    answer.KeyUsage !== 'SIGN_VERIFY' ||
    !answer.PublicKey
  ) {
    throw new KmsKeyKindError(
      'the device key is not an ECC_NIST_EDWARDS25519 SIGN_VERIFY key'
    );
  }
  const spki = Buffer.from(answer.PublicKey);
  let key: KeyObject;
  try {
    key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch {
    throw new KmsKeyKindError("the device key's public key can't be read");
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new KmsKeyKindError("the device key's public key is not Ed25519");
  }
  return {
    raw: `0x${spki.subarray(spki.length - ED25519_RAW_BYTES).toString('hex')}`,
    key
  };
}

/**
 * An Ethereum wallet whose secp256k1 key is held in KMS
 * (ECC_SECG_P256K1, SIGN_VERIFY): it signs 32-byte digests (DIGEST,
 * ECDSA_SHA_256) as 65-byte Ethereum signatures, each checked to recover
 * to the key's own address before it is returned.
 */
export class KmsWallet {
  private addressRead: Promise<string> | null = null;

  constructor(
    private readonly kms: KmsPort,
    readonly keyId: string
  ) {}

  /** The key's address, lower case: read from KMS once. */
  address(): Promise<string> {
    this.addressRead ??= this.readAddress().catch((error) => {
      this.addressRead = null;
      throw error;
    });
    return this.addressRead;
  }

  private async readAddress(): Promise<string> {
    const answer = await this.kms.getPublicKey(this.keyId);
    if (
      answer.KeySpec !== 'ECC_SECG_P256K1' ||
      answer.KeyUsage !== 'SIGN_VERIFY' ||
      !answer.PublicKey
    ) {
      throw new KmsKeyKindError(
        'the wallet key is not an ECC_SECG_P256K1 SIGN_VERIFY key'
      );
    }
    const address = ethereumAddressOfSpki(answer.PublicKey);
    if (!address) {
      throw new KmsKeyKindError("the wallet key's public key can't be read");
    }
    return address;
  }

  /** The 65-byte signature (r, s, v) of a 32-byte digest, lower case. */
  async signDigest(digest: string): Promise<string> {
    const address = await this.address();
    const bytes = getBytes(digest);
    if (bytes.length !== 32) {
      throw new Error('A wallet signs 32-byte digests only');
    }
    const answer = await this.kms.sign({
      KeyId: this.keyId,
      Message: bytes,
      MessageType: 'DIGEST',
      SigningAlgorithm: 'ECDSA_SHA_256'
    });
    if (!answer.Signature) {
      throw new Error('KMS returned no signature');
    }
    const signature: Signature | null = recoverKmsSignature(
      answer.Signature,
      digest,
      address
    );
    if (!signature) {
      throw new Error("KMS's signature does not recover to the wallet");
    }
    return signature.serialized.toLowerCase();
  }

  /** An EIP-191 personal_sign signature of a text message. */
  signMessage(message: string): Promise<string> {
    return this.signDigest(hashMessage(message));
  }
}
