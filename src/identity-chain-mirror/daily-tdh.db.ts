import {
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  CHAIN_TDH_GROUP,
  CHAIN_TDH_DAY,
  CHAIN_TDH_WALLET,
  CHAIN_TDH_CARD
} from '@/constants';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import type { ChainTdhDay } from '@/entities/IChainTdh';
import { chainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import {
  dailyManifest,
  DailyTdh,
  readDailyTdh,
  DailyGateway
} from './daily-tdh';
function isCurrent(
  prior: ChainTdhDay | null,
  day: number,
  network: string,
  height: number,
  walletRoot: string,
  tokenRoot: string
) {
  if (!prior) return false;
  if (
    prior.network !== network ||
    prior.day > day ||
    Number(prior.height) > height
  )
    throw new Error(
      'Chain TDH cannot move to another network or an earlier snapshot'
    );
  if (prior.day !== day) return false;
  if (prior.wallet_root !== walletRoot || prior.token_root !== tokenRoot)
    throw new Error('Conflicting chain TDH roots for published day');
  return true;
}

export class DailyTdhDb extends LazyDbAccessCompatibleService {
  async refresh(
    gateway: DailyGateway = chainGatewayClient,
    canContinue: () => boolean = () => true
  ) {
    const manifest = await dailyManifest(gateway);
    const { read, data } = manifest;
    const prior = await this.db.oneOrNull<ChainTdhDay>(
      `select * from ${CHAIN_TDH_DAY} where id=1`
    );
    if (
      isCurrent(
        prior,
        data.day,
        read.network,
        read.height,
        data.walletRoot,
        data.tokenRoot
      )
    )
      return;
    const snapshot = await readDailyTdh(gateway, manifest, canContinue);
    if (!canContinue())
      throw new Error('Daily TDH publication budget exhausted');
    return this.publish(snapshot);
  }

  // Network reads and validation finish before locks are taken. A failed write
  // rolls back the entire replacement. Only this derived index is replaced.
  async publish(snapshot: DailyTdh) {
    const { header, wallets, cards } = snapshot;
    if (
      header.wallet_count !== wallets.length ||
      header.token_count !== cards.length
    )
      throw new Error('Incomplete daily TDH publication');
    return this.db.executeNativeQueriesInTransaction(async (connection) => {
      const opts = { wrappedConnection: connection };
      // Serialize even the first two publishers. This placeholder is replaced
      // in this transaction and cannot survive a failed publication.
      await this.db.execute(
        `insert into ${CHAIN_TDH_DAY}
        (id,day,cutoff_block,network,height,state_root,wallet_root,token_root,membership_height,membership_head,total_tdh,wallet_count,token_count)
        values (1,0,0,:network,0,'','','',0,'',0,0,0)
        on duplicate key update id=1`,
        { network: header.network },
        opts
      );
      const prior = await this.db.oneOrNull<ChainTdhDay>(
        `select * from ${CHAIN_TDH_DAY} where id=1 for update`,
        {},
        opts
      );
      if (
        isCurrent(
          prior,
          header.day,
          header.network,
          header.height,
          header.wallet_root,
          header.token_root
        )
      )
        return;
      await this.db.execute(`delete from ${CHAIN_TDH_CARD}`, {}, opts);
      await this.db.execute(`delete from ${CHAIN_TDH_WALLET}`, {}, opts);
      await this.db.execute(`delete from ${CHAIN_TDH_GROUP}`, {}, opts);
      await this.db.bulkInsert(
        CHAIN_TDH_GROUP,
        snapshot.groups,
        [
          'cid',
          'day',
          'principal_id',
          'consolidation_key',
          'wallets',
          'boosted_tdh',
          'boosted_memes_tdh',
          'boosted_gradients_tdh',
          'boosted_nextgen_tdh'
        ],
        { connection }
      );
      await this.db.bulkInsert(
        CHAIN_TDH_WALLET,
        wallets,
        ['day', 'wallet', 'cid', 'principal_id', 'wallet_tdh', 'group_tdh'],
        { connection }
      );
      await this.db.bulkInsert(
        CHAIN_TDH_CARD,
        cards,
        ['day', 'cid', 'contract', 'token_id', 'principal_id', 'tdh'],
        { connection }
      );
      await this.db.execute(
        `delete from ${CHAIN_TDH_DAY} where id=1`,
        {},
        opts
      );
      await this.db.bulkInsert(CHAIN_TDH_DAY, [header], Object.keys(header), {
        connection
      });
      // The mirror may already have swept today before chain_tdh_day existed.
      // Only the first publication restarts an equal-day sweep. Never assign
      // a date ourselves: the normal pinned level reads stamp each profile.
      if (prior?.day === 0) {
        await this.db.execute(
          `update ${IDENTITY_CHAIN_MIRROR_STATE_TABLE}
           set level_sweep_day=:day, level_sweep_after=null
           where id='identity' and chain_id=:network and levels_tdh_day=:day
             and (level_sweep_day is null or level_sweep_day=:day)`,
          { day: header.day, network: header.network },
          opts
        );
      }
      return header.day;
    });
  }
}
export const dailyTdhDb = new DailyTdhDb(dbSupplier);
