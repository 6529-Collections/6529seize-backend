import { AbiCoder, Interface, ZeroHash, concat, id, keccak256 } from 'ethers';

const row = '(address recipient,uint32 quantity)';
const phase =
  '(uint64 start,uint64 end,uint32 walletCap,uint96 price,bytes32 root)';
const payee = '(uint256 artistId,address account,uint32 share)';
export const releaseType =
  '(uint256 tokenId,string uri,uint32 editionCap,uint32 networkShare,address networkRecipient,address museum,address research,' +
  payee +
  '[] artistPayees,' +
  phase +
  '[] phases,' +
  row +
  '[] airdrops)';
export const deliveryType =
  '(bytes32 root,uint32 revision,uint32 previous,uint32 copies,uint64 opensAt)';
export const rowsType = row + '[]';

export const extension = new Interface([
  'function initializeRelease(' + releaseType + ',bytes)',
  'function mint(uint256,uint256,address,uint32,uint32,bytes32[]) payable',
  'function setDelivery(uint256,uint256,' + deliveryType + ',bytes)',
  'function deliver(uint256,uint256,(uint32 index,' +
    rowsType +
    ' rows,bytes32[] proof),bytes) payable',
  'function settle(uint256,bytes)',
  'function distribute(uint256)',
  'event Minted(uint256 indexed tokenId,uint256 indexed phase,address indexed recipient,address payer,uint256 quantity,uint256 paid)',
  'event Distributed(uint256 indexed tokenId,address indexed caller,uint256 amount,uint256 networkAmount,bool networkEscrowed,uint256 artistAmount,bool artistEscrowed)',
  'event Settled(uint256 indexed tokenId,address indexed approver,uint32 issued,uint32 topUp)',
  'event Delivered(uint256 indexed tokenId,uint256 indexed phase,bytes32 indexed subject,uint32 index,address payer,uint256 value,' +
    rowsType +
    ' rows)'
]);
export const splitFactory = new Interface([
  'function createWallet(' + payee + '[],bytes32)'
]);
export const splitWallet = new Interface(['function release(address,uint256)']);
export const verifier = new Interface(['function approve(bytes32)']);

const abi = AbiCoder.defaultAbiCoder();

export function commitment(domain: string, types: string[], values: unknown[]) {
  return keccak256(
    abi.encode(
      ['bytes32', ...types],
      [
        id('6529MEMES_' + domain + (domain === 'RELEASE' ? '_V2' : '_V1')),
        ...values
      ]
    )
  );
}

// Indexed batches keep their rank order. Promote the last node of an odd level unchanged.
export function merkle(leaves: string[]) {
  const levels = [leaves];
  while (levels[levels.length - 1].length > 1) {
    const level = levels[levels.length - 1];
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1];
      if (right === undefined) {
        next.push(left);
        continue;
      }
      // Fixed-width lowercase hashes sort in byte order.
      const pair = left < right ? [left, right] : [right, left];
      next.push(keccak256(concat(pair)));
    }
    levels.push(next);
  }
  return {
    root: levels[levels.length - 1][0] ?? ZeroHash,
    proof(index: number) {
      const proof: string[] = [];
      for (const level of levels) {
        const sibling = level[index ^ 1];
        if (sibling) proof.push(sibling);
        index = Math.floor(index / 2);
      }
      return proof;
    }
  };
}
