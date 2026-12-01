import { createPublicKey, KeyObject, sign as signWithKey } from 'node:crypto';
import type { GetPublicKeyCommandOutput } from '@aws-sdk/client-kms';
import type { Parameter } from '@aws-sdk/client-ssm';
import { SigningKey } from 'ethers';
import { ed25519PrivateKeyFromSeed } from '@/api/device-signing/bot-device-grant';
import type {
  BotSignerAws,
  SsmPort,
  StsPort
} from '@/api/device-signing/bot-device-kms-keys';
import type {
  AwsCredentialsProvider,
  AwsTemporaryCredentials,
  KmsPort
} from '@/kms/kms-keys';
import {
  TEST_BOT_DEVICE_SEED,
  TEST_BOT_WALLET_KEY
} from './bot-device-signing.fixture';

// Fake AWS for the bots' KMS keys: STS, SSM Parameter Store and KMS in
// memory, signing with local test keys. Test values only, never real keys
// or accounts.

export const TEST_BOTS_ACCOUNT = '111122223333';
export const TEST_SIGNER_ROLE_ARN = `arn:aws:iam::${TEST_BOTS_ACCOUNT}:role/bots-device-signer`;
export const TEST_SIGNER_PATH = '/6529-bots/test/signers';
export const TEST_SIGNER_PATH_ARN = `arn:aws:ssm:us-east-1:${TEST_BOTS_ACCOUNT}:parameter${TEST_SIGNER_PATH}`;
export const TEST_DEVICE_KEY_ARN = `arn:aws:kms:us-east-1:${TEST_BOTS_ACCOUNT}:key/0f0e0d0c-1111-4222-8333-944455556666`;
export const TEST_SECP256K1_KEY_ARN = `arn:aws:kms:us-east-1:${TEST_BOTS_ACCOUNT}:key/1a2b3c4d-1111-4222-8333-944455556666`;
/** A fake session key id: never a real credential. */
export const TEST_SESSION_SECRET = 'fake-secret-access-key-for-tests';

/** A key held in the fake KMS. */
export type FakeKmsKey =
  | {
      readonly kind: 'ed25519';
      readonly privateKey: KeyObject;
      readonly keySpec?: string;
      readonly keyUsage?: string;
    }
  | {
      readonly kind: 'secp256k1';
      readonly signingKey: SigningKey;
      readonly keySpec?: string;
      readonly keyUsage?: string;
      /** Return the high-s twin of each signature, as KMS may. */
      readonly highS?: boolean;
    };

function derInteger(value: bigint): Buffer {
  let hex = value.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  let bytes = Buffer.from(hex, 'hex');
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return Buffer.concat([Buffer.from([2, bytes.length]), bytes]);
}

/** An ECDSA signature as KMS returns it: ASN.1 DER of r and s. */
export function derSignature(r: bigint, s: bigint): Buffer {
  const integers = Buffer.concat([derInteger(r), derInteger(s)]);
  return Buffer.concat([Buffer.from([0x30, integers.length]), integers]);
}

const CURVE_ORDER = BigInt(
  '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);

function secp256k1Spki(signingKey: SigningKey): Buffer {
  const point = Buffer.from(signingKey.publicKey.slice(2), 'hex');
  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'secp256k1',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33, 65).toString('base64url')
    },
    format: 'jwk'
  }).export({ format: 'der', type: 'spki' });
}

export interface FakeAwsCall {
  readonly service: 'sts' | 'ssm' | 'kms';
  readonly action: string;
  readonly region: string;
  readonly input: Record<string, unknown>;
  /** The credentials the call was made with (SSM and KMS). */
  readonly credentials?: AwsTemporaryCredentials;
}

/** STS, SSM and KMS in memory. */
export class FakeBotAws implements BotSignerAws {
  readonly calls: FakeAwsCall[] = [];
  readonly parameters = new Map<string, string>();
  readonly keys = new Map<string, FakeKmsKey>();
  /** Actions that fail: assumeRole, getParametersByPath, getPublicKey, sign. */
  readonly failing = new Set<string>();
  /** How long assumed credentials last. */
  sessionMs = 15 * 60_000;
  private sessions = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The test bot's DN1 device key, and a secp256k1 key (another key spec). */
  static withTestKeys(now?: () => number): FakeBotAws {
    const aws = new FakeBotAws(now);
    aws.keys.set(TEST_DEVICE_KEY_ARN, {
      kind: 'ed25519',
      privateKey: ed25519PrivateKeyFromSeed(TEST_BOT_DEVICE_SEED)
    });
    aws.keys.set(TEST_SECP256K1_KEY_ARN, {
      kind: 'secp256k1',
      signingKey: new SigningKey(TEST_BOT_WALLET_KEY),
      highS: true
    });
    return aws;
  }

  callsOf(action: string): FakeAwsCall[] {
    return this.calls.filter((call) => call.action === action);
  }

  private fail(action: string): void {
    if (this.failing.has(action)) {
      const error = new Error(`${action} is unavailable`);
      error.name = 'ServiceUnavailableException';
      throw error;
    }
  }

  sts(region: string): StsPort {
    return {
      assumeRole: async (input) => {
        this.calls.push({
          service: 'sts',
          action: 'assumeRole',
          region,
          input: { ...input }
        });
        this.fail('assumeRole');
        this.sessions++;
        return {
          $metadata: {},
          Credentials: {
            AccessKeyId: `ASIAFAKE${this.sessions}`,
            SecretAccessKey: TEST_SESSION_SECRET,
            SessionToken: `fake-session-token-${this.sessions}`,
            Expiration: new Date(this.now() + this.sessionMs)
          }
        };
      }
    };
  }

  ssm(region: string, credentials?: AwsCredentialsProvider): SsmPort {
    return {
      getParametersByPath: async (input) => {
        const used = credentials ? await credentials() : undefined;
        this.calls.push({
          service: 'ssm',
          action: 'getParametersByPath',
          region,
          input: { ...input },
          credentials: used
        });
        this.fail('getParametersByPath');
        const prefix = `${input.Path}/`;
        const all: Parameter[] = Array.from(this.parameters.entries())
          .filter(
            ([name]) =>
              name.startsWith(prefix) &&
              !name.slice(prefix.length).includes('/')
          )
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([Name, Value]) => ({ Name, Value, Type: 'String' }));
        const start = Number(input.NextToken ?? 0);
        const size = input.MaxResults ?? 10;
        const page = all.slice(start, start + size);
        return {
          $metadata: {},
          Parameters: page,
          NextToken:
            start + size < all.length ? String(start + size) : undefined
        };
      },
      putParameter: async (input) => {
        const used = credentials ? await credentials() : undefined;
        this.calls.push({
          service: 'ssm',
          action: 'putParameter',
          region,
          input: { ...input },
          credentials: used
        });
        this.fail('putParameter');
        this.parameters.set(input.Name!, input.Value!);
        return { $metadata: {}, Version: 1 };
      }
    };
  }

  kms(region: string, credentials?: AwsCredentialsProvider): KmsPort {
    return {
      getPublicKey: async (keyId) => {
        const used = credentials ? await credentials() : undefined;
        this.calls.push({
          service: 'kms',
          action: 'getPublicKey',
          region,
          input: { KeyId: keyId },
          credentials: used
        });
        this.fail('getPublicKey');
        const key = this.keyOf(keyId);
        const answer: GetPublicKeyCommandOutput = {
          $metadata: {},
          KeyId: keyId,
          KeyUsage: (key.keyUsage ?? 'SIGN_VERIFY') as never,
          KeySpec: (key.keySpec ??
            (key.kind === 'ed25519'
              ? 'ECC_NIST_EDWARDS25519'
              : 'ECC_SECG_P256K1')) as never,
          PublicKey:
            key.kind === 'ed25519'
              ? createPublicKey(key.privateKey).export({
                  format: 'der',
                  type: 'spki'
                })
              : secp256k1Spki(key.signingKey)
        };
        return answer;
      },
      sign: async (input) => {
        const used = credentials ? await credentials() : undefined;
        this.calls.push({
          service: 'kms',
          action: 'sign',
          region,
          input: { ...input },
          credentials: used
        });
        this.fail('sign');
        const key = this.keyOf(input.KeyId!);
        const message = Buffer.from(input.Message!);
        if (key.kind === 'ed25519') {
          if (
            input.MessageType !== 'RAW' ||
            input.SigningAlgorithm !== 'ED25519_SHA_512'
          ) {
            throw new Error('ValidationException: wrong algorithm');
          }
          return {
            $metadata: {},
            Signature: signWithKey(null, message, key.privateKey)
          };
        }
        if (
          input.MessageType !== 'DIGEST' ||
          input.SigningAlgorithm !== 'ECDSA_SHA_256' ||
          message.length !== 32
        ) {
          throw new Error('ValidationException: wrong algorithm');
        }
        const signature = key.signingKey.sign(message);
        const s = BigInt(signature.s);
        return {
          $metadata: {},
          Signature: derSignature(
            BigInt(signature.r),
            key.highS ? CURVE_ORDER - s : s
          )
        };
      }
    };
  }

  private keyOf(keyId: string): FakeKmsKey {
    const key = this.keys.get(keyId);
    if (!key) {
      const error = new Error(`Key '${keyId}' does not exist`);
      error.name = 'NotFoundException';
      throw error;
    }
    return key;
  }
}
