import 'reflect-metadata';
import { sqlExecutor } from '@/sql-executor';
import { DbPoolName } from '@/db-query.options';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { aProfile, withProfiles } from '@/tests/fixtures/profile.fixture';
import { aRepRating, withRatings } from '@/tests/fixtures/rating.fixture';
import {
  ADDRESS_CONSOLIDATION_KEY,
  CIC_STATEMENTS_TABLE,
  CONSOLIDATION_KEY_LENGTH,
  CONSOLIDATIONS_TABLE,
  DELEGATIONS_TABLE,
  IDENTITIES_TABLE,
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  IDENTITY_CHAIN_RATING_EVENTS_TABLE,
  PROFILES_TABLE,
  RATINGS_TABLE
} from '@/constants';
import { HELP_BOT_CREDIT_CATEGORY } from '@/help-bot/help-bot.config';
import { IdentityChainMirrorDb, NO_RETRY } from './identity-chain-mirror.db';
import { DuplicateProfileRowsError } from './duplicate-profile-rows';
import {
  consolidationKeyOf,
  CurrentIdentityState,
  planIdentity
} from './identity-plan';
import { EMPTY_PROFILE_DOC_FIELDS } from './profile-doc';

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const A = W(1);
const B = W(2);
const C = W(3);
const ALICE = '00000000-0000-4000-8000-0000000a11ce';
const PLACE = '00000000-0000-4000-8000-000000000003';
const BOB = '00000000-0000-4000-8000-000000000b0b';
const AB = consolidationKeyOf([A, B]);
const P = '0x' + 'ab'.repeat(32);
const Q = '0x' + 'cd'.repeat(32);

/** The block time of the event a plan is written for (no leavers here). */
const AFTER_SWITCH_ON = Date.parse('2026-11-28T00:01:00Z');
const db = new IdentityChainMirrorDb(() => sqlExecutor);
const inTx = <T>(fn: (conn: any) => Promise<T>) =>
  sqlExecutor.executeNativeQueriesInTransaction(fn);

describeWithSeed(
  'IdentityChainMirrorDb',
  [
    withIdentities([
      anIdentity(
        { tdh: 500 },
        {
          consolidation_key: AB,
          profile_id: ALICE,
          primary_address: A,
          handle: 'alice'
        }
      ),
      anIdentity(
        {},
        {
          consolidation_key: C,
          profile_id: PLACE,
          primary_address: C,
          handle: `id-${C}`
        }
      )
    ]),
    withProfiles([
      aProfile({ external_id: ALICE, handle: 'alice', primary_wallet: A }),
      aProfile({ external_id: PLACE, handle: `id-${C}`, primary_wallet: C }),
      aProfile({ external_id: BOB, handle: 'bob', primary_wallet: W(4) })
    ]),
    {
      table: ADDRESS_CONSOLIDATION_KEY,
      rows: [
        { address: A, consolidation_key: AB },
        { address: B, consolidation_key: AB },
        { address: C, consolidation_key: C }
      ]
    },
    withRatings([
      aRepRating({
        rater_profile_id: BOB,
        matter_target_id: ALICE,
        matter_category: 'Kind',
        rating: 3
      }),
      aRepRating({
        rater_profile_id: PLACE,
        matter_target_id: ALICE,
        matter_category: 'Old',
        rating: 1
      }),
      aRepRating({
        rater_profile_id: BOB,
        matter_target_id: ALICE,
        matter_category: HELP_BOT_CREDIT_CATEGORY,
        rating: 10
      })
    ]),
    {
      table: CONSOLIDATIONS_TABLE,
      rows: [
        { block: 1, wallet1: A, wallet2: B, confirmed: true },
        { block: 2, wallet1: C, wallet2: W(7), confirmed: false }
      ]
    },
    {
      table: DELEGATIONS_TABLE,
      rows: [
        {
          block: 10,
          from_address: A,
          to_address: W(9),
          collection: W(8),
          use_case: 2,
          expiry: 64_060_588_800,
          all_tokens: true,
          token_id: 0
        },
        {
          block: 11,
          from_address: A,
          to_address: W(9),
          collection: W(8),
          use_case: 3,
          expiry: 64_060_588_800,
          all_tokens: true,
          token_id: 0
        }
      ]
    }
  ],
  () => {
    it('keeps the mirror state and the principal mapping', async () => {
      expect(await db.getState()).toBeNull();
      await db.markIdentitiesSynced(3);
      expect(await db.mirrorChainState()).toBeNull();
      const saved = {
        next_height: 101,
        sync_from_height: null,
        sync_phase: null,
        sync_after: null,
        last_full_sync_at: 5,
        bindings_next_height: null,
        chain_id: null,
        placeholders_at: null,
        bindings_exact: false,
        levels_tdh_day: null,
        level_sweep_day: null,
        level_sweep_after: null,
        levels_day_height: null,
        sync_use_case: null,
        sync_wallet_after: null,
        pin_floor: null,
        off_chain_after: null,
        events_next_height: null,
        events_rebuild_height: null,
        events_rebuild_after: null,
        events_gone_at: null,
        events_stuck_runs: 0,
        retry: NO_RETRY
      };
      await db.saveState(saved, 9);
      expect(await db.getState()).toEqual(
        expect.objectContaining({ next_height: 101, last_full_sync_at: 5 })
      );
      expect(await db.mirrorChainState()).toEqual({
        chainId: null,
        placeholdersAt: null,
        identitiesSyncedAt: null
      });
      await db.saveState(
        { ...saved, chain_id: 'chain', placeholders_at: 7 },
        10
      );
      await db.markIdentitiesSynced(11);
      // The wallet bindings' save and the rating events follower's leave
      // the identity sync's time alone.
      await db.saveState(
        { ...saved, chain_id: 'chain', placeholders_at: 7 },
        12
      );
      await db.saveRatingEventsCursor(
        {
          next: 8,
          rebuildHeight: null,
          rebuildAfter: null,
          goneAt: null,
          stuckRuns: 0
        },
        13
      );
      // The chain, the placeholders' listing and the identity sync's time
      // alone, without the rest.
      expect(await db.mirrorChainState()).toEqual({
        chainId: 'chain',
        placeholdersAt: 7,
        identitiesSyncedAt: 11
      });
      // An identity sync page writes it with its place; a page rolled back
      // writes neither; a relaunch clears it; a first save can write it.
      const page = (next: number) => ({
        ...saved,
        chain_id: 'chain',
        placeholders_at: 7,
        next_height: next
      });
      const syncedAt = async () =>
        (await db.mirrorChainState())?.identitiesSyncedAt;
      await db.saveState(page(102), 14, undefined, { identitiesSyncedAt: 14 });
      expect(await syncedAt()).toBe(14);
      await expect(
        inTx(async (conn) => {
          await db.saveState(page(103), 15, conn, { identitiesSyncedAt: 15 });
          throw new Error('rolled back');
        })
      ).rejects.toThrow('rolled back');
      expect((await db.getState())?.next_height).toBe(102);
      expect(await syncedAt()).toBe(14);
      await db.saveState(page(102), 16, undefined, {
        identitiesSyncedAt: null
      });
      expect(await syncedAt()).toBeNull();
      await sqlExecutor.execute(
        `delete from ${IDENTITY_CHAIN_MIRROR_STATE_TABLE}`
      );
      await db.saveState(page(102), 17, undefined, { identitiesSyncedAt: 17 });
      expect(await syncedAt()).toBe(17);
      await inTx((conn) => db.insertMapping(P, ALICE, 'LEGACY', 1, conn));
      expect(await db.profileIdOfPrincipal(P)).toBe(ALICE);
      // Asked of the writer, as the reads ask right after a choice.
      expect(
        await db.profileIdOfPrincipal(P, undefined, {
          forcePool: DbPoolName.WRITE
        })
      ).toBe(ALICE);
      expect(await db.principalOfProfile(ALICE)).toBe(P);
      expect(
        await db.principalOfProfile(ALICE, undefined, {
          forcePool: DbPoolName.WRITE
        })
      ).toBe(P);
      expect(await db.principalsOfWallets([B])).toEqual([P]);
    });

    it('sets a NULL last_full_sync_at again only at the end of a full sync', async () => {
      const state = {
        next_height: 101,
        sync_from_height: null,
        sync_phase: null,
        sync_after: null,
        last_full_sync_at: 5 as number | null,
        bindings_next_height: null,
        chain_id: null,
        placeholders_at: null,
        bindings_exact: false,
        levels_tdh_day: null,
        level_sweep_day: null,
        level_sweep_after: null,
        levels_day_height: null,
        sync_use_case: null,
        sync_wallet_after: null,
        pin_floor: null,
        off_chain_after: null,
        events_next_height: null,
        events_rebuild_height: null,
        events_rebuild_after: null,
        events_gone_at: null,
        events_stuck_runs: 0,
        retry: NO_RETRY
      };
      const endTime = async () => (await db.getState())?.last_full_sync_at;
      await db.saveState(state, 9);
      expect(await endTime()).toBe(5);
      // A time saved over with NULL becomes NULL (a full sync starts).
      await db.saveState({ ...state, last_full_sync_at: null }, 10);
      expect(await endTime()).toBeNull();
      // A run whose state still holds a time doesn't set a NULL row again.
      await db.saveState(state, 11);
      expect(await endTime()).toBeNull();
      // The save that ends a full sync does.
      await db.saveState({ ...state, last_full_sync_at: 12 }, 12, undefined, {
        fullSyncTime: true
      });
      expect(await endTime()).toBe(12);
      // Over a time, any save writes as before.
      await db.saveState({ ...state, last_full_sync_at: 13 }, 13);
      expect(await endTime()).toBe(13);
    });

    it('keeps a walk cursor as wide as a consolidation key', async () => {
      const state = (offChainAfter: string) => ({
        next_height: 101,
        sync_from_height: null,
        sync_phase: null,
        sync_after: null,
        last_full_sync_at: 5,
        bindings_next_height: null,
        chain_id: 'chain',
        placeholders_at: 1,
        bindings_exact: false,
        levels_tdh_day: null,
        level_sweep_day: null,
        level_sweep_after: null,
        levels_day_height: null,
        sync_use_case: null,
        sync_wallet_after: null,
        pin_floor: null,
        off_chain_after: offChainAfter,
        events_next_height: null,
        events_rebuild_height: null,
        events_rebuild_after: null,
        events_gone_at: null,
        events_stuck_runs: 0,
        retry: NO_RETRY
      });
      // As wide as the identities' own keys, which the walk goes by.
      const [{ width }] = await sqlExecutor.execute<any>(
        `select character_maximum_length as width from information_schema.columns
         where table_schema = database() and table_name = '${IDENTITY_CHAIN_MIRROR_STATE_TABLE}'
           and column_name = 'off_chain_after'`
      );
      expect(Number(width)).toBe(CONSOLIDATION_KEY_LENGTH);
      const widest = 'k'.repeat(CONSOLIDATION_KEY_LENGTH);
      await db.saveState(state(widest), 9);
      expect((await db.getState())?.off_chain_after).toBe(widest);
    });

    it('applies a join: one row for the three wallets, pairs, the handle', async () => {
      await inTx(async (conn) => {
        const state = await db.readIdentityState(
          [A, B, C],
          ALICE,
          'Alice',
          A,
          conn
        );
        expect(state.handleHolder).toBeNull();
        expect(state.placeholderTaken).toBe(false);
        expect(state.rows.map((it) => it.consolidation_key).sort()).toEqual(
          [AB, C].sort()
        );
        expect(state.walletsByKey[AB].sort()).toEqual([A, B]);
        const plan = planIdentity(
          {
            principalId: P,
            profileId: ALICE,
            handle: 'alice',
            wallets: [A, B, C],
            primary: A,
            doc: {
              ...EMPTY_PROFILE_DOC_FIELDS,
              displayName: 'Alice',
              website: 'https://example.org',
              statements: [
                { group: 'GENERAL', type: 'BIO', value: 'hi', comment: null }
              ]
            },
            rep: 3,
            cic: 0,
            levelRaw: 503
          },
          state
        );
        await db.applyIdentityPlan(
          plan,
          1_000_000_050,
          77,
          conn,
          () => AFTER_SWITCH_ON
        );
      });
      const key = consolidationKeyOf([A, B, C]);
      const rows = await sqlExecutor.execute<any>(
        `select consolidation_key, profile_id, handle, tdh, level_raw from ${IDENTITIES_TABLE}`
      );
      expect(rows).toEqual([
        expect.objectContaining({
          consolidation_key: key,
          profile_id: ALICE,
          handle: 'Alice'
        })
      ]);
      // The chain's level only: the help bot's credit to Alice isn't added.
      expect(Number(rows[0].level_raw)).toBe(503);
      expect(Number(rows[0].tdh)).toBe(500);
      const keys = await sqlExecutor.execute<any>(
        `select address, consolidation_key from ${ADDRESS_CONSOLIDATION_KEY} order by address`
      );
      expect(keys.map((it: any) => it.consolidation_key)).toEqual([
        key,
        key,
        key
      ]);
      const pairs = await sqlExecutor.execute<any>(
        `select wallet1, wallet2, confirmed from ${CONSOLIDATIONS_TABLE} order by wallet1, wallet2`
      );
      expect(pairs.map((it: any) => [it.wallet1, it.wallet2])).toEqual([
        [A, B],
        [A, C],
        [B, C]
      ]);
      const profile = await sqlExecutor.oneOrNull<any>(
        `select handle, normalised_handle, website from ${PROFILES_TABLE} where external_id = :id`,
        { id: ALICE }
      );
      expect(profile).toEqual({
        handle: 'Alice',
        normalised_handle: 'alice',
        website: 'https://example.org'
      });
      const statements = await sqlExecutor.execute<any>(
        `select statement_group, statement_type, statement_value from ${CIC_STATEMENTS_TABLE} where profile_id = :id`,
        { id: ALICE }
      );
      expect(statements).toEqual([
        {
          statement_group: 'GENERAL',
          statement_type: 'BIO',
          statement_value: 'hi'
        }
      ]);
    });

    it("finds a wallet's placeholder profile that no principal holds", async () => {
      // Listed in chunks of one; a later rename doesn't change the list.
      let after: string | null = '';
      let chunks = 0;
      while (after !== null) {
        after = await db.listPlaceholderProfiles(after, 1);
        chunks++;
      }
      expect(chunks).toBe(4);
      await sqlExecutor.execute(
        `update ${PROFILES_TABLE} set handle = 'carol', normalised_handle = 'carol' where external_id = :id`,
        { id: PLACE }
      );
      expect(await db.listPlaceholderProfiles('', 10)).toBeNull();
      expect(await db.unmappedPlaceholderProfile(C.toUpperCase())).toBe(PLACE);
      await inTx((conn) => db.insertMapping(P, PLACE, 'FOUNDER', 1, conn));
      expect(await db.unmappedPlaceholderProfile(C)).toBeNull();
      expect(await db.unmappedPlaceholderProfile(A)).toBeNull();
    });

    it('keeps the wallet bindings', async () => {
      const row = (wallet: string, height: number) => ({
        wallet,
        principal_id: P,
        bound_from_height: height
      });
      await inTx((conn) =>
        db.writeWalletBindings([row(A, 3), row(B, 4)], [], 9, conn)
      );
      await inTx((conn) =>
        db.writeWalletBindings([row(B, 7)], [A, C], 10, conn)
      );
      expect(await db.boundWallets()).toEqual([B]);
      await inTx((conn) => db.clearWalletBindings(conn));
      expect(await db.boundWallets()).toEqual([]);
      await inTx((conn) => db.writeWalletBindings([row(B, 7)], [], 11, conn));
      expect(await db.walletBindings([A, B])).toEqual(
        new Map([[B, row(B, 7)]])
      );
      // One read: no state row yet, then the binding with the followed height.
      expect(await db.walletBindingAt(B)).toEqual({
        binding: null,
        nextHeight: null,
        chainId: null
      });
      await db.saveState(
        {
          next_height: 1,
          sync_from_height: null,
          sync_phase: null,
          sync_after: null,
          last_full_sync_at: 1,
          bindings_next_height: 12,
          chain_id: '0xabc',
          placeholders_at: 5,
          bindings_exact: true,
          levels_tdh_day: 25,
          level_sweep_day: 25,
          level_sweep_after: 'ranked-after',
          levels_day_height: 700,
          sync_use_case: 997,
          sync_wallet_after: B,
          pin_floor: 812,
          off_chain_after: C,
          // The follower's own columns: saveState leaves them.
          events_next_height: 77,
          events_rebuild_height: 70,
          events_rebuild_after: P,
          events_gone_at: 60,
          events_stuck_runs: 3,
          retry: { principals: [P], targets: [], wallets: [B] }
        },
        1
      );
      expect(await db.getState()).toEqual(
        expect.objectContaining({
          bindings_next_height: 12,
          chain_id: '0xabc',
          placeholders_at: 5,
          bindings_exact: true,
          levels_tdh_day: 25,
          level_sweep_day: 25,
          level_sweep_after: 'ranked-after',
          levels_day_height: 700,
          sync_use_case: 997,
          sync_wallet_after: B,
          pin_floor: 812,
          off_chain_after: C,
          events_next_height: null,
          events_rebuild_height: null,
          events_rebuild_after: null,
          events_gone_at: null,
          events_stuck_runs: 0,
          retry: { principals: [P], targets: [], wallets: [B] }
        })
      );
      await db.saveRatingEventsCursor(
        {
          next: 77,
          rebuildHeight: 70,
          rebuildAfter: P,
          goneAt: 60,
          stuckRuns: 3
        },
        2
      );
      expect(await db.getState()).toEqual(
        expect.objectContaining({
          next_height: 1,
          events_next_height: 77,
          events_rebuild_height: 70,
          events_rebuild_after: P,
          events_gone_at: 60,
          events_stuck_runs: 3
        })
      );
      await inTx((conn) => db.clearRatingEvents(conn));
      expect(await db.getState()).toEqual(
        expect.objectContaining({
          next_height: 1,
          events_next_height: null,
          events_rebuild_height: null,
          events_rebuild_after: null,
          events_gone_at: null,
          events_stuck_runs: 0
        })
      );
      // The retry list holds the 10,000 keys past which a full sync starts.
      const many = Array.from(
        { length: 10_001 },
        (_, i) => '0x' + i.toString(16).padStart(64, '0')
      );
      const before = (await db.getState())!;
      await db.saveState(
        { ...before, retry: { principals: many, targets: many, wallets: [] } },
        2
      );
      expect((await db.getState())?.retry.targets).toEqual(many);
      expect(await db.walletBindingAt(B)).toEqual({
        binding: row(B, 7),
        nextHeight: 12,
        chainId: '0xabc'
      });
      expect(await db.walletBindingAt(A)).toEqual({
        binding: null,
        nextHeight: 12,
        chainId: '0xabc'
      });
    });

    it('preserves stored metrics when no fresh chain TDH accompanies a level', async () => {
      expect(await db.consolidationKeyWidth()).toBeGreaterThanOrEqual(200);
      await inTx(async (conn) => {
        const state = await db.readIdentityState([A, B], ALICE, null, A, conn);
        const plan = planIdentity(
          {
            principalId: P,
            profileId: ALICE,
            handle: 'alice',
            wallets: [A, B],
            primary: A,
            doc: undefined,
            rep: 7,
            cic: 2,
            levelRaw: 507
          },
          state
        );
        expect(plan.identity.consolidation_key).toBe(AB);
        // Another loop's values in the plan: the existing row keeps its own.
        await db.applyIdentityPlan(
          {
            ...plan,
            identity: {
              ...plan.identity,
              tdh: 1,
              basetdh_rate: 9,
              xtdh: 7,
              xtdh_rate: 3
            }
          },
          1_000_000_050,
          77,
          conn,
          () => AFTER_SWITCH_ON
        );
      });
      const row = await sqlExecutor.oneOrNull<any>(
        `select tdh, basetdh_rate, xtdh, xtdh_rate, rep, cic, level_raw
         from ${IDENTITIES_TABLE} where consolidation_key = :key`,
        { key: AB }
      );
      expect(
        Object.fromEntries(Object.entries(row!).map(([k, v]) => [k, Number(v)]))
      ).toEqual({
        tdh: 500,
        basetdh_rate: 0,
        xtdh: 0,
        xtdh_rate: 0,
        rep: 7,
        cic: 2,
        level_raw: 507
      });
    });

    it('keeps help-bot credits however the category is written', async () => {
      await sqlExecutor.execute(
        `update ${RATINGS_TABLE} set matter_category = ' HELP6529 credits '
         where matter_category = :helpBot`,
        { helpBot: HELP_BOT_CREDIT_CATEGORY }
      );
      await inTx((conn) => db.replaceTargetRatings(ALICE, [], 1, conn));
      const rows = await sqlExecutor.execute<any>(
        `select matter_category from ${RATINGS_TABLE} where matter_target_id = :id`,
        { id: ALICE }
      );
      expect(rows.map((it: any) => it.matter_category)).toEqual([
        ' HELP6529 credits '
      ]);
    });

    it('replaces a target ratings but keeps help-bot credits', async () => {
      const result = await inTx((conn) =>
        db.replaceTargetRatings(
          ALICE,
          [
            {
              rater_profile_id: BOB,
              matter: 'REP',
              matter_category: 'Kind',
              rating: 4,
              rater_principal: P,
              height: 88
            },
            {
              rater_profile_id: BOB,
              matter: 'CIC',
              matter_category: 'CIC',
              rating: 2,
              rater_principal: P,
              height: 89
            }
          ],
          1_700_000_000_000,
          conn
        )
      );
      expect(result).toEqual({ inserted: 1, updated: 1, deleted: 1 });
      // The event log is the feed's: nothing is written to it here.
      const [events] = await sqlExecutor.execute<any>(
        `select count(*) as n from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}`
      );
      expect(Number(events.n)).toBe(0);
      const rows = await sqlExecutor.execute<any>(
        `select rater_profile_id, matter, matter_category, rating from ${RATINGS_TABLE}
         where matter_target_id = :id order by matter, matter_category`,
        { id: ALICE }
      );
      expect(rows).toEqual([
        {
          rater_profile_id: BOB,
          matter: 'CIC',
          matter_category: 'CIC',
          rating: 2
        },
        {
          rater_profile_id: BOB,
          matter: 'REP',
          matter_category: HELP_BOT_CREDIT_CATEGORY,
          rating: 10
        },
        {
          rater_profile_id: BOB,
          matter: 'REP',
          matter_category: 'Kind',
          rating: 4
        }
      ]);
    });

    it("keeps the given raters' rows it is not given", async () => {
      const result = await inTx((conn) =>
        db.replaceTargetRatings(
          ALICE,
          [
            {
              rater_profile_id: BOB,
              matter: 'REP',
              matter_category: 'Old',
              rating: 2,
              rater_principal: P,
              height: 91
            }
          ],
          1_700_000_000_000,
          conn,
          { keepRaters: [PLACE] }
        )
      );
      // BOB's Kind row goes (not given, not kept); PLACE's Old row stays.
      expect(result).toEqual({ inserted: 1, updated: 0, deleted: 1 });
      const rows = await sqlExecutor.execute<any>(
        `select rater_profile_id, matter_category, rating from ${RATINGS_TABLE}
         where matter_target_id = :id and matter = 'REP' order by matter_category, rater_profile_id`,
        { id: ALICE }
      );
      expect(rows.map((it: any) => [it.matter_category, it.rating])).toEqual(
        expect.arrayContaining([
          [HELP_BOT_CREDIT_CATEGORY, 10],
          ['Old', 1],
          ['Old', 2]
        ])
      );
      expect(rows).toHaveLength(3);
    });

    it('writes a rating event once per key and height, and fills profile ids', async () => {
      const row = (height: number, newRating: number) => ({
        height,
        block_time_ms: 1_764_000_000_000 + height,
        rater_principal: P,
        rater_profile_id: BOB,
        target_principal: Q,
        target_profile_id: ALICE,
        matter: 'REP' as const,
        matter_category: 'Kind',
        old_rating: 3,
        new_rating: newRating,
        total_after: newRating,
        origin: 'OPERATION',
        by_import: false,
        writer: 'tx:RATING_SET'
      });
      expect(
        await inTx((conn) =>
          db.insertRatingEvents([row(90, 4), row(91, 6)], 1, conn)
        )
      ).toBe(2);
      // A page read again: the same key and height are left as they are.
      await inTx((conn) =>
        db.insertRatingEvents([row(90, 5), row(92, 7)], 2, conn)
      );
      const events = await sqlExecutor.execute<any>(
        `select height, block_time_ms, new_rating, total_after, origin, by_import, writer, source
         from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE} order by height`
      );
      expect(
        events.map((it: any) => [
          Number(it.height),
          Number(it.new_rating),
          Number(it.total_after),
          it.origin,
          Number(it.by_import),
          it.writer,
          it.source
        ])
      ).toEqual([
        [90, 4, 4, 'OPERATION', 0, 'tx:RATING_SET', 'FEED'],
        [91, 6, 6, 'OPERATION', 0, 'tx:RATING_SET', 'FEED'],
        [92, 7, 7, 'OPERATION', 0, 'tx:RATING_SET', 'FEED']
      ]);
      expect(Number(events[0].block_time_ms)).toBe(1_764_000_000_090);
      // Ratings past 32 bits fit (bigint columns).
      await inTx((conn) =>
        db.insertRatingEvents(
          [{ ...row(94, 3_000_000_000), old_rating: -3_000_000_000 }],
          3,
          conn
        )
      );
      const [big] = await sqlExecutor.execute<any>(
        `select old_rating, new_rating from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
         where height = 94`
      );
      expect([Number(big.old_rating), Number(big.new_rating)]).toEqual([
        -3_000_000_000, 3_000_000_000
      ]);
      // A row without profiles, filled in once the principal is mapped.
      await inTx((conn) =>
        db.insertRatingEvents(
          [{ ...row(93, 1), rater_profile_id: null, target_profile_id: null }],
          50,
          conn
        )
      );
      await inTx((conn) => db.insertMapping(Q, ALICE, 'LEGACY', 1, conn));
      // Written before the window: left alone.
      expect(await db.fillRatingEventProfiles(51)).toEqual({
        filled: 0,
        after: null
      });
      expect(await db.fillRatingEventProfiles(50)).toEqual({
        filled: 1,
        after: null
      });
      const [filled] = await sqlExecutor.execute<any>(
        `select rater_profile_id, target_profile_id from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
         where height = 93`
      );
      expect([filled.rater_profile_id, filled.target_profile_id]).toEqual([
        null,
        ALICE
      ]);
    });

    it('finds the rating event rows already written, by their key', async () => {
      const row = (height: number, category = 'Kind') => ({
        height,
        block_time_ms: 0,
        rater_principal: P,
        rater_profile_id: BOB,
        target_principal: Q,
        target_profile_id: ALICE,
        matter: 'REP' as const,
        matter_category: category,
        old_rating: 0,
        new_rating: 1,
        total_after: 1,
        origin: 'OPERATION',
        by_import: false,
        writer: 'tx:RATING_SET'
      });
      await inTx((conn) =>
        db.insertRatingEvents([row(1), row(2, 'Fast')], 10, conn)
      );
      const asked = [
        row(1),
        row(1, 'Fast'),
        // Principals as the feed may give them: the table keeps them lower.
        { ...row(2, 'Fast'), rater_principal: P.toUpperCase() },
        { ...row(2, 'Fast'), matter: 'CIC' as const },
        row(3)
      ];
      expect(
        Array.from(
          await inTx((conn) => db.ratingEventsAlreadyWritten(asked, conn))
        ).sort((a, b) => a - b)
      ).toEqual([0, 2]);
      expect(
        await inTx((conn) => db.ratingEventsAlreadyWritten([], conn))
      ).toEqual(new Set());
    });

    it('undoes a step that fails to its savepoint, and the transaction goes on', async () => {
      const row = (height: number) => ({
        height,
        block_time_ms: 0,
        rater_principal: P,
        rater_profile_id: BOB,
        target_principal: Q,
        target_profile_id: ALICE,
        matter: 'REP' as const,
        matter_category: 'Kind',
        old_rating: 0,
        new_rating: 1,
        total_after: 1,
        origin: 'OPERATION',
        by_import: false,
        writer: 'tx:RATING_SET'
      });
      const error = new Error('step failed');
      const results = await inTx(async (conn) => {
        await db.insertRatingEvents([row(1)], 10, conn);
        const failed = await db.undoneOnFailure('step', conn, async () => {
          await db.insertRatingEvents([row(2)], 10, conn);
          throw error;
        });
        const passed = await db.undoneOnFailure('step', conn, async () => {
          await db.insertRatingEvents([row(3)], 10, conn);
        });
        return [failed, passed];
      });
      expect(results).toEqual([{ error }, null]);
      const heights = (
        await sqlExecutor.execute<any>(
          `select height from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE} order by height`
        )
      ).map((it: any) => Number(it.height));
      expect(heights).toEqual([1, 3]);
    });

    it('fills profile ids by primary key, a bounded number of ids a call, going on from where it got to', async () => {
      const row = (height: number) => ({
        height,
        block_time_ms: 0,
        rater_principal: P,
        rater_profile_id: null,
        target_principal: Q,
        target_profile_id: null,
        matter: 'REP' as const,
        matter_category: 'Kind',
        old_rating: 0,
        new_rating: 1,
        total_after: 1,
        origin: 'IMPORT',
        by_import: true,
        writer: 'system:IMPORT'
      });
      // Two rows written before the window, seven in it, and one with a
      // later id written before it (a clock that went back): left alone.
      await inTx((conn) => db.insertRatingEvents([row(1), row(2)], 10, conn));
      await inTx((conn) =>
        db.insertRatingEvents([3, 4, 5, 6, 7, 8, 9].map(row), 100, conn)
      );
      await inTx((conn) => db.insertRatingEvents([row(10)], 10, conn));
      const ids: number[] = (
        await sqlExecutor.execute<any>(
          `select id from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE} order by id`
        )
      ).map((it: any) => Number(it.id));
      const base = ids[0];
      expect(ids).toEqual(ids.map((_, i) => base + i));
      const unfilled = async () =>
        (
          await sqlExecutor.execute<any>(
            `select height from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
             where rater_profile_id is null order by id`
          )
        ).map((it: any) => Number(it.height));
      // Nothing mapped yet: nothing to fill, the whole window looked at.
      expect(await db.fillRatingEventProfiles(100)).toEqual({
        filled: 0,
        after: null
      });
      await inTx((conn) => db.insertMapping(P, BOB, 'LEGACY', 1, conn));
      // No time: nothing looked at, from the window's start next time.
      expect(
        await db.fillRatingEventProfiles(100, { inTime: () => false })
      ).toEqual({ filled: 0, after: base + 1 });
      expect(await unfilled()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      // From the place given, three ids a statement, to the window's end.
      expect(
        await db.fillRatingEventProfiles(100, {
          after: base + 4,
          chunk: 3,
          maxIds: 4
        })
      ).toEqual({ filled: 4, after: null });
      expect(await unfilled()).toEqual([1, 2, 3, 4, 5, 10]);
      // From the window's start, four ids a call at most: two statements.
      expect(
        await db.fillRatingEventProfiles(100, { chunk: 3, maxIds: 4 })
      ).toEqual({ filled: 3, after: base + 7 });
      expect(await unfilled()).toEqual([1, 2, 10]);
      expect(
        await db.fillRatingEventProfiles(100, { after: base + 7, chunk: 3 })
      ).toEqual({ filled: 0, after: null });
      // A place behind the window, or past its end, starts at its start.
      await inTx((conn) => db.insertMapping(Q, ALICE, 'LEGACY', 1, conn));
      expect(
        await db.fillRatingEventProfiles(100, { after: base - 1, chunk: 3 })
      ).toEqual({ filled: 7, after: null });
      expect(
        await db.fillRatingEventProfiles(100, { after: base + 100 })
      ).toEqual({ filled: 0, after: null });
      const targets = await sqlExecutor.execute<any>(
        `select height, target_profile_id from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE} order by id`
      );
      expect(
        targets.map((it: any) => [Number(it.height), it.target_profile_id])
      ).toEqual([
        [1, null],
        [2, null],
        ...[3, 4, 5, 6, 7, 8, 9].map((it) => [it, ALICE]),
        [10, null]
      ]);
    });

    it('keeps the rating ledger: values set and removed, totals by target', async () => {
      const key = (rater: string, category: string) => ({
        rater,
        matterCode: 1,
        targetKind: 1,
        target: Q,
        category
      });
      const kind = '0x' + '0c'.repeat(32);
      const other = '0x' + '0d'.repeat(32);
      await inTx((conn) =>
        db.writeRatingLedger(
          [
            { ...key(P, kind), value: 5, height: 10, stale: false },
            {
              ...key(W(5) + '0'.repeat(24), kind),
              value: -2,
              height: 11,
              stale: true
            },
            { ...key(P, other), value: 4, height: 12, stale: false }
          ],
          [],
          conn
        )
      );
      await inTx((conn) =>
        db.writeRatingLedger(
          [{ ...key(P, kind), value: 7, height: 13, stale: false }],
          // Removals go 500 a statement: two at once here.
          [key(P, other), key(W(5) + '0'.repeat(24), kind)],
          conn
        )
      );
      const ledger = await db.ratingLedgerOf([key(P, kind), key(P, other)]);
      expect(Array.from(ledger.values())).toEqual([
        { value: 7, height: 13, stale: false }
      ]);
      const totals = await db.ratingLedgerTotalsOf([
        { targetKind: 1, target: Q, matterCode: 1, category: kind },
        { targetKind: 1, target: Q, matterCode: 1, category: other }
      ]);
      expect(Array.from(totals.values())).toEqual([{ total: 7, stale: 0 }]);
      // Category names: one stored stays as it is.
      await inTx((conn) =>
        db.writeRatingCategories(
          [
            { id: kind, name: 'Kind' },
            { id: other, name: 'Other' }
          ],
          conn
        )
      );
      await inTx((conn) =>
        db.writeRatingCategories([{ id: kind, name: 'Changed' }], conn)
      );
      expect(
        await db.ratingCategoryNamesOf([kind, other, '0x' + '0e'.repeat(32)])
      ).toEqual(
        new Map([
          [kind, 'Kind'],
          [other, 'Other']
        ])
      );
      // A rebuild empties the ledger alone.
      await inTx((conn) => db.clearRatingLedger(conn));
      expect((await db.ratingLedgerOf([key(P, kind)])).size).toBe(0);
      expect((await db.ratingCategoryNamesOf([kind])).size).toBe(1);
      await inTx((conn) => db.clearRatingEvents(conn));
      expect((await db.ratingCategoryNamesOf([kind])).size).toBe(0);
    });

    it('replaces a wallet delegations and all pairs', async () => {
      const result = await inTx((conn) =>
        db.replaceWalletDelegations(
          A,
          [
            {
              block: 10,
              from_address: A,
              to_address: W(9),
              collection: W(8),
              use_case: 2,
              expiry: 64_060_588_800,
              all_tokens: true,
              token_id: 0
            },
            {
              block: 1_000_000_040,
              from_address: A,
              to_address: W(10),
              collection: W(8),
              use_case: 3,
              expiry: 1_900_000_000,
              all_tokens: false,
              token_id: 61
            }
          ],
          conn
        )
      );
      expect(result).toEqual({ written: 1, deleted: 1 });
      expect(await db.walletsWithDelegations()).toEqual([A]);
      await inTx((conn) =>
        db.replaceAllPairs([{ wallet1: A, wallet2: B }], 1_000_000_100, 1, conn)
      );
      const pairs = await sqlExecutor.execute<any>(
        `select wallet1, wallet2, confirmed, block from ${CONSOLIDATIONS_TABLE}`
      );
      expect(pairs).toEqual([
        expect.objectContaining({
          wallet1: A,
          wallet2: B,
          block: 1_000_000_100
        })
      ]);
      // The pairs of a wallet to keep stay; the others are replaced.
      await inTx((conn) =>
        db.replaceAllPairs([], 1_000_000_200, 2, conn, [B.toUpperCase()])
      );
      expect(
        await sqlExecutor.execute<any>(
          `select wallet1, wallet2 from ${CONSOLIDATIONS_TABLE}`
        )
      ).toEqual([{ wallet1: A, wallet2: B }]);
    });

    it('writes TDH and level together on mapped profiles, never over a later level', async () => {
      await inTx((conn) => db.insertMapping(P, ALICE, 'LEGACY', 1, conn));
      // PLACE's row isn't mapped: left alone.
      const before = await sqlExecutor.execute<any>(
        `select profile_id, tdh, rep, level_raw from ${IDENTITIES_TABLE} order by profile_id`
      );
      const alice = before.find((it: any) => it.profile_id === ALICE);
      await db.writeLevels(
        [
          { profile_id: ALICE, level_raw: 4321, tdh: 1234 },
          { profile_id: PLACE, level_raw: 9, tdh: 5 }
        ],
        100,
        25
      );
      const levels = async () =>
        await sqlExecutor.execute<any>(
          `select profile_id, tdh, rep, level_raw from ${IDENTITIES_TABLE} order by profile_id`
        );
      expect(await levels()).toEqual(
        before.map((it: any) =>
          it.profile_id === ALICE
            ? { ...alice, level_raw: 4321, tdh: 1234 }
            : it
        )
      );
      expect(await db.levelHeightOf(P)).toBe(100);
      expect(
        await sqlExecutor.execute(
          `select chain_tdh_day from ${IDENTITIES_TABLE} where profile_id=:id`,
          { id: ALICE }
        )
      ).toEqual([{ chain_tdh_day: 25 }]);
      // An older level isn't written; one as late is.
      await db.writeLevels([{ profile_id: ALICE, level_raw: 1, tdh: 0 }], 99);
      expect(
        (await levels()).find((it: any) => it.profile_id === ALICE).level_raw
      ).toBe(4321);
      expect(
        (await levels()).find((it: any) => it.profile_id === ALICE).tdh
      ).toBe(1234);
      await db.writeLevels(
        [{ profile_id: ALICE, level_raw: 5000, tdh: 0 }],
        100
      );
      expect(
        (await levels()).find((it: any) => it.profile_id === ALICE).tdh
      ).toBe(0);
      expect(
        (await levels()).find((it: any) => it.profile_id === ALICE).level_raw
      ).toBe(5000);
      // The feed's writes move the height on, never back.
      await inTx((conn) => db.setLevelHeight(P, 50, conn));
      expect(await db.levelHeightOf(P)).toBe(100);
      await inTx((conn) => db.setLevelHeight(P, 120, conn));
      expect(await db.levelHeightOf(P)).toBe(120);
      await db.writeLevels([], 1);
      // A relaunch takes every level height away.
      await inTx((conn) => db.clearLevelHeights(conn));
      expect(await db.levelHeightOf(P)).toBeNull();
      // A decision for an identity filed without a mapping is kept.
      expect(await db.founderDecisionOf(Q)).toBeNull();
      await db.founderDecided(Q, 'derived-id', 5);
      expect(await db.founderDecisionOf(Q)).toBe('derived-id');
      // A founder wait starts once and ends.
      expect(await db.founderWaitSince(P, 10)).toBe(10);
      expect(await db.founderWaitSince(P, 20)).toBe(10);
      await db.founderWaitDone(P);
      expect(await db.founderWaitSince(P, 30)).toBe(30);
    });

    it('takes the credits and xTDH out of rows off the chain, in chunks, keeping CIC', async () => {
      // Alice is mapped; PLACE's row isn't. Seeded ratings of ALICE: BOB's
      // Kind 3, PLACE's Old 1, BOB's credits 10. PLACE gets credits too.
      await inTx((conn) => db.insertMapping(P, ALICE, 'LEGACY', 1, conn));
      await sqlExecutor.execute(
        `insert into ${RATINGS_TABLE}
           (rater_profile_id, matter_target_id, matter, matter_category, rating, last_modified)
         values (:bob, :place, 'REP', ' help6529 credits ', 6, now()),
                (:bob, :place, 'REP', 'Kind', 4, now())`,
        { bob: BOB, place: PLACE }
      );
      await sqlExecutor.execute(
        `update ${IDENTITIES_TABLE} set rep = 10, cic = 3, tdh = 20, level_raw = 99
         where profile_id in (:ids)`,
        { ids: [ALICE, PLACE] }
      );
      const rowOf = async (profileId: string) =>
        (
          await sqlExecutor.execute<any>(
            `select rep, cic, tdh, level_raw from ${IDENTITIES_TABLE} where profile_id = :id`,
            { id: profileId }
          )
        ).map((it: any) => [
          Number(it.rep),
          Number(it.cic),
          Number(it.level_raw)
        ])[0];
      // A profile id left out (an identity waiting to be retried) is not
      // taken for one off the chain.
      expect(
        await db.fixRowsOffTheChain({ chunk: 1, leaveOut: [PLACE] })
      ).toEqual({ rep: 0, level: 0 });
      expect(await rowOf(PLACE)).toEqual([10, 3, 99]);
      // The levels alone: REP keeps its credits.
      expect(await db.fixRowsOffTheChain({ chunk: 1, repToo: false })).toEqual({
        rep: 0,
        level: 1
      });
      expect(await rowOf(PLACE)).toEqual([10, 3, 30]);
      expect(await db.fixRowsOffTheChain({ chunk: 1 })).toEqual({
        rep: 1,
        level: 1
      });
      // PLACE: REP 4 without the credits, CIC kept, level 4 + 20.
      expect(await rowOf(PLACE)).toEqual([4, 3, 24]);
      // Alice is a chain identity: the mirror's, left alone.
      expect(await rowOf(ALICE)).toEqual([10, 3, 99]);
      expect(await db.fixRowsOffTheChain({ chunk: 1 })).toEqual({
        rep: 0,
        level: 0
      });
      // A row without a profile gets its level too, a chunk at a time.
      await sqlExecutor.execute(
        `insert into ${IDENTITIES_TABLE}
           (consolidation_key, profile_id, primary_address, handle, normalised_handle,
            tdh, rep, cic, level_raw, xtdh, produced_xtdh, granted_xtdh, xtdh_rate, basetdh_rate)
         values (:key, null, :key, null, null, 7, 2, 0, 50, 41, 0, 0, 0, 0)`,
        { key: W(60) }
      );
      const first = await db.fixLevelsOffTheChain({
        after: '',
        chunks: 1,
        chunk: 1
      });
      expect(first.after).not.toBeNull();
      let level = first.level;
      let after = first.after;
      while (after !== null) {
        const step = await db.fixLevelsOffTheChain({
          after,
          chunks: 1,
          chunk: 1
        });
        level += step.level;
        after = step.after;
      }
      expect(level).toBe(1);
      const [nullRow] = await sqlExecutor.execute<any>(
        `select level_raw from ${IDENTITIES_TABLE} where consolidation_key = :key`,
        { key: W(60) }
      );
      expect(Number(nullRow.level_raw)).toBe(9);
    });

    it('keeps first bindings, regroups to re-key and mapped profile ids', async () => {
      // A run saves the mirror's state (the chain, then the placeholders'
      // listing) before any step that records or reads first bindings, and
      // firstBindingOf reads the bindings' place from that row.
      await db.saveState(
        {
          next_height: null,
          sync_from_height: null,
          sync_phase: null,
          sync_after: null,
          last_full_sync_at: null,
          bindings_next_height: null,
          chain_id: 'chain',
          placeholders_at: 1,
          bindings_exact: false,
          levels_tdh_day: null,
          level_sweep_day: null,
          level_sweep_after: null,
          levels_day_height: null,
          sync_use_case: null,
          sync_wallet_after: null,
          pin_floor: null,
          off_chain_after: null,
          events_next_height: null,
          events_rebuild_height: null,
          events_rebuild_after: null,
          events_gone_at: null,
          events_stuck_runs: 0,
          retry: NO_RETRY
        },
        1
      );
      await inTx((conn) =>
        db.recordFirstBindings(
          [
            { wallet: A, principal_id: P, height: 3 },
            { wallet: B, principal_id: Q, height: 4 }
          ],
          conn
        )
      );
      // A wallet keeps its first.
      await inTx((conn) =>
        db.recordFirstBindings(
          [{ wallet: A, principal_id: Q, height: 9 }],
          conn
        )
      );
      expect(await db.firstBindingOf(A)).toEqual({
        first: { wallet: A, principal_id: P, height: 3 },
        exact: false,
        nextHeight: null
      });
      expect((await db.firstBindingOf(C)).first).toBeNull();
      await inTx((conn) => db.clearWalletBindings(conn));
      expect((await db.firstBindingOf(A)).first).toBeNull();

      await inTx((conn) => db.queueRegroups([A, B], 10, conn));
      await inTx((conn) => db.queueRegroups([B], 20, conn));
      expect(await db.pendingRegroups(10)).toEqual([A, B]);
      expect(await db.pendingRegroups(1)).toEqual([A]);
      // A batch taken up and not finished is counted; the next one, half
      // of it, is all that is counted then; one finished clears it.
      await db.regroupsStarted([A, B], 12);
      expect(await db.unfinishedRegroups()).toBe(2);
      await db.regroupsStarted([A], 13);
      expect(await db.unfinishedRegroups()).toBe(1);
      await db.regroupsStarted([A, B], 14);
      // B was queued again after the re-keying began: it stays.
      await db.regroupsDone([A, B], 15);
      expect(await db.pendingRegroups(10)).toEqual([B]);
      expect(await db.unfinishedRegroups()).toBe(0);

      await inTx((conn) => db.insertMapping(P, ALICE, 'LEGACY', 1, conn));
      expect(await db.profileIdsOfPrincipals([P.toUpperCase(), Q])).toEqual(
        new Map([[P, ALICE]])
      );
    });
  }
);

const DUPLICATED = '00000000-0000-4000-8000-000000000d11';
const HOLDER = '00000000-0000-4000-8000-000000000d22';
const CLAIMER = '00000000-0000-4000-8000-000000000d33';

describeWithSeed(
  'IdentityChainMirrorDb with two profiles rows for one profile id',
  [
    withProfiles([
      aProfile({
        external_id: DUPLICATED,
        handle: 'handle-one',
        primary_wallet: W(0x11)
      }),
      aProfile({
        external_id: DUPLICATED,
        handle: `id-${W(0x11)}`,
        primary_wallet: W(0x11)
      }),
      // The holder's stray row holds the holder's own placeholder.
      aProfile({
        external_id: HOLDER,
        handle: 'handle-two',
        primary_wallet: W(0x22)
      }),
      aProfile({
        external_id: HOLDER,
        handle: `id-${W(0x22)}`,
        primary_wallet: W(0x22)
      }),
      aProfile({
        external_id: CLAIMER,
        handle: 'handle-three',
        primary_wallet: W(0x33)
      })
    ])
  ],
  () => {
    const handlesOf = async (profileId: string) =>
      (
        await sqlExecutor.execute<{ normalised_handle: string }>(
          `select normalised_handle from ${PROFILES_TABLE}
           where external_id = :profileId order by normalised_handle`,
          { profileId }
        )
      ).map((it) => it.normalised_handle);
    const view = (profileId: string, handle: string, wallet: string) => ({
      principalId: P,
      profileId,
      handle,
      wallets: [wallet],
      primary: wallet,
      doc: undefined,
      rep: 0,
      cic: 0,
      levelRaw: null
    });

    it('reads every row of the profile id and throws before any write', async () => {
      const error = await inTx((conn) =>
        db.readIdentityState([W(0x11)], DUPLICATED, 'handle-one', W(0x11), conn)
      ).catch((it: unknown) => it);
      expect(error).toBeInstanceOf(DuplicateProfileRowsError);
      expect((error as DuplicateProfileRowsError).profileId).toBe(DUPLICATED);
      // The parked check reads the same fingerprint.
      expect(
        (await db.profileRowsFingerprints([DUPLICATED])).get(DUPLICATED)
      ).toBe((error as DuplicateProfileRowsError).fingerprint);
      expect(await handlesOf(DUPLICATED)).toEqual([
        'handle-one',
        `id-${W(0x11)}`
      ]);
    });

    it("releases a handle from a holder whose stray row holds the holder's placeholder", async () => {
      await inTx(async (conn) => {
        const state = await db.readIdentityState(
          [W(0x33)],
          CLAIMER,
          'handle-two',
          W(0x33),
          conn
        );
        // id-<its primary wallet> is held by the holder's own other row.
        expect(state.handleHolder).toEqual({
          external_id: HOLDER,
          normalised_handle: 'handle-two',
          releaseHandle: `id-${HOLDER}`
        });
        await db.applyIdentityPlan(
          planIdentity(view(CLAIMER, 'handle-two', W(0x33)), state),
          1_000_000_050,
          77,
          conn,
          () => AFTER_SWITCH_ON
        );
      });
      expect(await handlesOf(CLAIMER)).toEqual(['handle-two']);
      // Only the row that held the handle moved; the stray row stays.
      expect(await handlesOf(HOLDER)).toEqual([
        `id-${HOLDER}`,
        `id-${W(0x22)}`
      ]);
    });

    it('updates only the row it read', async () => {
      // As read before the stray row came (now readIdentityState refuses
      // the profile id): the update must not reach the stray row.
      const state: CurrentIdentityState = {
        rows: [],
        walletsByKey: {},
        profile: {
          external_id: DUPLICATED,
          handle: 'handle-one',
          normalised_handle: 'handle-one',
          primary_wallet: W(0x11),
          pfp_url: null,
          banner_1: null,
          banner_2: null,
          website: null,
          classification: null,
          sub_classification: null
        },
        handleHolder: null,
        placeholderTaken: false
      };
      await inTx((conn) =>
        db.applyIdentityPlan(
          planIdentity(view(DUPLICATED, 'handle-four', W(0x11)), state),
          1_000_000_050,
          77,
          conn,
          () => AFTER_SWITCH_ON
        )
      );
      expect(await handlesOf(DUPLICATED)).toEqual([
        'handle-four',
        `id-${W(0x11)}`
      ]);
    });
  }
);
