import { createHash } from 'node:crypto';
import pLimit from 'p-limit';
import { Interface } from 'ethers';
import { MEMES_CONTRACT } from '@/constants';
import { isPlainObject } from '@/metadata-payload';
import { getRpcProvider } from '@/rpc-provider';
import { withTransientRpcRetry } from '@/ethereum-rpc/transient-rpc-retry';

// CREATE2, zero salt, MemesRenderer compiled with the renderer project's pinned settings.
// Only read this address. The optional final URI component is a data argument.
export const MEMES_READER = '0xc92b4fa019ccd65fa5b07e9942a0eaf6a4d11a72';
const documents = [
  'a6a9d09ec8485bb2fbff33c1d65f3dbf84f2995eac605834b887a59225207911',
  '337e79d7508f357251d44a04dc970004300506b3fc015f316f01c7e722c6d550',
  '4b157ca279650d3b2beff19e6b9659eef3c319fae0ac3763a090a0848fc0bbee',
  'ab3e86614544bdea13792feb30fde517f5ae7c859ff3b5b52ddb1d20cfe33e0d'
];
const abi = new Interface([
  'function tokenJSON(uint256) view returns (string)',
  'function tokenJSON(uint256,address) view returns (string)',
  'function fileInfo(uint256,string) view returns (uint256,bytes32)',
  'function chunks(uint256,string,uint256,uint256) view returns (bytes)'
]);
const chunkSize = 24575;
const address = /^0x[0-9a-f]{40}$/;
const formats = new Map([
  ['JPEG', 'image/jpeg'],
  ['PNG', 'image/png'],
  ['GIF', 'image/gif'],
  ['WEBP', 'image/webp'],
  ['AVIF', 'image/avif'],
  ['MP4', 'video/mp4'],
  ['MOV', 'video/quicktime'],
  ['WEBM', 'video/webm'],
  ['HTML', 'text/html'],
  ['MP3', 'audio/mpeg'],
  ['WAV', 'audio/wav'],
  ['GLB', 'model/gltf-binary']
]);

type Field = 'image' | 'animation';
type Token = { contract: string; id: number; metadata?: unknown };
type Media = { key: string; size: number; hash: string };

function validCard(contract: string, id: number) {
  return (
    contract.toLowerCase() === MEMES_CONTRACT.toLowerCase() &&
    Number.isSafeInteger(id) &&
    id > 0
  );
}

export function isMemesUri(contract: string, id: number, uri: string) {
  if (!validCard(contract, id) || typeof uri !== 'string') return false;
  const base = `web3://${MEMES_READER}/tokenJSON/${id}`;
  if (id <= 4) return uri === base;
  return uri.startsWith(base + '/') && address.test(uri.slice(base.length + 1));
}

// Share the limit across discovery, refresh and uploads in this process.
const limitReads = pLimit(2);
const fileReadBudgetMs = 5 * 60 * 1000;

async function call(method: string, args: (number | string)[]) {
  const data = abi.encodeFunctionData(method, args);
  const result = await withTransientRpcRetry(
    () =>
      limitReads(() =>
        getRpcProvider().call({ to: MEMES_READER, data, gasLimit: 3000000 })
      ),
    'memes.' + method
  );
  return abi.decodeFunctionResult(method, result);
}

function mediaKey(id: number, field: Field, uri: string, format: unknown) {
  const mime = typeof format === 'string' ? formats.get(format) : undefined;
  const prefix = 'onchain:' + mime;
  if (id <= 4) {
    if (field === 'image' && uri === 'onchain:image/jpeg' && format === 'JPEG')
      return 'image';
    throw new Error('Unexpected original card media');
  }
  const key = uri.slice(prefix.length + 5);

  if (
    !mime ||
    mime.startsWith('image/') !== (field === 'image') ||
    !address.test(key) ||
    uri !== prefix + '?key=' + key
  ) {
    throw new Error('Unexpected card media reference');
  }
  return key;
}

function media(token: Token, field: Field): Media | undefined {
  const { contract, id, metadata } = token;
  if (!validCard(contract, id) || !isPlainObject(metadata)) return;
  const uri = metadata[field] ?? metadata[field + '_url'];
  if (typeof uri !== 'string' || !uri.startsWith('onchain:')) return;
  const details = metadata[field + '_details'];
  if (metadata.metadata_contract !== MEMES_READER || !isPlainObject(details)) {
    throw new Error('Invalid card renderer');
  }
  const { bytes: size, sha256: hash, format } = details;
  if (
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 256 * 1024 * 1024 ||
    typeof hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(hash)
  ) {
    throw new Error('Invalid card file descriptor');
  }
  return { key: mediaKey(id, field, uri, format), size, hash };
}

async function verifyInfo(id: number, file: Media) {
  const [size, hash] = await call('fileInfo', [id, file.key]);
  if (size !== BigInt(file.size) || hash !== '0x' + file.hash)
    throw new Error('Card index mismatch');
}

export async function readMemesDocument(
  contract: string,
  id: number,
  uri: string
) {
  if (!isMemesUri(contract, id, uri)) throw new Error('Invalid Memes URI');
  const [raw] =
    id <= 4
      ? await call('tokenJSON(uint256)', [id])
      : await call('tokenJSON(uint256,address)', [id, uri.slice(-42)]);
  if (
    typeof raw !== 'string' ||
    (id <= 4 &&
      createHash('sha256').update(raw).digest('hex') !== documents[id - 1])
  ) {
    throw new Error('Unexpected original card JSON');
  }
  const metadata: unknown = JSON.parse(raw);
  if (
    !isPlainObject(metadata) ||
    typeof metadata.name !== 'string' ||
    !metadata.name.trim()
  ) {
    throw new Error('Invalid card JSON');
  }
  const token = { contract, id, metadata };
  const image = media(token, 'image');
  const animation = media(token, 'animation');
  if (
    !image ||
    ((metadata.animation != null || metadata.animation_url != null) &&
      !animation)
  ) {
    throw new Error('Missing on-chain media');
  }
  await verifyInfo(id, image);
  if (animation) await verifyInfo(id, animation);
  return metadata;
}

export function memesTag(token: Token, field: Field) {
  return media(token, field)?.hash;
}

export async function readMemesFile(token: Token, field: Field) {
  const file = media(token, field);
  if (!file) throw new Error('Missing card file');
  const deadline = Date.now() + fileReadBudgetMs;
  await verifyInfo(token.id, file);
  const output = Buffer.alloc(file.size);
  const parts = Math.ceil(file.size / chunkSize);
  for (let first = 0; first < parts; first += 16) {
    if (Date.now() >= deadline)
      throw new Error('Card file read budget exhausted');
    const count = Math.min(parts - first, 16);
    const [hex] = await call('chunks', [token.id, file.key, first, count]);
    const offset = first * chunkSize;
    const slice = Buffer.from(hex.slice(2), 'hex');
    if (slice.length !== Math.min(count * chunkSize, file.size - offset))
      throw new Error('Card range length mismatch');
    slice.copy(output, offset);
  }
  if (createHash('sha256').update(output).digest('hex') !== file.hash)
    throw new Error('Card file hash mismatch');
  return output;
}
