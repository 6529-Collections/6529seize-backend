import { ethers } from 'ethers';
import { env } from '../env';

export class ExternalIndexerRpc {
  private instance: ethers.JsonRpcProvider | undefined;

  public get provider(): ethers.JsonRpcProvider {
    if (!this.instance) {
      this.instance = new ethers.JsonRpcProvider(
        env.getStringOrThrow('NFT_INDEXER_RPC')
      );
      // Indexed and linked contracts are untrusted; never follow off-chain lookups.
      this.instance.disableCcipRead = true;
    }
    return this.instance;
  }
}

export const externalIndexerRpc = new ExternalIndexerRpc();
