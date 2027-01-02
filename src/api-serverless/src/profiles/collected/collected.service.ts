import {
  CardSeizedStatus,
  CollectedCard,
  CollectedQuery,
  CollectionType
} from './collected.types';
import { emptyPage, Page, PageSortDirection } from '../../page-request';
import {
  MEME_8_EDITION_BURN_ADJUSTMENT,
  NULL_ADDRESS,
  WALLET_REGEX
} from '@/constants';
import { collectedDb, CollectedDb } from './collected.db';
import { assertUnreachable } from '../../../../assertions';
import {
  identityFetcher,
  IdentityFetcher
} from '../../identities/identity.fetcher';
import { equalIgnoreCase } from '../../../../strings';
export class CollectedService {
  constructor(
    private readonly identityFetcher: IdentityFetcher,
    private readonly collectedDb: CollectedDb
  ) {}

  private async getWalletsToSearchBy(
    query: CollectedQuery
  ): Promise<{ wallets: string[]; profileId?: string | null }> {
    if (
      query.collection &&
      ![CollectionType.MEMES, CollectionType.NEXTGEN].includes(
        query.collection
      ) &&
      query.szn
    ) {
      return { wallets: [] };
    }
    const identity = query.identity;
    const identityResponse =
      await this.identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        {
          identityKey: identity
        },
        {}
      );
    if (!identityResponse) {
      return { wallets: [] };
    } else if (query.account_for_consolidations) {
      return {
        wallets: identityResponse.wallets!.map((w) => w.wallet.toLowerCase()),
        profileId: identityResponse.id
      };
    } else if (WALLET_REGEX.exec(identity)) {
      return { wallets: [identity.toLowerCase()] };
    } else if (identity.endsWith('.eth')) {
      const walletAddress = identityResponse
        .wallets!.find(
          (w) => w.display.toLowerCase() === identity.toLowerCase()
        )
        ?.wallet?.toLowerCase();
      return { wallets: walletAddress ? [walletAddress.toLowerCase()] : [] };
    } else {
      const primaryWallet = identityResponse.primary_wallet;
      return { wallets: primaryWallet ? [primaryWallet] : [] };
    }
  }

  public async getCollectedCards(
    query: CollectedQuery
  ): Promise<Page<CollectedCard>> {
    const { wallets, profileId } = await this.getWalletsToSearchBy(query);
    if (!wallets.length) return emptyPage();
    const [nfts, balances, nextgen, lab, credits] = await Promise.all([
      this.collectedDb.getAllNfts(),
      this.collectedDb.getGradientsAndMemesLiveBalancesByTokenIds(wallets),
      this.collectedDb.getNextgenLiveBalances(wallets),
      this.collectedDb.getWalletsMemeLabsBalancesByTokens(wallets),
      this.collectedDb.dailyCredits(wallets, profileId ?? null)
    ]);
    const byCollection = {
      [CollectionType.MEMES]: balances.memes,
      [CollectionType.GRADIENTS]: balances.gradients,
      [CollectionType.NEXTGEN]: nextgen,
      [CollectionType.MEMELAB]: lab
    };
    const cards = this.filterCards(
      query,
      nfts.map<CollectedCard>((nft) => {
        const credit = credits.get(`${nft.collection}:${nft.token_id}`);
        let balance = Number(byCollection[nft.collection][nft.token_id] ?? 0);
        if (
          nft.collection === CollectionType.MEMES &&
          nft.token_id === 8 &&
          wallets.some((w) => equalIgnoreCase(w, NULL_ADDRESS))
        )
          balance += MEME_8_EDITION_BURN_ADJUSTMENT;
        return {
          collection: nft.collection,
          token_id: nft.token_id,
          token_name: nft.name,
          img: nft.thumbnail,
          szn: nft.season,
          tdh: credit?.tdh ?? null,
          rank: credit?.rank ?? null,
          seized_count: balance || null
        };
      })
    );
    const pageOfCards = this.getPageData(cards, query);
    const count = cards.length;
    const next = count > query.page_size * query.page;
    return {
      count,
      page: query.page,
      next,
      data: pageOfCards
    };
  }

  private getPageData(
    cards: CollectedCard[],
    query: CollectedQuery
  ): CollectedCard[] {
    const pageSize = query.page_size;
    const pageNo = query.page;
    return [...cards]
      .sort((a, b) => {
        const val1 = a[query.sort] ?? 0;
        const val2 = b[query.sort] ?? 0;
        switch (query.sort_direction) {
          case PageSortDirection.DESC: {
            return val2 - val1;
          }
          case PageSortDirection.ASC: {
            return val1 - val2;
          }
          default: {
            return assertUnreachable(query.sort_direction);
          }
        }
      })
      .slice(pageSize * (pageNo - 1), pageSize * (pageNo - 1) + pageSize);
  }

  private filterCards(
    query: CollectedQuery,
    cards: CollectedCard[]
  ): CollectedCard[] {
    if (query.collection) {
      cards = cards.filter((card) => card.collection === query.collection);
    }
    if (query.szn) {
      cards = cards.filter((card) => card.szn === query.szn);
    }
    if (query.seized === CardSeizedStatus.SEIZED) {
      cards = cards.filter(
        (card) => card.seized_count !== null && card.seized_count > 0
      );
    } else if (query.seized === CardSeizedStatus.NOT_SEIZED) {
      cards = cards.filter((card) => !card.seized_count);
    }
    return cards;
  }
}

export const collectedService = new CollectedService(
  identityFetcher,
  collectedDb
);
