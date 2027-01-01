import type { AdapterResult, PlatformAdapter } from './types';
import { Contract, isError, isHexString } from 'ethers';

import { fetchJsonWithTimeout } from '../lib/http';
import { normalizeMetadataUri } from '../lib/uri';
import {
  isInlineDataUri,
  readInlineMetadata,
  readInlineRasterImage
} from '../lib/inline-data';
import { buildPrimaryAction } from '../lib/market';
import { formatTokenAmount, getProvider } from '../lib/onchain';
import { CanonicalLink } from '@/nft-links/types';
import { numbers } from '@/numbers';
import { Time } from '@/time';
import { env } from '@/env';
import { NULL_ADDRESS } from '@/constants';

/**
 * Foundation
 *
 * We resolve Foundation primarily via onchain reads.
 * This avoids brittle HTML scraping on a JS-heavy site.
 */

const FOUNDATION_MARKET_ABI = [
  // Verified in Foundation's audited NFTMarket mixins.
  // getBuyPrice returns price=type(uint256).max and seller=address(0) when unset.
  'function getBuyPrice(address nftContract, uint256 tokenId) view returns (address seller, uint256 price)',

  // Reserve auction lookup is 2-step:
  // 1) getReserveAuctionIdFor(contract, tokenId) => uint256
  // 2) getReserveAuction(auctionId) => ReserveAuction struct
  'function getReserveAuctionIdFor(address nftContract, uint256 tokenId) view returns (uint256)',
  'function getReserveAuction(uint256 auctionId) view returns (address nftContract, uint256 tokenId, address seller, uint256 duration, uint256 extensionDuration, uint256 endTime, address bidder, uint256 amount)'
];

const ERC721_METADATA_ABI = [
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function name() view returns (string)'
];

const UINT256_MAX = (BigInt(1) << BigInt(256)) - BigInt(1);

type MetadataJson = Record<string, unknown>;

function pickString(...vals: unknown[]): string | undefined {
  for (const value of vals) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function mediaUrl(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = normalizeMetadataUri(pickString(value));
    if (!normalized) continue;
    if (readInlineRasterImage(normalized)) return normalized;
    try {
      const url = new URL(normalized);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        return normalized;
      }
    } catch {
      // Invalid metadata fields are not usable media sources.
    }
  }
  return undefined;
}

async function readTokenUri(nft: Contract, tokenId: string) {
  try {
    return pickString(await nft.tokenURI(BigInt(tokenId)));
  } catch (error) {
    // An unsupported/nonexistent token is distinct from an RPC outage.
    if (isError(error, 'CALL_EXCEPTION') && isHexString(error.data, true)) {
      return undefined;
    }
    throw error;
  }
}

export class FoundationAdapter implements PlatformAdapter {
  canHandle(canonical: CanonicalLink): boolean {
    return (
      canonical.platform === 'FOUNDATION' &&
      (canonical.identifiers.kind === 'TOKEN' ||
        canonical.identifiers.kind === 'CONTRACT_ONLY')
    );
  }

  async resolveFast(canonical: CanonicalLink): Promise<AdapterResult | null> {
    const ids: any = canonical.identifiers as any;
    if (ids.kind !== 'TOKEN' && ids.kind !== 'CONTRACT_ONLY') return null;

    const chain = ids.chain;
    const contract = ids.contract;
    let tokenId: string | undefined =
      ids.kind === 'TOKEN' ? ids.tokenId : undefined;
    const timeoutMs = env.getIntOrNull('FOUNDATION_TIMEOUT_MS') ?? 1800;

    // Foundation is Ethereum mainnet today; if someone passes other chain, we still try if RPC is provided.
    const provider = getProvider(chain);
    const market = new Contract(
      this.getFoundationMarketAddress(),
      FOUNDATION_MARKET_ABI,
      provider
    );
    const nft = new Contract(contract, ERC721_METADATA_ABI, provider);

    // If Foundation URL omitted tokenId (contract-level mint URL), try a small heuristic discovery.
    // This is intentionally conservative: we only probe a few candidate tokenIds.
    if (!tokenId) {
      const candidates = (
        env.getStringOrNull('FOUNDATION_TOKENID_DISCOVERY_CANDIDATES') ?? '1,0'
      )
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));

      for (const c of candidates) {
        const uri = await readTokenUri(nft, c);
        if (uri) {
          tokenId = c;
          break;
        }
      }
    }

    // Onchain market state (only when we have tokenId)
    let buySeller: string | undefined;
    let buyPrice: bigint | undefined;
    let auctionSeller: string | undefined;
    let reserveOrBidAmount: bigint | undefined;
    let endTime: bigint | undefined;

    if (tokenId) {
      try {
        const [seller, price] = await market.getBuyPrice(
          contract,
          BigInt(tokenId)
        );
        buySeller = String(seller);
        buyPrice = BigInt(price);
      } catch {
        // ignore
      }

      try {
        const auctionId = await market.getReserveAuctionIdFor(
          contract,
          BigInt(tokenId)
        );
        const aId = BigInt(auctionId);
        if (aId > BigInt(0)) {
          const res = await market.getReserveAuction(aId);
          // (address nftContract, uint256 tokenId, address seller, uint256 duration, uint256 extensionDuration, uint256 endTime, address bidder, uint256 amount)
          const nftContract = String(
            res?.[0] ?? res?.nftContract ?? ''
          ).toLowerCase();
          const seller = String(res?.[2] ?? res?.seller ?? '');
          const aEnd = BigInt(res?.[5] ?? res?.endTime ?? 0);
          const aAmount = BigInt(res?.[7] ?? res?.amount ?? 0);

          if (nftContract && nftContract !== NULL_ADDRESS) {
            auctionSeller = seller;
            reserveOrBidAmount = aAmount;
            endTime = aEnd;
          }
        }
      } catch {
        // ignore
      }
    }

    // Interpret state
    let saleType: 'FIXED' | 'AUCTION' | 'NOT_FOR_SALE' | 'UNKNOWN' = 'UNKNOWN';
    let price: { amount: string; currency: string } | undefined;
    let endsAt: string | undefined;

    const hasBuy =
      buyPrice != null &&
      buyPrice !== UINT256_MAX &&
      buySeller &&
      buySeller !== NULL_ADDRESS;
    const hasAuction =
      reserveOrBidAmount != null &&
      reserveOrBidAmount > BigInt(0) &&
      auctionSeller &&
      auctionSeller !== NULL_ADDRESS;

    if (hasBuy) {
      saleType = 'FIXED';
      price = { amount: formatTokenAmount(buyPrice!, 18), currency: 'ETH' };
    } else if (hasAuction) {
      saleType = 'AUCTION';
      // Reserve auction stores either reserve price (no bids) or current high bid.
      price = {
        amount: formatTokenAmount(reserveOrBidAmount!, 18),
        currency: 'ETH'
      };
      const endsAtSec = numbers.parseIntOrNull(endTime);
      endsAt = endsAtSec
        ? Time.seconds(endsAtSec).toIsoDateTimeString()
        : undefined;
    } else if (tokenId) {
      // If we have a tokenId and no sale signals, it's likely not listed on Foundation market.
      saleType = 'NOT_FOR_SALE';
    }

    // Token metadata (only when we have tokenId)
    const [tokenUri, collectionName] = await Promise.all([
      tokenId ? readTokenUri(nft, tokenId) : Promise.resolve(undefined),
      // Collection naming is optional enrichment, not proof of missing media.
      nft
        .name()
        .then(pickString)
        .catch(() => undefined)
    ]);

    let meta: MetadataJson | undefined;
    if (tokenUri) {
      const resolvedUri = normalizeMetadataUri(tokenUri);
      if (resolvedUri) {
        const inline = isInlineDataUri(resolvedUri);
        const json = inline
          ? readInlineMetadata(resolvedUri)
          : await fetchJsonWithTimeout<unknown>(resolvedUri, { timeoutMs });
        if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
          meta = json as MetadataJson;
        } else if (!inline) {
          throw new SyntaxError(
            'Foundation token metadata must be a JSON object'
          );
        }
      }
    }

    const title = pickString(meta?.name, meta?.title);
    const description = pickString(meta?.description);
    const imageUrl = mediaUrl(meta?.image, meta?.image_url, meta?.imageUrl);
    const animationUrl = mediaUrl(meta?.animation_url, meta?.animationUrl);

    const patch: any = {
      chain,
      asset: {
        title,
        description,
        collection: collectionName ? { name: collectionName } : undefined,
        contract,
        tokenId,
        media: animationUrl
          ? { kind: 'animation', imageUrl, animationUrl }
          : imageUrl
            ? { kind: 'image', imageUrl }
            : undefined
      },
      market: {
        saleType,
        availability:
          saleType === 'NOT_FOR_SALE'
            ? 'NOT_LISTED'
            : saleType === 'FIXED' || saleType === 'AUCTION'
              ? 'LISTED'
              : undefined,
        price,
        endsAt,
        cta: buildPrimaryAction(
          canonical.platform,
          saleType === 'NOT_FOR_SALE' ? 'UNKNOWN' : (saleType as any),
          canonical.viewUrl
        )
      },
      links: {
        viewUrl: canonical.viewUrl,
        buyOrBidUrl: canonical.viewUrl
      }
    };

    return {
      patch,
      skipOpenGraph: true
    };
  }
  private getFoundationMarketAddress() {
    return (
      env.getStringOrNull('FOUNDATION_MARKET_ADDRESS') ??
      '0xcDA72070E455bb31C7690a170224Ce43623d0B6f'
    ).toLowerCase();
  }
}
