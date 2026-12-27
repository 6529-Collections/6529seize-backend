import { createHash } from 'node:crypto';
import { Interface } from 'ethers';
import { GRADIENT_CONTRACT } from '@/constants';
import { isPlainObject } from '@/metadata-payload';
import { getRpcProvider } from '@/rpc-provider';
import { withTransientRpcRetry } from '@/ethereum-rpc/transient-rpc-retry';
import hashes from './gradient-image-sha256.json';

// Only the immutable mainnet reader. Never derive an RPC destination or
// function selector from an arbitrary token URI or JSON field.
const reader = '0xb1730d9bec5dc18c52a0c425a7bc7e499c1deb4f';
const abi = new Interface([
  'function tokenJSON(uint256) view returns (string)',
  'function metadata(uint256,string) view returns (bytes)'
]);

function isGradient(contract: string, id: number): boolean {
  return (
    contract.toLowerCase() === GRADIENT_CONTRACT &&
    Number.isInteger(id) &&
    id >= 0 &&
    id <= 100
  );
}

export function isGradientUri(
  contract: string,
  id: number,
  uri: string
): boolean {
  return isGradient(contract, id) && uri === `web3://${reader}/tokenJSON/${id}`;
}

function imageType(id: number) {
  return id === 50 ? 'onchain:image/gif' : 'onchain:image/svg+xml';
}

export function gradientFormat(
  contract: string,
  id: number,
  metadata: unknown
) {
  if (!isGradient(contract, id) || !isPlainObject(metadata)) return undefined;
  const image = metadata.image;
  if (typeof image !== 'string') return undefined;
  if (!image.startsWith('onchain:')) {
    // The historical gateway uses lowercase extensions. Preserve them on rollback.
    return image.match(/\.(png|gif)$/)?.[1];
  }
  if (metadata.metadata_contract !== reader || image !== imageType(id)) {
    throw new Error(`Unexpected Gradient #${id} image reference`);
  }
  return id === 50 ? 'GIF' : 'SVG';
}

async function read(method: 'tokenJSON' | 'metadata', id: number) {
  const data = abi.encodeFunctionData(
    method,
    method === 'tokenJSON' ? [id] : [id, 'image']
  );
  const response = await withTransientRpcRetry(
    () =>
      getRpcProvider().call({
        to: reader,
        data,
        gasLimit: method === 'tokenJSON' ? 50000 : 16777216
      }),
    'gradient.' + method
  );
  return abi.decodeFunctionResult(method, response)[0] as string;
}

export async function readGradientDocument(
  contract: string,
  id: number,
  uri: string
) {
  if (!isGradientUri(contract, id, uri))
    throw new Error('Invalid Gradient URI');
  const document: unknown = JSON.parse(await read('tokenJSON', id));
  if (
    !isPlainObject(document) ||
    document.name !== `6529 Gradient #${id}` ||
    document.metadata_contract !== reader ||
    document.image !== imageType(id)
  ) {
    throw new Error(`Unexpected Gradient #${id} document`);
  }
  return document;
}

export async function readGradientImage(
  contract: string,
  id: number,
  metadata: unknown
) {
  const format = gradientFormat(contract, id, metadata);
  if (format !== 'SVG' && format !== 'GIF')
    throw new Error('Invalid Gradient image');
  const hex = await read('metadata', id);
  const buffer = Buffer.from(hex.slice(2), 'hex');
  // Indexed by token ID from 6529-gradient f8eab0d deployments/art.json.
  if (createHash('sha256').update(buffer).digest('hex') !== hashes[id]) {
    throw new Error(`Gradient #${id} differs from the archived artwork`);
  }
  return buffer;
}

export function gradientImageTag(contract: string, id: number, image: string) {
  return isGradient(contract, id) && image === imageType(id)
    ? hashes[id]
    : undefined;
}
