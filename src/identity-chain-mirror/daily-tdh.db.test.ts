import { fetchConsolidatedTdh, fetchNftTdh } from '@/api/tdh/api.tdh.db';
import { collectedDb } from '@/api/profiles/collected/collected.db';
import { describeWithSeed } from '@/tests/_setup/seed';
import { sqlExecutor } from '@/sql-executor';
import {
  CHAIN_TDH_CARD,
  CHAIN_TDH_WALLET,
  CHAIN_TDH_GROUP,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  IDENTITY_CHAIN_MIRROR_STATE_TABLE
} from '@/constants';
import { identitiesDb } from '@/identities/identities.db';
import { publishedDay, chainDayReady } from './published-day';
import { dailyTdhDb } from './daily-tdh.db';
import type { DailyTdh } from './daily-tdh';

import { MEMES_CONTRACT } from '@/constants';
import * as oracle from '@/api/oracle/api.oracle.db';
const contract = MEMES_CONTRACT.toLowerCase();
const wallet = '0x' + 'a'.repeat(40);
function snapshot(day: number, principal: string): DailyTdh {
  const common = { cid: 'group', principal_id: principal, day };
  return {
    header: {
      id: 1,
      day,
      height: day,
      cutoff_block: 2,
      network: 'one',
      state_root: 'state',
      wallet_root: 'wallet',
      token_root: 'token',
      membership_height: 1,
      membership_head: 'head',
      total_tdh: 17,
      token_count: 1,
      wallet_count: 1
    },
    groups: [
      {
        ...common,
        consolidation_key: wallet,
        wallets: JSON.stringify([wallet]),
        boosted_tdh: 17,
        boosted_memes_tdh: 17,
        boosted_gradients_tdh: 0,
        boosted_nextgen_tdh: 0
      }
    ],
    wallets: [{ ...common, wallet, wallet_tdh: 17, group_tdh: 17 }],
    cards: [{ ...common, contract, token_id: 595, tdh: 17 }]
  };
}

describeWithSeed('daily chain TDH publication', [], () => {
  it('replays a pre-migration sweep once and only releases matching days', async () => {
    const table = IDENTITY_CHAIN_MIRROR_STATE_TABLE;
    await sqlExecutor.execute(
      `insert into ${table} (id,updated_at,chain_id,levels_tdh_day) values ('identity',1,'one',1)`
    );
    expect(await chainDayReady(sqlExecutor, 1)).toBe(false);
    await dailyTdhDb.publish(snapshot(1, 'a'));
    expect(
      await sqlExecutor.oneOrNull(
        `select level_sweep_day from ${table} where id='identity'`
      )
    ).toEqual({ level_sweep_day: 1 });
    expect(await chainDayReady(sqlExecutor, 1)).toBe(false);
    await sqlExecutor.execute(
      `update ${table} set level_sweep_day=null where id='identity'`
    );
    await dailyTdhDb.publish(snapshot(1, 'a'));
    expect(await chainDayReady(sqlExecutor, 1)).toBe(true);
    expect(await chainDayReady(sqlExecutor, 2)).toBe(false);
    await dailyTdhDb.publish(snapshot(2, 'a'));
    expect(await chainDayReady(sqlExecutor, 2)).toBe(false);
    await sqlExecutor.execute(
      `update ${table} set levels_tdh_day=2 where id='identity'`
    );
    expect(await chainDayReady(sqlExecutor, 2)).toBe(true);
  });

  it('changes the credited profile only on the next complete day and rolls back a failed write', async () => {
    await expect(publishedDay(sqlExecutor)).rejects.toThrow(
      'Daily TDH is unavailable'
    );
    await sqlExecutor.execute(
      `insert into ${IDENTITY_CHAIN_PRINCIPALS_TABLE} (principal_id,profile_id,origin,created_at) values ('a','first','LEGACY',1),('b','second','LEGACY',1)`
    );
    const credit = async (profile: string) =>
      (
        await identitiesDb.getSingleNftVotingCreditsByProfileId(
          profile,
          [{ contract, tokenId: 595 }],
          {}
        )
      )[`${contract}:595`];
    await expect(credit('first')).rejects.toThrow('Daily TDH is unavailable');
    const first = snapshot(1, 'a');
    await Promise.all([dailyTdhDb.publish(first), dailyTdhDb.publish(first)]);
    const broken = snapshot(2, 'b');
    broken.header = { ...broken.header, token_count: 2 };
    broken.cards.push(broken.cards[0]);
    await expect(dailyTdhDb.publish(broken)).rejects.toThrow();
    expect((await publishedDay(sqlExecutor)).day).toBe(1);
    for (const table of [CHAIN_TDH_CARD, CHAIN_TDH_GROUP, CHAIN_TDH_WALLET]) {
      expect(
        await sqlExecutor.execute(`select day,principal_id from ${table}`)
      ).toEqual([{ day: 1, principal_id: 'a' }]);
    }
    expect(await credit('first')).toBe(17);
    expect(await identitiesDb.unlinkedTdh(wallet)).toEqual({ day: 1, tdh: 17 });
    expect(await identitiesDb.unlinkedTdh('0x' + 'e'.repeat(40))).toEqual({
      day: 1,
      tdh: 0
    });
    await expect(
      identitiesDb.unlinkedTdh(wallet + '-' + wallet)
    ).rejects.toThrow('Daily TDH is unavailable');
    expect(await credit('second')).toBe(0);
    expect(await oracle.fetchSingleAddressTDH(wallet)).toMatchObject({
      tdh: 17,
      memes_tdh: 17,
      merkle_root: null,
      block: 2,
      addresses: [wallet]
    });
    expect(await oracle.fetchSingleAddressTDHBreakdown(wallet)).toMatchObject({
      memes: [{ id: 595, tdh: 17 }]
    });
    expect(
      await oracle.fetchSingleAddressTDHForNft(wallet, 'memes', 595)
    ).toMatchObject({ tdh: 17 });
    expect(
      await oracle.fetchSingleAddressTDHForNft(wallet, 'memes', 596)
    ).toMatchObject({ tdh: 0 });
    expect(await oracle.fetchNfts('memes', 595)).toMatchObject({
      nfts: [{ contract, id: 595, tdh: 17 }]
    });
    expect(await oracle.fetchTotalTDH()).toMatchObject({
      tdh: 17,
      memes_tdh: 17,
      merkle_root: null
    });
    expect(await oracle.fetchTDHAbove(17, true)).toMatchObject({
      count: 1,
      entries: [{ addresses: [wallet], tdh: 17 }]
    });
    expect(await oracle.fetchTDHCutoff(1)).toMatchObject({ tdh: 17 });
    expect(await oracle.fetchTDHPercentile(50)).toMatchObject({ tdh: 17 });
    expect(
      (await collectedDb.dailyCredits([wallet], 'first')).get('MEMES:595')
    ).toEqual({ tdh: 17, rank: 1 });
    expect((await collectedDb.dailyCredits([wallet], 'second')).size).toBe(0);
    expect(
      (await collectedDb.dailyCredits([wallet], null)).get('MEMES:595')?.tdh
    ).toBe(17);
    expect(await fetchConsolidatedTdh(wallet)).toBeNull();
    for (const sort of [
      'balance',
      'boosted_tdh',
      'tdh__raw',
      'total_balance',
      'total_boosted_tdh',
      'total_tdh__raw'
    ]) {
      expect(
        (await fetchNftTdh(contract, 595, sort, 'DESC', 1, 10, undefined)).data
      ).toEqual([]);
    }
    await dailyTdhDb.publish(snapshot(2, 'b'));
    expect(await credit('first')).toBe(0);
    expect(await credit('second')).toBe(17);
    await expect(dailyTdhDb.publish(first)).rejects.toThrow('earlier snapshot');
    const conflict = snapshot(2, 'b');
    conflict.header = { ...conflict.header, token_root: 'different' };
    await expect(dailyTdhDb.publish(conflict)).rejects.toThrow('Conflicting');
  });
});
