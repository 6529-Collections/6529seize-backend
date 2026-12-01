import { TypedDataEncoder } from 'ethers';
import { KmsPort, KmsWallet, readKmsEd25519PublicKey } from '@/kms/kms-keys';
import {
  APP_DEVICE_GRANT_DOMAIN_V2,
  APP_DEVICE_GRANT_TYPES_V2,
  AppDeviceGrant,
  buildAppDeviceGrantMessage,
  computeAppDeviceGrantId,
  findAppDeviceGrantProblem,
  recoversToAppGrantWallet,
  serializeAppDeviceGrantMessage
} from './app-device-grant';
import {
  BOT_DEFAULT_SCOPES,
  BOT_GRANT_ORIGIN,
  buildBotDeviceGrant
} from './bot-device-grant';
import type { BotSignerRecord, SsmPort } from './bot-device-kms-keys';
import { DeviceGrantScope } from './device-grant-message';

// A bot's device grant made with its keys in KMS: the device key's public
// key from KMS, the grant built as every bot grant is, and the bot's KMS
// wallet key signing it (EIP-712 digest, ECDSA_SHA_256). One code path for
// the operator CLI (waves:bot-device-grant --kms-wallet-key) and a later
// automatic renewer.

export interface KmsBotGrant {
  /** The wallet of the KMS wallet key, lower case. */
  readonly wallet: string;
  readonly grant: AppDeviceGrant;
  readonly grantId: string;
  /** The signer record the backend reads from SSM. */
  readonly record: BotSignerRecord;
}

/**
 * Builds a bot's signing-only grant for its KMS device key and has its KMS
 * wallet key sign it. Throws unless the signature recovers to the wallet.
 */
export async function signBotDeviceGrantWithKms({
  wallet,
  deviceKms,
  deviceKeyArn,
  issuedAt,
  scopes = BOT_DEFAULT_SCOPES,
  origin = BOT_GRANT_ORIGIN
}: {
  readonly wallet: KmsWallet;
  /** KMS in the device key's region. */
  readonly deviceKms: KmsPort;
  readonly deviceKeyArn: string;
  readonly issuedAt: Date;
  readonly scopes?: readonly DeviceGrantScope[];
  readonly origin?: string;
}): Promise<KmsBotGrant> {
  const [deviceKey, address] = await Promise.all([
    readKmsEd25519PublicKey(deviceKms, deviceKeyArn),
    wallet.address()
  ]);
  const grant = buildBotDeviceGrant({
    wallet: address,
    deviceKey: deviceKey.raw,
    issuedAt,
    scopes,
    origin
  });
  const problem = findAppDeviceGrantProblem(
    grant,
    Math.floor(issuedAt.getTime() / 1000)
  );
  if (problem) {
    throw new Error(`The grant is not valid: ${problem}`);
  }
  const message = buildAppDeviceGrantMessage(grant);
  const signature = await wallet.signDigest(
    TypedDataEncoder.hash(
      APP_DEVICE_GRANT_DOMAIN_V2,
      APP_DEVICE_GRANT_TYPES_V2,
      message
    )
  );
  if (!recoversToAppGrantWallet(message, signature)) {
    throw new Error(`The KMS signature does not recover to ${address}`);
  }
  return {
    wallet: address,
    grant,
    grantId: computeAppDeviceGrantId(message),
    record: {
      device_key_arn: deviceKeyArn,
      grant_message: serializeAppDeviceGrantMessage(message),
      grant_signature: signature
    }
  };
}

const PARAMETER_ARN =
  /^arn:(aws|aws-cn|aws-us-gov):ssm:([a-z]{2}(?:-[a-z]+)+-\d):(\d{12}):parameter(\/[\w.-]+(?:\/[\w.-]+)+)$/;

/** An SSM parameter ARN, read into its parts. */
export interface SsmParameterArn {
  readonly region: string;
  readonly account: string;
  /** The parameter's name: /a/b/c. */
  readonly name: string;
}

export function parseSsmParameterArn(text: string): SsmParameterArn | null {
  const match = PARAMETER_ARN.exec(text.trim());
  return match ? { region: match[2], account: match[3], name: match[4] } : null;
}

/** Stores a bot's signer record (public), replacing the one before. */
export async function writeBotSignerRecord(
  ssm: SsmPort,
  name: string,
  record: BotSignerRecord
): Promise<void> {
  await ssm.putParameter({
    Name: name,
    Value: JSON.stringify(record),
    Type: 'String',
    Overwrite: true
  });
}
