import { KmsPort, readKmsEd25519PublicKey } from '@/kms/kms-keys';
import {
  AppDeviceGrant,
  AppDeviceGrantTypedDataMessage,
  buildAppDeviceGrantMessage,
  computeAppDeviceGrantId,
  findAppDeviceGrantProblem,
  recoversToAppGrantWallet,
  serializeAppDeviceGrantMessage
} from './app-device-grant';
import {
  botDeviceGrantTypedData,
  buildBotDeviceGrant
} from './bot-device-grant';
import { findBotRelayGrantProblem } from './bot-device-keys';
import type { BotSignerRecord, SsmPort } from './bot-device-kms-keys';

// A bot's device grant for its device key held in KMS. The device's public
// key comes from KMS; the grant is the bot grant every bot gets (post and
// react, origin 6529.io, 180 days, v2, no encrypted messages); the bot's
// existing wallet signs its typed data in its own wallet app. The grant is
// rebuilt byte for byte from the wallet, device key and issuedAt, so the
// typed data can be sent to the wallet's holder and the record finished
// when the signature comes back.

/** A bot grant for a KMS device key, ready for its wallet to sign. */
export interface KmsBotGrant {
  readonly deviceKeyArn: string;
  readonly grant: AppDeviceGrant;
  readonly message: AppDeviceGrantTypedDataMessage;
  readonly grantId: string;
  /** For eth_signTypedData_v4 in any wallet. */
  readonly typedData: unknown;
}

/**
 * Builds a bot's grant for its KMS device key (ECC_NIST_EDWARDS25519).
 * Throws when the key is no such key or the grant would not pass the
 * backend's or the relays' checks at `nowSeconds`.
 */
export async function buildKmsBotGrant({
  deviceKms,
  deviceKeyArn,
  wallet,
  issuedAt,
  nowSeconds = Math.floor(issuedAt.getTime() / 1000)
}: {
  /** KMS in the device key's region. */
  readonly deviceKms: KmsPort;
  readonly deviceKeyArn: string;
  /** The bot's wallet that signs: 0x and 40 hex. */
  readonly wallet: string;
  readonly issuedAt: Date;
  readonly nowSeconds?: number;
}): Promise<KmsBotGrant> {
  const deviceKey = await readKmsEd25519PublicKey(deviceKms, deviceKeyArn);
  const grant = buildBotDeviceGrant({
    wallet,
    deviceKey: deviceKey.raw,
    issuedAt
  });
  const problem =
    findAppDeviceGrantProblem(grant, nowSeconds) ??
    findBotRelayGrantProblem(grant);
  if (problem) {
    throw new Error(`The grant is not valid: ${problem}`);
  }
  const message = buildAppDeviceGrantMessage(grant);
  return {
    deviceKeyArn,
    grant,
    message,
    grantId: computeAppDeviceGrantId(message),
    typedData: botDeviceGrantTypedData(message)
  };
}

/**
 * The signer record of a grant and its wallet's signature. Throws unless
 * the signature is the grant wallet's own (an EOA's EIP-712 signature).
 */
export function botSignerRecordOf(
  built: KmsBotGrant,
  signature: string
): BotSignerRecord {
  const sig = signature.trim().toLowerCase();
  if (
    !/^0x[0-9a-f]{130}$/.test(sig) ||
    !recoversToAppGrantWallet(built.message, sig)
  ) {
    throw new Error(
      `The signature is not ${built.grant.wallet}'s own over this grant; a bot grant needs a wallet with its own key, and the same --issued-at`
    );
  }
  return {
    device_key_arn: built.deviceKeyArn,
    grant_message: serializeAppDeviceGrantMessage(built.message),
    grant_signature: sig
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
