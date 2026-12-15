# Chain polls: count the reserved metadata keys before the deploy

From the release that shows polls made on the 6529 chain, two drop metadata
keys are reserved: `chain_poll` and `chain_poll_document`
(`src/drops/chain-poll-pointer.ts`). No response shows a row with either key,
compared exactly, and the waves chain mirror reads them as a poll's pointer.
Before that release reaches production, a person with read access to the
production database counts the rows that already use them.

1. Connect with a read-only login, to a read replica if there is one; if not, run it off-peak. The count writes nothing, but it can read much of `drops_metadatas`.
2. Run:

   ```sql
   select data_key, count(*) as rows_found, count(distinct drop_id) as drops_found
     from drops_metadatas
    where data_key in ('chain_poll', 'chain_poll_document')
      and cast(data_key as binary) in ('chain_poll', 'chain_poll_document')
    group by data_key;
   ```

   The first condition lets an index on `data_key` narrow the rows. The second keeps only the exact spelling, as the API's hiding does.

3. No rows back: go on with the deploy.
4. Any rows back: hold the deploy and send the counts, not the values, to the
   backend owner. Those rows would stop showing in responses after the deploy.
