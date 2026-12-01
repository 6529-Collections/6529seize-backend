import { NodeHttpHandler } from '@smithy/node-http-handler';
import {
  GetPublicKeyCommand,
  KMSClient,
  SignCommand
} from '@aws-sdk/client-kms';
import { getBytes, Transaction } from 'ethers';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import {
  decodeKmsSignature as decodeKmsSecp256k1Signature,
  ethereumAddressOfSpki,
  recoverKmsSignature
} from '@/kms/kms-secp256k1';

const launchSafetyError = (message: string) => new LaunchSafetyError(message);

export function decodeKmsSignature(der: Uint8Array): { r: string; s: string } {
  return decodeKmsSecp256k1Signature(der, launchSafetyError);
}

export class KmsTransactionSigner {
  private verified = false;
  constructor(
    private readonly keyId: string,
    private readonly address: string,
    private readonly client = new KMSClient({
      maxAttempts: 2,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 2000,
        socketTimeout: 10000
      })
    })
  ) {}

  async verify(): Promise<void> {
    if (this.verified) return;
    const key = await this.client.send(
      new GetPublicKeyCommand({ KeyId: this.keyId })
    );
    if (
      key.KeySpec !== 'ECC_SECG_P256K1' ||
      key.KeyUsage !== 'SIGN_VERIFY' ||
      !key.PublicKey
    )
      throw new LaunchSafetyError(
        'KMS key must be ECC_SECG_P256K1 SIGN_VERIFY'
      );
    const address = ethereumAddressOfSpki(key.PublicKey);
    if (!address) throw new LaunchSafetyError('KMS public key is invalid');
    if (address !== this.address.toLowerCase())
      throw new LaunchSafetyError(
        'KMS key does not match the configured signer'
      );
    this.verified = true;
  }

  async sign(unsigned: string): Promise<string> {
    await this.verify();
    const tx = Transaction.from(unsigned);
    if (tx.signature)
      throw new LaunchSafetyError('Expected an unsigned transaction');
    const result = await this.client.send(
      new SignCommand({
        KeyId: this.keyId,
        Message: getBytes(tx.unsignedHash),
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256'
      })
    );
    if (!result.Signature)
      throw new LaunchSafetyError('KMS returned no signature');
    const signature = recoverKmsSignature(
      result.Signature,
      tx.unsignedHash,
      this.address,
      launchSafetyError
    );
    if (!signature)
      throw new LaunchSafetyError(
        'KMS signature did not recover to the configured signer'
      );
    tx.signature = signature;
    return tx.serialized;
  }
}
