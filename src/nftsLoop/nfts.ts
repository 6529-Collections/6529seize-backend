import { isMemesUri, readMemesDocument } from '@/media/memes-renderer';
import {
  gradientFormat,
  isGradientUri,
  readGradientDocument
} from '@/media/gradient-renderer';
import {
  GRADIENT_CONTRACT,
  MANIFOLD,
  MEME_8_EDITION_BURN_ADJUSTMENT,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  NFT_ORIGINAL_IMAGE_LINK,
  NFT_SCALED1000_IMAGE_LINK,
  NFT_SCALED450_IMAGE_LINK,
  NFT_SCALED60_IMAGE_LINK,
  NULL_ADDRESS
} from '@/constants';
import { verifiedClaimMetadata } from './verified-claim';
import type { NftsLoopHealth } from '@/nftsLoop/loop-health';
import { getAnimationPaths } from '@/nftsLoop/nft-animation-paths';
import { deployerDropper } from '@/deployer-dropper';
import { env } from '@/env';
import { processArtists } from '@/artists';
import {
  deleteArtistsNotIn,
  fetchAllArtists,
  fetchMemesWithSeason,
  getDataSource,
  persistArtists
} from '@/db';
import { LabNFT, NFT, NFTWithExtendedData } from '@/entities/INFT';
import { NFTOwner } from '@/entities/INFTOwner';
import {
  S3UploaderOutboxEntity,
  S3UploaderOutboxStatus
} from '@/entities/IS3UploaderOutbox';
import { Transaction } from '@/entities/ITransaction';
import { TokenType } from '@/enums';
import { Logger } from '@/logging';
import {
  getCalculationEditionSize,
  resolveMemeEditionSizeFloors
} from '@/memes-edition-size-floor';
import {
  publishMissingS3UploaderAuditJobs,
  resolveAuditS3CheckConcurrency
} from '@/nftsLoop/s3-uploader-audit';
import { publishPendingS3UploaderOutboxJobs } from '@/nftsLoop/s3-uploader-outbox.publisher';
import {
  insertMemesMintStatsIfMissing,
  isMemesMintStatsEligible
} from '@/memes-mint-stats/memes-mint-stats';
import {
  getPayloadPreview,
  isPlainObject,
  normalizeMetadataPayload
} from '@/metadata-payload';
import { getRpcProvider } from '@/rpc-provider';
import { withTransientRpcRetry } from '@/ethereum-rpc/transient-rpc-retry';
import { equalIgnoreCase } from '@/strings';
import { text } from '@/text';
import { Time } from '@/time';
import { isS3UploaderEnabledForEnvironment } from '@/s3Uploader/s3-uploader.queue';
import {
  buildS3UploaderJobsForNft,
  S3UploaderCollectionType,
  S3UploaderJob
} from '@/s3Uploader/s3-uploader.jobs';
import { withArweaveFallback } from '@/arweave-gateway-fallback';
import { parseDecentralizedMediaRef } from '@/decentralized-media/decentralized-media';
import { normalizeMetadataUri } from '@/nft-links/lib/uri';
import axios from 'axios';
import { ethers } from 'ethers';
import { EntityManager, In, MoreThan } from 'typeorm';

const logger = Logger.get('NFTS');
let activeMode: NFT_MODE | undefined;

function modePrefix() {
  return activeMode ? `[${activeMode.toUpperCase()}] ` : '';
}

function logInfo(arg1: any, ...rest: any[]) {
  if (typeof arg1 === 'string') {
    logger.info(`${modePrefix()}${arg1}`, ...rest);
    return;
  }
  logger.info(arg1, ...rest);
}

function logWarn(arg1: any, ...rest: any[]) {
  if (typeof arg1 === 'string') {
    logger.warn(`${modePrefix()}${arg1}`, ...rest);
    return;
  }
  logger.warn(arg1, ...rest);
}

function logError(arg1: any, ...rest: any[]) {
  if (typeof arg1 === 'string') {
    logger.error(`${modePrefix()}${arg1}`, ...rest);
    return;
  }
  logger.error(arg1, ...rest);
}

const MINT_DATE_GRACE_PERIOD_DAYS = 7;

export enum NFT_MODE {
  DISCOVER = 'discover',
  REFRESH = 'refresh',
  AUDIT = 'audit'
}

type NftProcessingEntry = {
  nft: NFT | LabNFT;
  changed: boolean;
  mediaChanged: boolean;
};

type NftOnlyProcessingEntry = Omit<NftProcessingEntry, 'nft'> & {
  nft: NFT;
};

const URI_ABI = [
  'function tokenURI(uint256 tokenId) public view returns (string)',
  'function uri(uint256 tokenId) public view returns (string)'
];

const contractInstances = new Map<string, ethers.Contract>();
function getContractInstance(
  contract: string,
  provider: ethers.JsonRpcProvider
) {
  const key = ethers.getAddress(contract);
  if (!contractInstances.has(key)) {
    contractInstances.set(key, new ethers.Contract(key, URI_ABI, provider));
  }
  return contractInstances.get(key)!;
}

function getTokenPath(contract: string, tokenId: number, format: string) {
  if (format.toUpperCase() !== 'GIF') return `${contract}/${tokenId}.WEBP`;
  // The Gradient original can be .gif, but the uploader always scales to .GIF.
  const extension = equalIgnoreCase(contract, GRADIENT_CONTRACT)
    ? 'GIF'
    : format;
  return `${contract}/${tokenId}.${extension}`;
}

function isValidUrl(uri: string): boolean {
  if (parseDecentralizedMediaRef(uri)) return true;

  try {
    const u = new URL(uri);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

const METADATA_FETCH_TIMEOUT_MS = 10000;

function isRendererUri(contract: string, id: number, uri: string) {
  return isGradientUri(contract, id, uri) || isMemesUri(contract, id, uri);
}

async function fetchMetadata(
  uri: string,
  contract: string,
  id: number
): Promise<any> {
  if (isGradientUri(contract, id, uri))
    return readGradientDocument(contract, id, uri);
  if (isMemesUri(contract, id, uri))
    return readMemesDocument(contract, id, uri);
  if (/^web3:/i.test(uri)) throw new Error('Invalid URI for renderer');
  const url = normalizeMetadataUri(uri) ?? uri;
  try {
    return await withArweaveFallback(url, (u, signal) =>
      axios
        .get(u, { signal, timeout: METADATA_FETCH_TIMEOUT_MS })
        .then((res) => {
          const metadata = normalizeMetadataPayload(res.data);
          if (!metadata) {
            const contentType = String(
              res.headers?.['content-type'] ?? 'unknown'
            );
            const preview = getPayloadPreview(res.data);
            throw new Error(
              `Invalid metadata payload from ${u} (content-type: ${contentType}, preview: ${preview})`
            );
          }
          return metadata;
        })
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logWarn(`❌ Failed to fetch metadata from ${uri}: ${msg}`);
    return null;
  }
}

interface ContractConfig {
  contract: string;
  tokenType: TokenType;
  collection: string;
  artist?: string;
  artistSeizeHandle?: string;
}

const NFT_CONTRACTS: ContractConfig[] = [
  {
    contract: MEMES_CONTRACT,
    tokenType: TokenType.ERC1155,
    collection: 'The Memes by 6529'
  },
  {
    contract: GRADIENT_CONTRACT,
    tokenType: TokenType.ERC721,
    collection: '6529 Gradient',
    artist: '6529er',
    artistSeizeHandle: '6529er'
  }
];

const LABNFT_CONTRACTS: ContractConfig[] = [
  {
    contract: MEMELAB_CONTRACT,
    tokenType: TokenType.ERC1155,
    collection: 'Meme Lab by 6529'
  }
];

async function processNFTsForType(
  EntityClass: typeof NFT | typeof LabNFT,
  contracts: ContractConfig[],
  mode: NFT_MODE,
  provider: ethers.JsonRpcProvider,
  updateHodlRate: boolean,
  health?: NftsLoopHealth
) {
  const repo = getDataSource().getRepository(EntityClass);
  const existing = await repo.find();
  const nftMap = createNftProcessingMap(existing);
  const newlyDiscoveredNfts: Array<NFT | LabNFT> = [];
  const collectionType =
    EntityClass === LabNFT
      ? S3UploaderCollectionType.MEME_LAB
      : S3UploaderCollectionType.NFT;
  const contractMap = createContractMaxIdMap(existing);

  if (
    await maybeRunAuditModeAndReturn({
      mode,
      EntityClass,
      nftMap,
      collectionType,
      health
    })
  ) {
    return;
  }

  await runDiscoverOrRefreshMode({
    mode,
    EntityClass,
    contracts,
    contractMap,
    nftMap,
    provider,
    newlyDiscoveredNfts,
    health
  });

  logInfo(`🔄 Updating supply for ${EntityClass.name}s`);
  const maxSupply = await updateSupply(nftMap);
  if (updateHodlRate && EntityClass === NFT) {
    await updateEditionSizeFloorsForNfts(
      nftMap as Map<string, NftOnlyProcessingEntry>,
      provider
    );
    updateHodlRatesForNfts(
      nftMap as Map<string, NftOnlyProcessingEntry>,
      maxSupply
    );
  }

  await updateMemeReferences(nftMap, EntityClass);
  const saved = await saveAndPostProcessNfts({
    EntityClass,
    mode,
    nftMap,
    newlyDiscoveredNfts,
    collectionType
  });
  if (saved) health?.committed();
  else health?.verified();
}

function createNftProcessingMap(
  existing: Array<NFT | LabNFT>
): Map<string, NftProcessingEntry> {
  const nftMap = new Map<string, NftProcessingEntry>();
  existing.forEach((n) => {
    nftMap.set(`${n.contract.toLowerCase()}-${n.id}`, {
      nft: n,
      changed: false,
      mediaChanged: false
    });
  });
  return nftMap;
}

function createContractMaxIdMap(
  existing: Array<NFT | LabNFT>
): Map<string, number> {
  const contractMap = new Map<string, number>();
  for (const nft of existing) {
    const contractKey = nft.contract.toLowerCase();
    const maxId = contractMap.get(contractKey) ?? -1;
    if (nft.id > maxId) {
      contractMap.set(contractKey, nft.id);
    }
  }
  return contractMap;
}

async function maybeRunAuditModeAndReturn({
  mode,
  EntityClass,
  nftMap,
  collectionType,
  health
}: {
  health?: NftsLoopHealth;
  mode: NFT_MODE;
  EntityClass: typeof NFT | typeof LabNFT;
  nftMap: Map<string, NftProcessingEntry>;
  collectionType: S3UploaderCollectionType;
}): Promise<boolean> {
  if (mode !== NFT_MODE.AUDIT) {
    return false;
  }

  if (!isS3UploaderEnabledForEnvironment()) {
    logInfo(`🧪 Skipping S3 audit [CONFIG ${process.env.NODE_ENV}]`);
    return true;
  }

  const bucket = process.env.AWS_6529_IMAGES_BUCKET_NAME;
  if (!bucket) {
    throw new Error(
      'AWS_6529_IMAGES_BUCKET_NAME is required for S3 uploader audit mode'
    );
  }

  const concurrency = resolveAuditS3CheckConcurrency(
    env.getIntOrNull('S3_AUDIT_CHECK_CONCURRENCY')
  );
  const nfts = Array.from(nftMap.values()).map((entry) => entry.nft);
  logInfo(`🧪 Auditing S3 jobs for all ${EntityClass.name}s`);
  const summary = await publishMissingS3UploaderAuditJobs({
    nfts,
    collectionType,
    bucket,
    concurrency,
    onVerified: () => health?.committed()
  });
  logInfo(
    `✅ Enqueued audit S3 jobs for ${EntityClass.name}s [nfts=${summary.scannedNfts}] [scannedJobs=${summary.scannedJobs}] [enqueuedJobs=${summary.enqueuedJobs}] [skippedJobs=${summary.skippedJobs}]`
  );
  return true;
}

async function runDiscoverOrRefreshMode({
  mode,
  EntityClass,
  contracts,
  contractMap,
  nftMap,
  provider,
  newlyDiscoveredNfts,
  health
}: {
  health?: NftsLoopHealth;
  mode: NFT_MODE;
  EntityClass: typeof NFT | typeof LabNFT;
  contracts: ContractConfig[];
  contractMap: Map<string, number>;
  nftMap: Map<string, NftProcessingEntry>;
  provider: ethers.JsonRpcProvider;
  newlyDiscoveredNfts: Array<NFT | LabNFT>;
}) {
  if (mode === NFT_MODE.DISCOVER) {
    logInfo(`🔍 Discovering new ${EntityClass.name}s`);
    await discoverNewNFTs(
      contracts,
      contractMap,
      nftMap,
      provider,
      EntityClass,
      newlyDiscoveredNfts
    );
    return;
  }

  logInfo(`🔄 Refreshing existing ${EntityClass.name}s`);
  await refreshExistingNFTs(nftMap, provider, health);
  await populateMintStatsForEligibleNFTs(nftMap);
}

async function saveAndPostProcessNfts({
  EntityClass,
  mode,
  nftMap,
  newlyDiscoveredNfts,
  collectionType
}: {
  EntityClass: typeof NFT | typeof LabNFT;
  mode: NFT_MODE;
  nftMap: Map<string, NftProcessingEntry>;
  newlyDiscoveredNfts: Array<NFT | LabNFT>;
  collectionType: S3UploaderCollectionType;
}) {
  const toSave = Array.from(nftMap.values())
    .filter((entry) => entry.changed)
    .map((entry) => entry.nft);

  if (!toSave.length) {
    logInfo(`✅ No changes detected for ${EntityClass.name}s`);
    return false;
  }

  const outboxJobs = buildS3UploaderJobsForMode({
    mode,
    newlyDiscoveredNfts,
    nftMap,
    collectionType
  });
  if (outboxJobs.length === 0) {
    logInfo(
      `ℹ️ No S3 uploader jobs generated for ${EntityClass.name}s [mode=${mode}]`
    );
  } else {
    logInfo(
      `📝 Generated ${outboxJobs.length} S3 uploader outbox jobs for ${EntityClass.name}s [mode=${mode}]`
    );
  }

  await persistNftUpdatesAndOutboxJobs({
    EntityClass,
    nfts: toSave,
    outboxJobs
  });
  logInfo(`✅ Saved ${toSave.length} ${EntityClass.name}s`);

  await maybeAnnounceNewDiscoveries({
    mode,
    EntityClass,
    newlyDiscoveredNfts
  });
  return true;
}

function buildS3UploaderJobsForMode({
  mode,
  newlyDiscoveredNfts,
  nftMap,
  collectionType
}: {
  mode: NFT_MODE;
  newlyDiscoveredNfts: Array<NFT | LabNFT>;
  nftMap: Map<string, NftProcessingEntry>;
  collectionType: S3UploaderCollectionType;
}): S3UploaderJob[] {
  if (!isS3UploaderEnabledForEnvironment()) {
    return [];
  }

  if (mode === NFT_MODE.DISCOVER) {
    return newlyDiscoveredNfts.flatMap((nft) =>
      buildS3UploaderJobsForNft({
        nft,
        collectionType,
        reason: 'discover'
      })
    );
  }
  if (mode === NFT_MODE.REFRESH) {
    return Array.from(nftMap.values())
      .filter((entry) => entry.mediaChanged)
      .map((entry) => entry.nft)
      .flatMap((nft) =>
        buildS3UploaderJobsForNft({
          nft,
          collectionType,
          reason: 'refresh'
        })
      );
  }
  return [];
}

async function persistNftUpdatesAndOutboxJobs({
  EntityClass,
  nfts,
  outboxJobs
}: {
  EntityClass: typeof NFT | typeof LabNFT;
  nfts: Array<NFT | LabNFT>;
  outboxJobs: S3UploaderJob[];
}) {
  await getDataSource().transaction(async (manager) => {
    await manager.getRepository(EntityClass).save(nfts as any);
    await persistS3UploaderOutboxJobs(manager, outboxJobs);
  });
}

async function persistS3UploaderOutboxJobs(
  manager: EntityManager,
  jobs: S3UploaderJob[]
) {
  if (!jobs.length) {
    return;
  }

  const createdAt = Time.now().toMillis();
  await manager.getRepository(S3UploaderOutboxEntity).insert(
    jobs.map((job) => ({
      job,
      status: S3UploaderOutboxStatus.PENDING,
      created_at: createdAt,
      published_at: null,
      attempts: 0,
      last_error: null
    }))
  );
}

async function maybeAnnounceNewDiscoveries({
  mode,
  EntityClass,
  newlyDiscoveredNfts
}: {
  mode: NFT_MODE;
  EntityClass: typeof NFT | typeof LabNFT;
  newlyDiscoveredNfts: Array<NFT | LabNFT>;
}) {
  if (mode !== NFT_MODE.DISCOVER || EntityClass !== NFT) {
    return;
  }

  try {
    await announceNewMemeDiscoveries(newlyDiscoveredNfts as NFT[]);
  } catch (error: any) {
    logError(
      `announceNewMemeDiscoveries failed: ${error?.message ?? String(error)}`
    );
  }
}

async function discoverNewNFTs(
  contracts: ContractConfig[],
  contractMap: Map<string, number>,
  nftMap: Map<string, NftProcessingEntry>,
  provider: ethers.JsonRpcProvider,
  EntityClass: typeof NFT | typeof LabNFT,
  newlyDiscoveredNfts: Array<NFT | LabNFT>
) {
  await Promise.all(
    contracts.map((config) =>
      discoverForContract(
        config,
        contractMap,
        nftMap,
        provider,
        EntityClass,
        newlyDiscoveredNfts
      )
    )
  );
}

async function discoverForContract(
  config: ContractConfig,
  contractMap: Map<string, number>,
  nftMap: Map<string, NftProcessingEntry>,
  provider: ethers.JsonRpcProvider,
  EntityClass: typeof NFT | typeof LabNFT,
  newlyDiscoveredNfts: Array<NFT | LabNFT>
) {
  const { contract, tokenType } = config;
  const instance = getContractInstance(contract, provider);
  const method = tokenType === TokenType.ERC721 ? 'tokenURI' : 'uri';
  let nextId = (contractMap.get(contract.toLowerCase()) ?? -1) + 1;
  if (tokenType === TokenType.ERC1155 && !nextId) nextId = 1;

  while (true) {
    try {
      const uri = await withTransientRpcRetry<string>(
        () => instance[method](nextId),
        'nfts.discover.uri'
      );
      validateUri(uri, contract, nextId);

      const cached = await verifiedClaimMetadata(contract, nextId, uri)
        .then((value) => (value ? normalizeMetadataPayload(value) : null))
        .catch(() => {
          logWarn('Could not verify Craft publication for card ' + nextId);
          return null;
        });
      const metadata = cached ?? (await fetchMetadata(uri, contract, nextId));
      validateMetadata(metadata);

      const baseNft = await buildBaseNft(
        contract,
        nextId,
        tokenType,
        config,
        metadata,
        EntityClass
      );

      const discoveredNft = Object.assign(new EntityClass(), baseNft);
      if (isRendererUri(contract, nextId, uri)) discoveredNft.uri = uri;
      nftMap.set(`${contract.toLowerCase()}-${nextId}`, {
        nft: discoveredNft,
        changed: true,
        mediaChanged: true
      });
      newlyDiscoveredNfts.push(discoveredNft);

      logInfo(`🆕 Discovered token for ${contract} #${nextId}: ${uri}`);
      nextId++;
    } catch (err: any) {
      if (shouldStopDiscovery(err.message)) {
        logInfo(`🔚 Stopping Discovery for ${contract} at #${nextId}`);
        if (tokenType === TokenType.ERC1155 && !nextId) {
          nextId = 1;
          continue;
        }
        break;
      }
      throw err;
    }
  }
}

async function announceNewMemeDiscoveries(newlyDiscoveredNfts: NFT[]) {
  const waves = env.getStringArray('DEPLOYER_ANNOUNCEMENTS_WAVE_IDS');
  if (!waves.length) {
    logInfo(
      'No DEPLOYER_ANNOUNCEMENTS_WAVE_IDS waves found, skipping announcement'
    );
    return;
  }

  const cardPageUrlTemplate =
    env.getStringOrNull('FE_MEMES_CARD_PAGE_URL_TEMPLATE') ??
    'https://6529.io/the-memes/{cardNo}';
  const discoveredMemes = newlyDiscoveredNfts
    .filter((nft) => equalIgnoreCase(nft.contract, MEMES_CONTRACT))
    .sort((a, b) => a.id - b.id);

  for (const meme of discoveredMemes) {
    let memeDescriptor = `Meme #${meme.id}`;
    if (meme.name) {
      memeDescriptor += ` - ${meme.name}`;
    }
    const memeLink = cardPageUrlTemplate.replace(
      '{cardNo}',
      meme.id.toString()
    );
    const message = `🚀 ${memeDescriptor} is Live!\n${memeLink}`;
    try {
      await deployerDropper.drop({ message, waves }, {});
      logInfo(`📣 Posted discovery announcement for meme #${meme.id}`);
    } catch (error: any) {
      logError(
        `Failed to post discovery announcement for meme #${meme.id}: ${
          error?.message ?? String(error)
        }`
      );
    }
  }
}

function validateUri(uri: string, contract: string, id: number) {
  if (!isRendererUri(contract, id, uri) && !isValidUrl(uri)) {
    throw new Error('Invalid URI');
  }
}

function validateMetadata(metadata: any) {
  if (!isPlainObject(metadata)) {
    throw new Error('Invalid Metadata');
  }
}

function trimMetadataStringForNft(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function normalizeMetadataNameForNft(name: unknown): string | null {
  return trimMetadataStringForNft(name);
}

function normalizeMetadataDescriptionForNft(description: unknown): string {
  return trimMetadataStringForNft(description) ?? '';
}

function normalizeMetadataAttributeForNft(attribute: MetaAttr): MetaAttr {
  if (!isPlainObject(attribute)) {
    return attribute;
  }

  return {
    ...attribute,
    trait_type:
      typeof attribute.trait_type === 'string'
        ? attribute.trait_type.trim()
        : attribute.trait_type,
    value:
      typeof attribute.value === 'string'
        ? attribute.value.trim()
        : attribute.value
  };
}

export function normalizeMetadataStructuredFieldsForNft(metadata: Meta): Meta {
  if (!metadata || !isPlainObject(metadata)) {
    return metadata;
  }

  return {
    ...metadata,
    name:
      typeof metadata.name === 'string' ? metadata.name.trim() : metadata.name,
    description:
      typeof metadata.description === 'string'
        ? metadata.description.trim()
        : metadata.description,
    attributes: Array.isArray(metadata.attributes)
      ? metadata.attributes.map(normalizeMetadataAttributeForNft)
      : metadata.attributes
  };
}

function shouldStopDiscovery(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('invalid uri') ||
    lower.includes('invalid token') ||
    lower.includes('nonexistent token')
  );
}

async function buildBaseNft(
  contract: string,
  id: number,
  tokenType: TokenType,
  config: ContractConfig,
  metadata: any,
  EntityClass: typeof NFT | typeof LabNFT
): Promise<NFT | LabNFT> {
  const normalizedMetadata = normalizeMetadataStructuredFieldsForNft(
    metadata
  ) as MetaObject;
  const format =
    gradientFormat(contract, id, normalizedMetadata) ??
    normalizedMetadata.image_details?.format ??
    'WEBP';
  const tokenPathOriginal = `${contract}/${id}.${format}`;
  const tokenPath = getTokenPath(contract, id, format);
  const { animation, compressedAnimation } = getAnimationPaths(
    contract,
    id,
    normalizedMetadata.animation ?? normalizedMetadata.animation_url,
    normalizedMetadata.animation_details
  );

  const artist =
    normalizedMetadata.attributes?.find((a: any) => a.trait_type === 'Artist')
      ?.value ??
    config.artist ??
    '';

  const artistSeizeHandle =
    normalizedMetadata.attributes?.find(
      (a: any) => a.trait_type?.toUpperCase() === 'SEIZE ARTIST PROFILE'
    )?.value ??
    config.artistSeizeHandle ??
    '';

  const mintPrice = await getMintPrice(contract, id);
  const mintDate = await getMintDate(contract, id);

  const baseNft: any = {
    id,
    contract,
    created_at: new Date(),
    mint_date: mintDate,
    mint_price: mintPrice,
    supply: tokenType === TokenType.ERC721 ? 1 : 0,
    name: normalizeMetadataNameForNft(normalizedMetadata.name) ?? '',
    collection: config.collection,
    token_type: tokenType,
    description: text.replaceEmojisWithHex(
      normalizeMetadataDescriptionForNft(normalizedMetadata.description)
    ),
    artist,
    artist_seize_handle: artistSeizeHandle,
    uri: normalizedMetadata.uri ?? '',
    icon: `${NFT_SCALED60_IMAGE_LINK}${tokenPath}`,
    thumbnail: `${NFT_SCALED450_IMAGE_LINK}${tokenPath}`,
    scaled: `${NFT_SCALED1000_IMAGE_LINK}${tokenPath}`,
    image: `${NFT_ORIGINAL_IMAGE_LINK}${tokenPathOriginal}`,
    compressed_animation: compressedAnimation,
    animation: animation,
    metadata: normalizedMetadata,
    floor_price: 0,
    floor_price_from: null,
    market_cap: 0,
    total_volume_last_24_hours: 0,
    total_volume_last_7_days: 0,
    total_volume_last_1_month: 0,
    total_volume: 0,
    highest_offer: 0,
    highest_offer_from: null
  };

  if (EntityClass !== LabNFT) {
    baseNft.edition_size_floor = baseNft.supply;
    baseNft.hodl_rate = 0;
    baseNft.boosted_tdh = 0;
    baseNft.tdh = 0;
    baseNft.tdh__raw = 0;
    baseNft.tdh_rank = 0;
  }

  return baseNft;
}

type MediaFormat = 'WEBP' | 'GIF' | 'PNG' | 'JPG';
type AnimFormat = 'HTML' | 'MP4' | 'MOV' | 'GLB';

type MetaAttr = { trait_type?: string; value?: string | number | boolean };
type MetaObject = {
  image_details?: { format?: MediaFormat };
  animation_details?: { format?: AnimFormat } | string | null;
  animation?: string;
  animation_url?: string;
  attributes?: MetaAttr[];
  name?: string;
  description?: string;
  uri?: string;
};

type Meta = MetaObject | null | undefined;

function parseAnimationDetails(
  d: MetaObject['animation_details']
): { format?: AnimFormat } | null {
  if (!d) return null;
  if (typeof d === 'string') {
    try {
      return JSON.parse(d) as { format?: AnimFormat };
    } catch {
      return null;
    }
  }
  return d;
}

function findAttr(md: NonNullable<Meta>, name: string): string | undefined {
  const it = (md.attributes ?? []).find(
    (a) => a.trait_type?.toUpperCase() === name.toUpperCase()
  );
  const v = it?.value;

  if (typeof v === 'string') return v;
  if (v != null) return String(v);
  return undefined;
}

function rehydrateFromMetadata(entry: NftProcessingEntry) {
  const { nft } = entry;
  const metadata = normalizeMetadataStructuredFieldsForNft(nft.metadata);
  if (!metadata) return;
  nft.metadata = metadata;

  // media paths
  const format =
    gradientFormat(nft.contract, nft.id, metadata) ??
    metadata.image_details?.format ??
    'WEBP';
  const tokenPathOriginal = `${nft.contract}/${nft.id}.${format}`;
  const tokenPath = getTokenPath(nft.contract, nft.id, format);

  const anim = parseAnimationDetails(metadata.animation_details);
  const { animation, compressedAnimation } = getAnimationPaths(
    nft.contract,
    nft.id,
    metadata.animation ?? metadata.animation_url,
    anim
  );

  // artist fields with fallback
  const artist = findAttr(metadata, 'Artist') ?? nft.artist ?? '';
  const artistSeizeHandle =
    findAttr(metadata, 'SEIZE ARTIST PROFILE') ?? nft.artist_seize_handle ?? '';

  // core fields
  nft.name = normalizeMetadataNameForNft(metadata.name) ?? nft.name ?? '';
  nft.description = text.replaceEmojisWithHex(
    normalizeMetadataDescriptionForNft(metadata.description)
  );
  nft.artist = artist;
  nft.artist_seize_handle = artistSeizeHandle;
  nft.icon = `${NFT_SCALED60_IMAGE_LINK}${tokenPath}`;
  nft.thumbnail = `${NFT_SCALED450_IMAGE_LINK}${tokenPath}`;
  nft.scaled = `${NFT_SCALED1000_IMAGE_LINK}${tokenPath}`;
  nft.image = `${NFT_ORIGINAL_IMAGE_LINK}${tokenPathOriginal}`;
  nft.compressed_animation = compressedAnimation ?? undefined;
  nft.animation = animation ?? undefined;

  entry.changed = true;
  entry.mediaChanged = true;
}

function extractMemeRefs(
  metadata: any,
  memes: NFTWithExtendedData[]
): number[] {
  const refs: number[] = [];
  metadata.attributes?.forEach((a: any) => {
    const trait = a.trait_type?.toUpperCase();
    const val = a.value?.toString().toUpperCase();
    if (!trait?.startsWith('MEME CARD REFERENCE') || val === 'NONE') return;

    if (val === 'ALL') {
      refs.push(...memes.map((m) => m.id));
    } else if (val.startsWith('ALL SZN')) {
      const season = parseInt(val.split('SZN')[1], 10);
      if (!isNaN(season)) {
        refs.push(...memes.filter((m) => m.season === season).map((m) => m.id));
      }
    } else {
      const match = memes.find((m) => m.name?.toUpperCase() === val);
      if (match) refs.push(match.id);
    }
  });
  return refs;
}

async function refreshExistingNFTs(
  nftMap: Map<string, NftProcessingEntry>,
  provider: ethers.JsonRpcProvider,
  health?: NftsLoopHealth
) {
  await Promise.all(
    Array.from(nftMap.values()).map(async (entry) => {
      const { nft } = entry;
      const contract = getContractInstance(nft.contract, provider);
      const method = nft.token_type === TokenType.ERC721 ? 'tokenURI' : 'uri';

      try {
        await Promise.all([
          updateUri(entry, (id) => contract[method](id), health),
          updateMintDate(entry),
          updateMintPrice(entry)
        ]);
      } catch (err: any) {
        health?.notCompleted();
        logWarn(`⚠️ ${nft.contract} #${nft.id} refresh failed: ${err.message}`);
      }
    })
  );
}

export async function updateUri(
  entry: NftProcessingEntry,
  readUri: (id: number) => Promise<string>,
  health?: NftsLoopHealth
) {
  const { nft } = entry;
  const uri = await withTransientRpcRetry<string>(
    () => readUri(nft.id),
    'nfts.refresh.uri'
  );
  const shouldFetch =
    (uri &&
      uri !== nft.uri &&
      (isRendererUri(nft.contract, nft.id, uri) || isValidUrl(uri))) ||
    !nft.metadata;
  if (!shouldFetch) return;

  const metadata = await fetchMetadata(uri, nft.contract, nft.id);
  if (!metadata) {
    health?.notCompleted();
    return;
  }

  logInfo(
    `♻️ ${nft.contract} #${nft.id} resetting URI from ${
      nft.uri ?? 'undefined'
    } to ${uri}`
  );
  nft.uri = uri;
  nft.metadata = metadata;
  rehydrateFromMetadata(entry);
}

async function updateMintDate(entry: NftProcessingEntry) {
  const { nft } = entry;
  if (nft.mint_date) return;

  logInfo(`🔄 ${nft.contract} #${nft.id} missing mint date, fetching...`);
  const mintDate = await getMintDate(nft.contract, nft.id);
  if (mintDate) {
    logInfo(
      `♻️ ${nft.contract} #${nft.id} updating mint date from ${nft.mint_date} to ${mintDate}`
    );
    nft.mint_date = mintDate;
    entry.changed = true;
  } else {
    logWarn(`⚠️ ${nft.contract} #${nft.id} mint date not found`);
  }
}

async function updateMintPrice(entry: NftProcessingEntry) {
  const { nft } = entry;
  if (nft.mint_price || equalIgnoreCase(nft.contract, GRADIENT_CONTRACT)) {
    return;
  }

  const mintDate = nft.mint_date
    ? Time.fromDate(new Date(nft.mint_date))
    : null;
  const tooOld =
    mintDate && Time.daysAgo(MINT_DATE_GRACE_PERIOD_DAYS) > mintDate;
  if (tooOld) return; // skip old NFTs

  logInfo(`🔄 ${nft.contract} #${nft.id} missing mint price, fetching...`);
  const mintPrice = await getMintPrice(nft.contract, nft.id);
  if (mintPrice) {
    logInfo(
      `♻️ ${nft.contract} #${nft.id} updating mint price from ${nft.mint_price} to ${mintPrice}`
    );
    nft.mint_price = mintPrice;
    entry.changed = true;
  } else {
    logWarn(`⚠️ ${nft.contract} #${nft.id} mint price still missing`);
  }
}

async function updateMemeReferences(
  nftMap: Map<string, NftProcessingEntry>,
  EntityClass: typeof NFT | typeof LabNFT
) {
  if (EntityClass !== LabNFT) return;

  logInfo(`🔄 Updating meme references for ${EntityClass.name}s`);

  const memeNFTs: NFTWithExtendedData[] = await fetchMemesWithSeason();

  Array.from(nftMap.values()).forEach((entry) => {
    const nft = entry.nft as LabNFT;
    const memeRefs = extractMemeRefs(nft.metadata, memeNFTs);
    if (JSON.stringify(memeRefs) !== JSON.stringify(nft.meme_references)) {
      logInfo(
        `♻️ ${nft.contract} #${nft.id} updating meme references from ${nft.meme_references} to ${memeRefs}`
      );
      nft.meme_references = memeRefs;
      entry.changed = true;
    }
  });
}

async function updateSupply(
  nftMap: Map<string, NftProcessingEntry>
): Promise<number> {
  let maxSupply = 0;
  const entries = Array.from(nftMap.values());

  const erc1155Contracts = Array.from(
    new Set(
      entries
        .filter((e) => e.nft.token_type === TokenType.ERC1155)
        .map((e) => e.nft.contract.toLowerCase())
    )
  );
  const erc1155SupplyByContractAndToken = new Map<string, number>();
  if (erc1155Contracts.length) {
    const raws: { contract: string; token_id: number; sum: any }[] =
      await getDataSource()
        .getRepository(NFTOwner)
        .createQueryBuilder('owner')
        .select('owner.contract', 'contract')
        .addSelect('owner.token_id', 'token_id')
        .addSelect('SUM(owner.balance)', 'sum')
        .where('owner.contract IN (:...contracts)', {
          contracts: erc1155Contracts
        })
        .groupBy('owner.contract')
        .addGroupBy('owner.token_id')
        .getRawMany();
    raws.forEach((raw) => {
      erc1155SupplyByContractAndToken.set(
        `${raw.contract.toLowerCase()}_${raw.token_id}`,
        Number(raw.sum ?? 0)
      );
    });
  }

  const entryCountByContract = new Map<string, number>();
  entries.forEach((e) => {
    const contractKey = e.nft.contract.toLowerCase();
    entryCountByContract.set(
      contractKey,
      (entryCountByContract.get(contractKey) ?? 0) + 1
    );
  });

  entries.forEach((entry) => {
    const nft = entry.nft;
    let supply: number;

    if (nft.token_type === TokenType.ERC1155) {
      supply =
        erc1155SupplyByContractAndToken.get(
          `${nft.contract.toLowerCase()}_${nft.id}`
        ) ?? 0;

      if (equalIgnoreCase(nft.contract, MEMES_CONTRACT) && nft.id === 8) {
        supply += MEME_8_EDITION_BURN_ADJUSTMENT;
      }
    } else {
      supply = entryCountByContract.get(nft.contract.toLowerCase()) ?? 0;
    }

    if (supply !== nft.supply) {
      logInfo(
        `♻️ ${nft.contract} #${nft.id} updating supply from ${nft.supply} to ${supply}`
      );
      nft.supply = supply;
      entry.changed = true;
    }

    maxSupply = Math.max(maxSupply, supply);
  });

  return maxSupply;
}

async function updateEditionSizeFloorsForNfts(
  nftMap: Map<string, NftOnlyProcessingEntry>,
  provider: ethers.Provider
): Promise<void> {
  const memeEditionSizeFloors = await resolveMemeEditionSizeFloors({
    tokenIds: getMemeTokenIdsForEditionSizeFloorRefresh(nftMap),
    provider
  });

  nftMap.forEach((entry) => {
    const nft = entry.nft;
    const newFloor = resolveNftEditionSizeFloor(nft, memeEditionSizeFloors);
    if (nft.edition_size_floor !== newFloor) {
      logInfo(
        `♻️ ${nft.contract} #${nft.id} updating edition size floor from ${nft.edition_size_floor} to ${newFloor}`
      );
      nft.edition_size_floor = newFloor;
      entry.changed = true;
    }
  });
}

export function resolveNftEditionSizeFloor(
  nft: Pick<NFT, 'contract' | 'id' | 'supply' | 'edition_size_floor'>,
  memeEditionSizeFloors: Record<number, number>
): number {
  if (!equalIgnoreCase(nft.contract, MEMES_CONTRACT)) {
    return nft.supply;
  }

  const existingFloor =
    nft.edition_size_floor && nft.edition_size_floor > 0
      ? nft.edition_size_floor
      : nft.supply;
  return memeEditionSizeFloors[nft.id] ?? existingFloor;
}

function updateHodlRatesForNfts(
  nftMap: Map<string, NftOnlyProcessingEntry>,
  maxSupply: number
) {
  nftMap.forEach((entry) => {
    const nft = entry.nft;
    const newRate = calculateNftHodlRate(maxSupply, nft);
    if (nft.hodl_rate !== newRate) {
      logInfo(
        `♻️ ${nft.contract} #${nft.id} updating hodl rate from ${nft.hodl_rate} to ${newRate}`
      );
      nft.hodl_rate = newRate;
      entry.changed = true;
    }
  });
}

export function calculateNftHodlRate(
  maxSupply: number,
  nft: Pick<NFT, 'supply' | 'edition_size_floor'>
): number {
  const editionSizeForRate = getCalculationEditionSize(nft);
  const rate = maxSupply / editionSizeForRate;
  if (!Number.isFinite(rate) || rate < 1) return 1;
  return rate;
}

const MEMES_EDITION_SIZE_FLOOR_REFRESH_WINDOW_MS = Time.days(30).toMillis();

export function getMemeTokenIdsForEditionSizeFloorRefresh(
  nftMap: Map<string, { nft: Pick<NFT, 'contract' | 'id' | 'mint_date'> }>,
  nowMillis: number = Time.currentMillis()
): number[] {
  // A Meme's Manifold totalMax is only mutable around its mint window. Refresh
  // the latest Meme plus any Meme minted inside the refresh window, so a loop
  // outage spanning a whole drop cannot leave that drop's floor stuck at its
  // migration-backfilled supply once a newer Meme exists.
  const memes = Array.from(nftMap.values())
    .map((entry) => entry.nft)
    .filter((nft) => equalIgnoreCase(nft.contract, MEMES_CONTRACT));

  if (memes.length === 0) {
    return [];
  }

  const refreshCutoff = nowMillis - MEMES_EDITION_SIZE_FLOOR_REFRESH_WINDOW_MS;
  const latestMemeId = memes.reduce(
    (latest, nft) => Math.max(latest, nft.id),
    0
  );

  const tokenIds = new Set<number>([latestMemeId]);
  for (const nft of memes) {
    const mintMillis = nft.mint_date ? new Date(nft.mint_date).getTime() : NaN;
    if (Number.isFinite(mintMillis) && mintMillis >= refreshCutoff) {
      tokenIds.add(nft.id);
    }
  }

  return Array.from(tokenIds).sort((a, b) => a - b);
}

async function populateMintStatsForEligibleNFTs(
  nftMap: Map<string, NftProcessingEntry>
) {
  for (const { nft } of Array.from(nftMap.values())) {
    if (!equalIgnoreCase(nft.contract, MEMES_CONTRACT) || !nft.mint_date) {
      continue;
    }

    const mintDate = new Date(nft.mint_date);
    if (Number.isNaN(mintDate.getTime())) {
      logWarn(
        `⚠️ Skipping mint stats for meme #${nft.id}, invalid mint_date ${nft.mint_date}`
      );
      continue;
    }

    if (!isMemesMintStatsEligible(mintDate)) {
      continue;
    }

    await populateMintStats(nft.id, mintDate);
  }
}

async function populateMintStats(
  tokenId: number,
  mintDate: Date
): Promise<void> {
  logInfo(`🔄 Populating mint stats for meme #${tokenId}`);

  const payload = await insertMemesMintStatsIfMissing(tokenId, mintDate);
  if (!payload) {
    logInfo(`ℹ️ Mint stats already exist for meme #${tokenId}, skipping`);
    return;
  }

  logInfo(
    `✅ Mint stats inserted for meme #${tokenId} [total_count=${payload.total_count}] [mint_count=${payload.mint_count}] [subscriptions_count=${payload.subscriptions_count}] [proceeds_eth=${payload.proceeds_eth}] [proceeds_usd=${payload.proceeds_usd}] [artist_split_eth=${payload.artist_split_eth}] [artist_split_usd=${payload.artist_split_usd}]`
  );
}

const getMintPrice = async (contract: string, tokenId: number) => {
  const repo = getDataSource().getRepository(Transaction);
  const baseWhere = {
    contract,
    token_id: tokenId,
    from_address: In([NULL_ADDRESS, MANIFOLD]),
    token_count: MoreThan(0)
  };
  const firstMintTransaction = await repo.findOne({
    select: ['value', 'primary_proceeds', 'token_count'],
    where: [
      { ...baseWhere, value: MoreThan(0) },
      { ...baseWhere, primary_proceeds: MoreThan(0) }
    ],
    order: { transaction_date: 'ASC' }
  });
  const trxPrice =
    firstMintTransaction?.primary_proceeds ?? firstMintTransaction?.value ?? 0;
  const tokenCount = firstMintTransaction?.token_count ?? 1;
  return trxPrice / tokenCount;
};

const getMintDate = async (contract: string, tokenId: number) => {
  const repo = getDataSource().getRepository(Transaction);
  const firstTransaction = await repo.findOne({
    select: ['transaction_date'],
    where: {
      contract,
      token_id: tokenId,
      from_address: In([NULL_ADDRESS, MANIFOLD])
    },
    order: { transaction_date: 'ASC' }
  });
  return firstTransaction?.transaction_date;
};

export async function processNFTs(mode: NFT_MODE, health?: NftsLoopHealth) {
  const previousMode = activeMode;
  activeMode = mode;
  try {
    const provider = getRpcProvider();
    await processNFTsForType(NFT, NFT_CONTRACTS, mode, provider, true, health);
    await processNFTsForType(
      LabNFT,
      LABNFT_CONTRACTS,
      mode,
      provider,
      false,
      health
    );
    await publishPendingS3UploaderOutboxJobs(mode);
    if (mode === NFT_MODE.REFRESH) {
      await syncArtists();
    }
  } finally {
    activeMode = previousMode;
  }
}

async function syncArtists() {
  const artists = await fetchAllArtists();
  const allMemesAndGradients = await getDataSource()
    .getRepository(NFT)
    .find({
      select: ['id', 'contract', 'artist']
    });
  const allMemelab = await getDataSource()
    .getRepository(LabNFT)
    .find({
      select: ['id', 'contract', 'artist']
    });
  const allNfts = [...allMemesAndGradients, ...allMemelab];

  logInfo(
    `🔄 Reconciling artists from ${allNfts.length} NFTs (memes/gradients + memelab)`
  );

  const reconciledArtists = await processArtists(artists, allNfts);
  await persistArtists(reconciledArtists);
  await deleteArtistsNotIn(reconciledArtists.map((a) => a.name));

  logInfo(
    `✅ Artists reconciliation complete [current=${reconciledArtists.length}]`
  );
}
