import { Network } from '@/ethereum-rpc/ethereum-rpc-network';

export * from './db-tables';
export * from './delegations';
export * from './manifold';
export * from './media';
export * from './mentions';

export const MEMES_CONTRACT = '0x33FD426905F149f8376e227d0C9D3340AaD17aF1';

// Upper bound applied to Manifold claim totalMax when deriving a Meme's
// edition-size floor. Meme drops are sized at no more than 310 editions, so
// any larger on-chain totalMax is a placeholder/unbounded claim value rather
// than a real edition size (see nfts.edition_size_floor).
export const MEMES_EDITION_SIZE_FLOOR_CAP = 310;
export const GRADIENT_CONTRACT = '0x0c58ef43ff3032005e472cb5709f8908acb00205';
export const MEMELAB_CONTRACT = '0x4db52a61dc491e15a2f78f5ac001c14ffe3568cb';
export const NULL_ADDRESS = '0x0000000000000000000000000000000000000000';
export const NULL_ADDRESS_DEAD = '0x000000000000000000000000000000000000dEaD';
export const MANIFOLD = '0x3A3548e060Be10c2614d0a4Cb0c03CC9093fD799';
export const PUNK_6529 = '0xfd22004806a6846ea67ad883356be810f0428793';
export const SIX529 = '0xB7d6ed1d7038BaB3634eE005FA37b925B11E9b13';
export const SIX529_ER = '0xE359aB04cEC41AC8C62bc5016C10C749c7De5480';
export const SIX529_MUSEUM = '0xc6400A5584db71e41B0E5dFbdC769b54B91256CD';
export const ENS_ADDRESS = '0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85';
export const ROYALTIES_ADDRESS = '0x1b1289e34fe05019511d7b436a5138f361904df0';
export const MEMELAB_ROYALTIES_ADDRESS =
  '0x900b67e6f16291431e469e6ec8208d17de09fc37';
export const OPENSEA_ADDRESS = '0x0000000000000068F116a894984e2DB1123eB395';
export const OPENSEA_ADDRESS_1_5 = '0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC';
export const MEMES_DEPLOYER = '0x4B76837F8D8Ad0A28590d06E53dCD44b6B7D4554';

export const ACK_DEPLOYER = '0x03ee832367e29a5cd001f65093283eabb5382b62';
export const LOOKS_TOKEN_ADDRESS = '0xf4d2888d29d722226fafa5d9b24f9164c092421e';
export const WETH_TOKEN_ADDRESS = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

export const ALCHEMY_SETTINGS = {
  network: Network.ETH_MAINNET,
  maxRetries: 10
};

export const CONSOLIDATIONS_LIMIT = 4;
// Groups up to this size form exactly as they always have. A group can only
// grow past it when one member registered every link in both directions at or
// after the configured activation time, so older registrations never form a group
// of four on their own.
export const CONSOLIDATIONS_UNGATED_LIMIT = 3;
// Width of the columns that hold a consolidation key: the identity's wallets,
// lowercased, sorted and joined by '-'. A 6529 chain identity binds up to 16
// wallets, so its key is up to 16 * 42 + 15 = 687 characters.
export const CONSOLIDATION_KEY_LENGTH = 700;
export const NEVER_DATE = 64060588800;

export const WALLET_REGEX = /^0x[a-fA-F0-9]{40}$/;
export const PROFILE_HANDLE_REGEX = /^\w{3,15}$/;
export const TESTNET_HANDLE_PATTERN = /^t-[a-z0-9_]{8,13}$/;
export const UUID_REGEX =
  /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/;
export const MEMES_ROYALTIES_RATE = 0.5;

export const MEME_8_EDITION_BURN_ADJUSTMENT = -2588;
export const MEME_8_BURN_TRANSACTION =
  '0xa6c27335d3c4f87064a938e987e36525885cc3d136ebb726f4c5d374c0d2d854';

export const SUBSCRIPTIONS_ADDRESS =
  '0xCaAc2b43b1b40eDBFAdDB5aebde9A90a27E1A3be';

export const MEMES_MINT_PRICE = 0.06529;
export const RESEARCH_6529_ADDRESS =
  '0xc2Ce4CCeF11A8171f443745cEa3BceEAadD750C7';

export const X_TDH_COEFFICIENT = 0.1;
