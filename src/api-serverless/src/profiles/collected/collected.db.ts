import { publishedDay } from '@/identity-chain-mirror/published-day';
import { consolidationKeyOf } from '@/identity-chain-mirror/identity-plan';
import { DB_TEXT_COLLATION } from '@/db/db-collation';
import {
  CHAIN_TDH_GROUP,
  CHAIN_TDH_CARD,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  GRADIENT_CONTRACT,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  NFT_OWNERS_TABLE,
  NFTS_TABLE
} from '@/constants';
import {
  NEXTGEN_TOKENS_TABLE,
  NEXTGEN_CORE_CONTRACT,
  getNextgenNetwork
} from '../../../../nextgen/nextgen_constants';
import {
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../../../../sql-executor';
import { CollectionType } from './collected.types';

export class CollectedDb extends LazyDbAccessCompatibleService {
  async getAllNfts(): Promise<NftData[]> {
    return await this.db.execute(
      `
        SELECT 
          CAST(IF(n.contract = '${MEMES_CONTRACT}', '${CollectionType.MEMES}', '${CollectionType.GRADIENTS}') AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS collection,
          n.id AS token_id,
          CAST(n.name AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS name,
          CAST(jt.value AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS season,
          n.thumbnail
        FROM ${NFTS_TABLE} n
        LEFT JOIN JSON_TABLE(
          n.metadata,
          '$.attributes[*]' COLUMNS (
            trait_type VARCHAR(255) PATH '$.trait_type',
            value VARCHAR(255) PATH '$.value'
          )
        ) AS jt ON jt.trait_type = 'Type - Season'
        WHERE n.contract IN ('${MEMES_CONTRACT}', '${GRADIENT_CONTRACT}')

        UNION ALL

        SELECT 
          CAST('${CollectionType.MEMELAB}' AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS collection,
          id AS token_id,
          CAST(name AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS name,
          CAST(NULL AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS season,
          thumbnail
        FROM nfts_meme_lab
        WHERE contract = '${MEMELAB_CONTRACT}'

        UNION ALL

        SELECT 
          CAST('${CollectionType.NEXTGEN}' AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS collection,
          token.id AS token_id,
          CAST(token.name AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS name,
          CAST(token.collection_name AS CHAR CHARACTER SET utf8mb4) COLLATE ${DB_TEXT_COLLATION} AS season,
          COALESCE(token.thumbnail_url, token.image_url) AS thumbnail
        FROM nextgen_tokens token
      `
    );
  }

  async getGradientsAndMemesLiveBalancesByTokenIds(wallets: string[]): Promise<{
    gradients: Record<number, number>;
    memes: Record<number, number>;
  }> {
    if (!wallets.length) {
      return {
        gradients: {},
        memes: {}
      };
    }
    let sql = `select 
       token_id,
       case when contract = '${MEMES_CONTRACT}' then '${CollectionType.MEMES}' else '${CollectionType.GRADIENTS}' end collection,
       sum(balance) as balance
       from ${NFT_OWNERS_TABLE}
       where contract in ('${MEMES_CONTRACT}', '${GRADIENT_CONTRACT}') and (lower(wallet) = lower(:wallet1)`;

    const params: Record<string, string> = { wallet1: wallets[0] };

    for (let i = 1; i < wallets.length; i++) {
      const key = `wallet${i + 1}`;
      params[key] = wallets[i];
      sql += ` or lower(wallet) = lower(:${key})`;
    }
    sql += `) group by token_id, collection`;
    const result: {
      token_id: number;
      collection: CollectionType;
      balance: number;
    }[] = await this.db.execute(sql, params);
    return result.reduce(
      (acc, cur) => {
        if (cur.collection === CollectionType.MEMES) {
          acc.memes[cur.token_id] = cur.balance;
        } else {
          acc.gradients[cur.token_id] = cur.balance;
        }
        return acc;
      },
      {
        gradients: {} as Record<number, number>,
        memes: {} as Record<number, number>
      }
    );
  }

  async getNextgenLiveBalances(
    wallets: string[]
  ): Promise<Record<number, number>> {
    if (!wallets.length) {
      return {};
    }
    let sql = `select id from ${NEXTGEN_TOKENS_TABLE} where owner = lower(:wallet1)`;
    const params: Record<string, string> = { wallet1: wallets[0] };
    for (let i = 1; i < wallets.length; i++) {
      const key = `wallet${i + 1}`;
      params[key] = wallets[i];
      sql += ` or owner = lower(:${key})`;
    }
    const result: { id: number }[] = await this.db.execute(sql, params);
    return result.reduce(
      (acc, cur) => {
        acc[cur.id] = 1;
        return acc;
      },
      {} as Record<number, number>
    );
  }

  async getWalletsMemeLabsBalancesByTokens(
    wallets: string[]
  ): Promise<Record<number, number>> {
    if (wallets.length === 0) {
      return {};
    }
    const params: Record<string, string> = { wallet1: wallets[0] };
    let sql = `select token_id, sum(balance) as balance from ${NFT_OWNERS_TABLE} where contract = '${MEMELAB_CONTRACT}' and (lower(wallet) like concat('%', lower(:wallet1), '%')`;
    for (let i = 1; i < wallets.length; i++) {
      const key = `wallet${i + 1}`;
      params[key] = wallets[i];
      sql += ` or lower(wallet) like concat('%', lower(:${key}), '%')`;
    }
    sql += `) group by token_id`;
    return await this.db.execute(sql, params).then((result) =>
      result.reduce(
        (
          acc: Record<number, number>,
          cur: { token_id: number; balance: number }
        ) => {
          acc[cur.token_id] = cur.balance;
          return acc;
        },
        {} as Record<number, number>
      )
    );
  }

  // A card belongs to a midnight group. For a single wallet in a larger
  // group the chain doesn't give a per-wallet card amount. Leave it absent.
  async dailyCredits(wallets: string[], profileId: string | null) {
    await publishedDay(this.db);
    const scope = profileId
      ? `join ${IDENTITY_CHAIN_PRINCIPALS_TABLE} p on p.principal_id=c.principal_id and p.profile_id=:profileId`
      : `join ${CHAIN_TDH_GROUP} g on g.cid=c.cid and g.consolidation_key=:key`;
    const rows = await this.db.execute<{
      contract: string;
      token_id: number;
      amount: number;
      position_in_card: number;
    }>(
      `select held.*,
       1+(select count(*) from ${CHAIN_TDH_CARD} other where other.contract=held.contract and other.token_id=held.token_id and other.tdh>held.amount) position_in_card
       from (select c.contract,c.token_id,sum(c.tdh) amount from ${CHAIN_TDH_CARD} c ${scope} group by c.contract,c.token_id) held`,
      { profileId, key: consolidationKeyOf(wallets) }
    );
    const result = new Map<string, { tdh: number; rank: number }>();
    const nextgen = NEXTGEN_CORE_CONTRACT[getNextgenNetwork()].toLowerCase();
    for (const row of rows) {
      const type =
        row.contract === MEMES_CONTRACT.toLowerCase()
          ? CollectionType.MEMES
          : row.contract === GRADIENT_CONTRACT.toLowerCase()
            ? CollectionType.GRADIENTS
            : row.contract === nextgen
              ? CollectionType.NEXTGEN
              : null;
      if (type)
        result.set(`${type}:${row.token_id}`, {
          tdh: Number(row.amount),
          rank: Number(row.position_in_card)
        });
    }
    return result;
  }
}

export interface NftData {
  collection: CollectionType;
  token_id: number;
  name: string;
  season: string;
  thumbnail: string;
}

export const collectedDb = new CollectedDb(dbSupplier);
