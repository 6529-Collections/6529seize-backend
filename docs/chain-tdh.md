# Serving daily TDH from 6529chain

A profile's TDH comes from its finalized chain level. An unlinked wallet uses its own chain wallet amount. The backend never substitutes an old four-wallet calculation for missing credit. The identity mirror stores chain levels for indexed reads. Check the level day as well as the amount when comparing a profile with search.

## One day at a time

The delegations loop follows the latest published TDH day independently of the profile mirror. It pins the network and height, walks the cutoff membership, identity, wallet and card lists, checks page stamps, counts, duplicates, references and sums, and replaces the four `chain_tdh_*` tables in one transaction. The API trusts the configured chain gateway. These checks do not independently validate consensus.

A change to wallet membership after the cutoff does not reassign the day's card credit. Card votes use the principal recorded at that cutoff. The next complete daily snapshot can change it. A card belongs to a group. When several wallets share a group, the wallet response leaves the per-collection and seasonal allocation unavailable. It cannot attribute the whole group's amount to each wallet. The wallet total still comes from the wallet list.

A failed or incomplete refresh leaves the last complete day in place and retries on the next scheduled pass. A missing day returns a service error on reads that require that index. Check the UTC date given by the Unix day number times 86,400 seconds. A delayed daily publication and a lagging profile sweep are separate conditions. A sweep updates indexed identities in batches, so compare equal days before investigating an amount difference. The first publication requests a new sweep if that day was already in the mirror before the date field existed. Daily vote adjustments and the completion event wait for the current UTC day in both indexes and a finished sweep.

Legacy history, exports, unboosted statistics, rates and bonus details are separate from credited balances. They cannot grant access or supply missing daily credit. The wallet response withholds the supplementary boost if its cutoff block or credited total differs from the chain. The validator does not yet publish every supporting detail. Preserve historical rows. Saved mixed and xTDH thresholds count TDH alone. A retired grant cannot confer access. Independent address or other permitted routes still apply. The retired token list returns an empty page to cached clients and echoes a valid page number. This is the one compatibility exception because earlier clients request the list alongside ordinary holdings. Other retired reads refuse requests.

## Production checks

1. Run schema synchronization before the delegations loop. The four daily tables start empty. Allow the scheduled loop to fetch and publish a day before deploying readers.
2. Check the publication on the writer and the read path. Confirm the network, height, day, roots, counts and totals against the same finalized manifest. Run the following in a consistent read. Counts must match the header and both sums must equal its total. Individual wallet amounts and group amounts have different meanings.
3. Compare a linked profile, an unlinked wallet and a shared group with the corresponding chain reads. Check profile search after the mirror's day sweep. Confirm that an unavailable split stays empty and an archived grant cannot qualify a member.
4. If the lists are incomplete or the totals disagree, hold reader deployment. Check the gateway, time budget and database errors, then wait for the scheduled retry. Never edit credit or delete the last good day to force a refresh. Roll back code through the normal release workflow if needed and preserve the snapshot and historical data.

```sql
SELECT d.day, d.network, d.height, d.wallet_root, d.token_root,
       d.wallet_count, (SELECT COUNT(*) FROM chain_tdh_wallet WHERE day = d.day) AS wallets,
       d.token_count, (SELECT COUNT(*) FROM chain_tdh_card WHERE day = d.day) AS cards,
       d.total_tdh, (SELECT SUM(boosted_tdh) FROM chain_tdh_group WHERE day = d.day) AS group_total,
       (SELECT SUM(tdh) FROM chain_tdh_card WHERE day = d.day) AS card_total
FROM chain_tdh_day d WHERE d.id = 1;
```
