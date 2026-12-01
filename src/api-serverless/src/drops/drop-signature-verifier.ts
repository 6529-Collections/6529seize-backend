import { ApiCreateDropRequest } from '../generated/models/ApiCreateDropRequest';
import { ethers } from 'ethers';
import { env } from '@/env';
import { verifyMemesSubmissionSignature } from '@/api/wallet-signatures/memes-submission-signature';
import { dropHasher, DropHasher } from './drop-hasher';
import {
  ETHEREUM_MAINNET_CHAIN_ID,
  hashWalletSignatureMessage,
  isStructuredSignaturesRequired,
  parseStructuredWalletSignatureMessage,
  recoverWalletMessageSigner,
  verifyContractWalletSignatureHash,
  verifyStructuredWalletSignature
} from '../wallet-signatures/structured-wallet-signatures';
import {
  recordWriteSignatureFormat,
  WriteSignatureCheck,
  WriteSignatureSurface
} from '@/api/wallet-signatures/write-signature-format-metrics';

type StructuredDropSignatureRequest = ApiCreateDropRequest & {
  signature_message?: string | null;
};

interface DropSignatureCheck {
  wallets: string[];
  drop: StructuredDropSignatureRequest;
  termsOfService: string | null;
  waveName?: string | null;
  audience?: string | null;
  /**
   * Counts this check in the signature-format metric under this surface.
   * Only client writes pass it; re-checks such as the chain mirror's do not,
   * so they never inflate the series.
   */
  recordAs?: WriteSignatureSurface;
}

export class DropSignatureVerifier {
  constructor(private readonly dropHasher: DropHasher) {}

  public async isDropSignedByAnyOfGivenWallets(
    request: DropSignatureCheck
  ): Promise<boolean> {
    const check = await this.verifyDropSignature(request);
    if (check && request.recordAs) {
      recordWriteSignatureFormat({ surface: request.recordAs, ...check });
    }
    return check?.valid ?? false;
  }

  /**
   * The verification result with the signature format of the branch taken,
   * or null when there is nothing to verify (no wallets or no signature).
   */
  private async verifyDropSignature({
    wallets,
    drop,
    termsOfService,
    waveName = null,
    audience = null
  }: DropSignatureCheck): Promise<WriteSignatureCheck | null> {
    if (!wallets.length) {
      return null;
    }

    const signature = drop.signature;
    if (!signature) {
      return null;
    }
    const hash = this.dropHasher.hash({
      drop,
      termsOfService
    });
    const structuredMessage = drop.signature_message ?? null;
    if (structuredMessage?.trimStart().startsWith('{')) {
      const valid = await verifyMemesSubmissionSignature({
        message: structuredMessage,
        signature,
        drop,
        wallets,
        payloadHash: hash,
        termsOfService,
        expectedWaveId: env.getStringOrNull('MAIN_STAGE_WAVE_ID'),
        expectedWaveName: waveName,
        expectedAudience: audience
      });
      return { format: 'memes_submission', valid };
    }
    if (structuredMessage) {
      const valid = await this.verifyStructuredDropSignature({
        structuredMessage,
        signature,
        signerAddress: drop.signer_address,
        hash,
        wallets
      });
      return { format: 'structured', valid };
    }

    if (isStructuredSignaturesRequired()) {
      return { format: 'legacy_text', valid: false };
    }

    const signingAddresses = await this.getSigningAddresses({
      hash,
      clientSignature: signature,
      signerAddress: drop.signer_address,
      candidateWallets: wallets
    });
    const walletSet = new Set(wallets.map((it) => it.toLowerCase()));
    return {
      format: 'legacy_text',
      valid: signingAddresses.some((signingAddress) =>
        walletSet.has(signingAddress)
      )
    };
  }

  private async verifyStructuredDropSignature({
    structuredMessage,
    signature,
    signerAddress,
    hash,
    wallets
  }: {
    structuredMessage: string;
    signature: string;
    signerAddress?: string;
    hash: string;
    wallets: string[];
  }): Promise<boolean> {
    const expectedAddress = this.getStructuredSigningAddress(
      structuredMessage,
      signerAddress
    );
    if (!expectedAddress) {
      return false;
    }
    const signingAddress = await verifyStructuredWalletSignature({
      message: structuredMessage,
      signature,
      expectedAddress,
      expectedChainId: ETHEREUM_MAINNET_CHAIN_ID,
      expectedAction: 'create_drop',
      expectedKind: 'action',
      expectedPayloadHash: hash
    });
    if (!signingAddress) {
      return false;
    }
    const walletSet = new Set(wallets.map((it) => it.toLowerCase()));
    return walletSet.has(signingAddress);
  }

  private getStructuredSigningAddress(
    structuredMessage: string,
    signerAddress?: string
  ): string | null {
    if (signerAddress) {
      return signerAddress;
    }
    return (
      parseStructuredWalletSignatureMessage(structuredMessage)?.wallet ?? null
    );
  }

  private async getSigningAddresses({
    hash,
    clientSignature,
    signerAddress,
    candidateWallets
  }: {
    hash: string;
    clientSignature: string;
    signerAddress?: string;
    candidateWallets: string[];
  }): Promise<string[]> {
    try {
      const signingAddresses = this.filterBySignerAddress({
        signerAddress,
        signingAddresses: [
          this.recoverTextSigningAddress({ hash, clientSignature }),
          this.recoverRawHashBytesSigningAddress({ hash, clientSignature })
        ]
      });
      const seen = new Set(signingAddresses);
      const contractWalletCandidates = this.getContractWalletCandidates({
        signerAddress,
        candidateWallets
      });
      for (const candidateAddress of contractWalletCandidates) {
        if (seen.has(candidateAddress)) {
          continue;
        }
        const contractSignatureMatches =
          await this.isLegacyContractWalletDropSignature({
            address: candidateAddress,
            hash,
            clientSignature
          });
        if (contractSignatureMatches) {
          signingAddresses.push(candidateAddress);
          seen.add(candidateAddress);
        }
      }
      return signingAddresses;
    } catch {
      return [];
    }
  }

  private recoverTextSigningAddress({
    hash,
    clientSignature
  }: {
    hash: string;
    clientSignature: string;
  }): string | null {
    try {
      return recoverWalletMessageSigner(hash, clientSignature);
    } catch {
      return null;
    }
  }

  private recoverRawHashBytesSigningAddress({
    hash,
    clientSignature
  }: {
    hash: string;
    clientSignature: string;
  }): string | null {
    try {
      return recoverWalletMessageSigner(
        ethers.getBytes(this.toBytes32Hex(hash)),
        clientSignature
      );
    } catch {
      return null;
    }
  }

  private async isLegacyContractWalletDropSignature({
    address,
    hash,
    clientSignature
  }: {
    address: string;
    hash: string;
    clientSignature: string;
  }): Promise<boolean> {
    const rawHash = this.toBytes32Hex(hash);
    const candidateHashes = new Set([
      rawHash,
      hashWalletSignatureMessage(hash),
      hashWalletSignatureMessage(ethers.getBytes(rawHash))
    ]);
    for (const messageHash of Array.from(candidateHashes)) {
      const isValid = await verifyContractWalletSignatureHash({
        address,
        chainId: ETHEREUM_MAINNET_CHAIN_ID,
        messageHash,
        signature: clientSignature
      });
      if (isValid) {
        return true;
      }
    }
    return false;
  }

  private getContractWalletCandidates({
    signerAddress,
    candidateWallets
  }: {
    signerAddress?: string;
    candidateWallets: string[];
  }): string[] {
    if (signerAddress) {
      const normalizedSignerAddress = this.normalizeAddress(signerAddress);
      return normalizedSignerAddress ? [normalizedSignerAddress] : [];
    }
    const candidates = new Set<string>();
    for (const wallet of candidateWallets) {
      const normalized = this.normalizeAddress(wallet);
      if (normalized) {
        candidates.add(normalized);
      }
    }
    return Array.from(candidates);
  }

  private normalizeAddress(address: string): string | null {
    return ethers.isAddress(address) ? address.toLowerCase() : null;
  }

  private toBytes32Hex(hash: string): string {
    return hash.startsWith('0x') ? hash : `0x${hash}`;
  }

  private filterBySignerAddress({
    signerAddress,
    signingAddresses
  }: {
    signerAddress?: string;
    signingAddresses: (string | null)[];
  }): string[] {
    const signerAddressLowerCase = signerAddress?.toLowerCase();
    return signingAddresses.reduce<string[]>((acc, signingAddress) => {
      if (!signingAddress) {
        return acc;
      }
      if (signerAddressLowerCase && signingAddress !== signerAddressLowerCase) {
        return acc;
      }
      if (!acc.includes(signingAddress)) {
        acc.push(signingAddress);
      }
      return acc;
    }, []);
  }
}

export const dropSignatureVerifier = new DropSignatureVerifier(dropHasher);
