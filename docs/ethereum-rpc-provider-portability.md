# Ethereum RPC Provider Portability

Status: Foundation [BE #1985](https://github.com/6529-Collections/6529seize-backend/pull/1985)
merged on 2026-09-21. Remaining backend implementation is included in
[BE #1979](https://github.com/6529-Collections/6529seize-backend/pull/1979).
No backend deployment is established by this record.

This is the cross-repository decision and backend execution record. Frontend
implementation merged in [FE #3911](https://github.com/6529-Collections/6529seize-frontend/pull/3911)
on 2026-09-15. Its [execution record](https://github.com/6529-Collections/6529seize-frontend/blob/7c48047f3281c010825ed7d8c8ca9213475a58da/ops/workstreams/ethereum-rpc-provider-portability/README.md)
owns frontend rollout details; merge does not prove production deployment.

## Decision and delivery

Make ordinary application Ethereum mainnet reads provider-neutral using one
server-only `ETHEREUM_RPC_URL`. Initially keep it pointed at Alchemy. Later
replace that value and restart/redeploy affected services without application
code changes, after qualifying the replacement RPC.

The original delivery plan was a docs-only parent plus three implementation
PRs. At the user's request, the two remaining implementation parts are now
combined in existing #1979 after the merged foundation #1985. #1979 is no longer
a docs-only PR.

| Work | Delivery |
| --- | --- |
| Configuration, URL validation, lazy shared provider and environment-loader coverage | Merged BE #1985; originally unused, no runtime switch |
| Ordinary callers, mixed indexing split, trace isolation and obsolete-helper removal | BE #1979, this implementation |
| Frontend unused Alchemy facade removal | Merged [FE #3915](https://github.com/6529-Collections/6529seize-frontend/pull/3915) |
| Frontend server-only ordinary RPC and address-type resolution | Merged FE #3911 |

## Implemented backend boundary

- `getEthereumRpcProvider(chainId)` is the shared ethers provider. Existing
  `getRpcProvider(network)` delegates to it. Providers are lazy, cached by chain
  and URL, and recreated when destroyed. Unsupported chains and absent/invalid
  URLs fail explicitly, without deriving an Alchemy URL.
  Shared providers are process-owned: consumers must not destroy them. No
  production caller currently destroys the shared ordinary provider, so the
  marketplace singleton can retain its reference. CMS ENS destroys only its
  isolated `createEthereumRpcProvider()` instance; NFT-link resolution owns a
  separate `NFT_INDEXER_RPC` provider. Test teardown destruction does not run in
  production. Callers needing per-request cleanup must use an isolated provider.
- `EthereumRpcClient` contains the former ordinary compatibility methods:
  blocks, logs, transactions, receipts and forward ENS. It retains transient
  retries, missing-block errors, nullable transaction/receipt results, bigint
  values, numeric timestamps and the existing `logIndex` result shape.
  The compatibility client retains a ceiling of ten transient retries: the
  previous application factory, NFT-history and TDH clients supplied
  `ALCHEMY_SETTINGS.maxRetries = 10`, and NextGen explicitly supplied ten.
  The local Alchemy class's fallback of three was not those callers' effective
  setting. Persistent transient failures can still incur the existing retry
  latency; this is not a new three-to-ten increase.
  This wrapper applies only to former `Alchemy.core` compatibility calls:
  delegations, NFT history, historic TDH, TDH's final block timestamp, NextGen,
  subscriptions and forward ENS (including identity/drop resolution). Former
  bare `JsonRpcProvider` callers remain on `getEthereumRpcProvider()` or
  `getRpcProvider()`, not `EthereumRpcClient`, so they gain no application-level
  retry wrapper. In particular, TDH's timestamp-search block reads still use
  the bare provider; only its formerly retrying final timestamp uses the client.
- Provider-neutral network identifiers and response types now live under
  `src/ethereum-rpc/`. Existing identifier strings remain unchanged for
  persisted/configuration compatibility; they do not select a vendor.
- Contract reads, code, balances, wallet/CMS signatures, NextGen validation,
  marketplace reads and simulations use the canonical URL. CMS forward ENS
  retains an isolated 1.5-second transport/4-second overall deadline,
  one transport attempt, disabled CCIP reads, one-minute cache and owned
  destruction. Marketplace batch preflight keeps its bounded raw HTTP transport
  and checks `eth_chainId` before sending stored transaction data.
  The shared marketplace provider deliberately retains ethers' network checks
  instead of its former `staticNetwork: true` shortcut. This adds `eth_chainId`
  traffic and possible latency, including later checks, in exchange for rejecting
  a misconfigured or changed endpoint. The marketplace singleton and provider
  cache are reused; there is no new provider per request. Compare marketplace
  read/simulation latency during staging; do not disable chain verification to
  hide a slow endpoint.
  Batch preflight's per-request `eth_chainId` check remains inside the existing
  12-second abortable deadline. Measure end-to-end preflight latency during
  staging and qualification of the production RPC; those live measurements
  remain pending. Do not cache away the check or enlarge the deadline merely
  to conceal endpoint latency.
- Reverse ENS first uses ethers lookup, then the Universal Resolver on the
  **same** configured endpoint. The previous hard-coded 6529 ordinary fallback
  is removed; lookup misses/errors still yield no name. Configuration failures
  remain explicit. The Universal Resolver call requests CCIP-Read, but the
  shared provider disables it (`disableCcipRead`), so off-chain primary names
  are resolved only by ENS refresh's isolated provider and its public-network
  gateway transport. `createEthereumRpcProvider` callers opt in explicitly.
- NFT history, transactions, NextGen and subscription discovery keep indexed
  calls on Alchemy while ordinary reads use the shared boundary. Pagination,
  finality gaps, checkpoints, receipt reconciliation and value conversions are
  preserved.
- `src/alchemy-sdk.ts` is still an active **local** indexed compatibility
  module, not the published Alchemy SDK. It now exposes only indexed transfers
  and NFT REST capabilities. Its standard RPC methods and the Alchemy-derived
  `getRpcUrl*` helpers are removed.

## Bounded internal-error retries for NFT and NextGen loops

`nftsLoop` URI discovery/refresh and `nextgenContractLoop` ordinary RPC reads
opt into `withTransientRpcRetry`. It recognizes the observed JSON-RPC
`-32000: Internal error`, including ethers' `error` and `info.error` envelopes.
This response can be delivered with HTTP 200 and can appear as either
`UNKNOWN_ERROR` or `CALL_EXCEPTION: missing revert data`.

The helper allows three retries after delays of 250 ms, 750 ms and 2 seconds,
each with up to 20% additional jitter. Deliberate waiting is capped at 3.6
seconds per read; RPC request time and existing transport retries are separate.
Warnings record the operation, retry number and delay, and an info event records
successful recovery. Error text, provider URLs and call payloads are omitted.
Exhaustion preserves the original error and existing caller failure handling.
Decoded contract reverts and unrecognized errors are not retried.

Only individual reads are retried. NextGen transaction writes and checkpoints
are not replayed by this helper. The default RPC client, indexed Alchemy calls,
transaction submission, schema and API contracts are unchanged. Deploy
`nftsLoop`, then `nextgenContractLoop`, sequentially in each environment; neither
requires a new dependency deployment. No frontend deployment is required.

## Explicit retained dependencies and exceptions

This is ordinary-RPC portability, not complete removal of Alchemy.

| Capability | Policy after #1979 |
| --- | --- |
| Alchemy NFT REST and `alchemy_getAssetTransfers` | Remain Alchemy-specific and require `ALCHEMY_API_KEY`; retry and pagination contracts unchanged |
| Non-standard `trace_transaction` (one transaction's traces, never the whole block's) | Isolated in `trace-provider.ts`. Alchemy by default; existing mainnet 6529-first consumers retain Alchemy fallback. Ordinary transactions/receipts always use the canonical RPC |
| Trace failure | Preserve the existing empty-internal-transfers failure behavior and per-invocation cache eviction; can leave trace-derived value attribution incomplete. No ordinary-provider fallback is attempted |
| `NFT_INDEXER_RPC` | Retained as the independent bulk external-indexing and NFT-link capacity boundary, including its specialized resolution deadlines/transport. Changing `ETHEREUM_RPC_URL` does not change it |
| Legacy API-root AWS Managed Blockchain `/rpc` | Removed, including `/rpc/test` and sub-paths; requests receive the normal 404 response. No frontend/backend caller or production `/rpc` request was found in the October 5–12, 2026 observation window. `rpc1.6529.io` is a separate endpoint that this repository does not deploy; app-wallet fallback and mainnet tracing (`src/ethereum-rpc/trace-provider.ts`) still use it. The `rpcProxy` Lambda is not in this repository's deploy catalog and is no longer in the production monitoring inventory; see [operational monitoring](../ops/monitoring/README.md) |
| Browser wallets and transaction submission | Outside this server-read migration; wallet-selected transports remain unchanged |

The retained bulk indexer already accepts a provider-neutral URL. Consolidating
its traffic into the ordinary provider would be a separate capacity/operational
decision, not necessary to remove Alchemy-derived ordinary URLs.

Tracing is not guaranteed by standard Ethereum JSON-RPC. Do not repoint traces
implicitly when replacing the ordinary URL. Existing Alchemy trace and indexed
credentials must remain available; no new trace configuration is introduced.

## Configuration

| Chain | Chain ID | Server-only setting |
| --- | --- | --- |
| Ethereum mainnet | 1 | `ETHEREUM_RPC_URL` |
| Sepolia | 11155111 | `ETHEREUM_SEPOLIA_RPC_URL` |
| Goerli compatibility | 5 | `ETHEREUM_GOERLI_RPC_URL` |

Use complete HTTP(S) endpoint URLs, initially the appropriate Alchemy endpoint.
Treat the entire value as a secret. Do not put URL values in reports or logs;
validation errors contain setting names only. Ethers checks the expected chain,
without `staticNetwork`. Construction alone does not qualify the endpoint.

Mainnet configuration is now **required when migrated callers run**. Merely
having `ALCHEMY_API_KEY` no longer enables those reads or marketplace capability
gates. Keep that key for API NFT proxy/Rememes validation, NFT history,
transaction/NextGen/subscription indexing, `rememesLoop` and Alchemy tracing.
Do not remove a shared key from staging or production.

Testnet URLs are needed only for enabled corresponding paths: NextGen,
structured-wallet/CMS signatures, subscriptions (Sepolia) and supported
delegation paths. Never reuse the mainnet URL for testnet. Goerli exists for
code compatibility, not as a claim that a live RPC is available. Hoodi and
unknown chains are rejected by the RPC factory.

### Existing runtime secret delivery

- Lambda loops load all keys from regional Secrets Manager `prod/lambdas`
  through `doInDbContext` / `prepEnvironment`.
- Staging uses `eu-west-1`; production uses `us-east-1`. Despite the shared
  secret ID, these are independent regional records.
- API uses that loader when `API_LOAD_SECRETS=true`. Otherwise supply the URL
  through the API's established runtime environment. Verify the deployed mode.
- Local runs use repository-root `.env.<NODE_ENV>`; the API-folder sample is
  reference only. Existing process values override dotenv; loaded shared-secret
  values override matching process values.
- No additional GitHub Actions secret, per-service Serverless field or
  shared-loader change is required by this implementation.

The user reported adding the mainnet URL in staging and production before this
implementation. Deployed values and endpoint behavior have **not** been verified
by this task. Do not infer runtime readiness from that report alone.

## Affected services and deployment order

The source-derived inventory includes indirect ordinary-provider consumers.
Use the following rollout order after configuration verification; there are no
new schema or cross-service contract dependencies in this change. Existing
deployment prerequisites still apply, but do not redeploy unrelated services
merely to align SHAs.

| Order | Service | Affected behavior |
| --- | --- | --- |
| 1 | `api` | ENS/identity/drop resolution, contract-wallet and CMS signatures, NextGen validation, marketplace/collect reads and capability gates |
| 2 | `discoverEnsLoop` | New-wallet reverse ENS |
| 3 | `refreshEnsLoop` | Reverse ENS refresh |
| 4 | `delegationsLoop` | Blocks, logs, transactions and ENS |
| 5 | `nftsLoop` | Edition-size contract reads |
| 6 | `nftHistoryLoop` | Blocks, transactions and receipts alongside indexed transfers |
| 7 | `transactionsLoop` | Transactions, receipts, ENS and isolated traces alongside indexed transfers |
| 8 | `nextgenContractLoop` | Blocks, logs, transactions, receipts, ENS, contract reads and isolated traces alongside indexed transfers |
| 9 | `tdhLoop` | Block/timestamp lookup |
| 10 | `subscriptionsTopUpLoop` | Head and checkpoint timestamps alongside indexed top-ups |
| 11 | `mintAnnouncementsLoop` | Manifold contract reads |
| 12 | `artCurationNftWatchLoop` | Contract reads |
| 13 | `populateHistoricConsolidatedTdh` | Historical block timestamps |

External collection indexing, NFT-link resolver/refresher and the legacy proxy
retain their own endpoints. `rememesLoop` remains indexed-only. These do not
need deployment solely for an import-only move of neutral network types.
Frontend rollout remains independent; no frontend change or deployment is
required for this backend PR.

## Rollout, verification and rollback

1. Verify mainnet URL presence and API loading mode for each target environment,
   without logging secrets. Provision testnet URLs before exercising those paths.
   Verify retained `ALCHEMY_API_KEY` availability for `transactionsLoop` and
   `nextgenContractLoop`: missing trace credentials preserve ordinary reads but
   degrade trace-derived attribution to empty internal transfers.
   Before deploying API/NextGen/subscription consumers, inspect the effective
   `NEXTGEN_CHAIN_ID` and `SUBSCRIPTIONS_CHAIN_ID` in both staging and production,
   including shared secrets and any process overrides. NextGen accepts unset
   or empty (mainnet), `1`, `11155111`, or legacy `5`; subscriptions accept unset
   or empty (mainnet), `1`, or `11155111`. Correct unsupported or malformed
   values to the intended supported chain and verify its corresponding RPC URL;
   never change an intended testnet to mainnet merely to pass this check.
   Unknown values now fail closed instead of silently selecting mainnet.
   Record these non-secret chain IDs during rollout. This task has not inspected
   deployed values; configuration verification remains a rollout prerequisite.
2. Merge and deploy only under separate explicit authorization. Start with
   staging and the ordered affected services above; no deploy is part of this
   implementation work itself.
3. Verify API ENS/identity resolution, an EIP-1271 contract-wallet check,
   NextGen validation and marketplace reads/preflight. Test ordinary block,
   receipt, log and contract reads with the configured endpoint. Missing or
   wrong-chain configuration must not silently select Alchemy or mainnet.
   During `discoverEnsLoop` and `refreshEnsLoop` rollout, compare reverse ENS
   results for a fixed sample of previously resolving wallets before and after
   deployment. Watch for increased null results or lost names even if the loops
   report no errors: removing the hidden 6529 endpoint fallback can silently
   reduce coverage. Investigate the configured provider before promoting if
   that sample regresses.
   Count the `ENS_LOOKUP` info-level `[ENS_UNIVERSAL_RESOLVER]` events by
   `OUTCOME=hit`, `miss`, and `error` to track fallback use and results. Each
   fallback attempt emits one outcome without wallet/name/endpoint/raw-error data.
   Error outcomes also include an allowlisted `CATEGORY` for known resolver
   reverts, off-chain failures, transport errors, or `UNKNOWN`; contract reverts
   such as `REVERSE_ADDRESS_MISMATCH` do not by themselves indicate an RPC outage.
   Primary successes emit no fallback event. These logs complement the fixed
   wallet sample, not an automatic alert or a replacement for coverage testing.
4. Check worker ingestion progress and errors, NFT history/transaction receipt
   consistency, NextGen logs and subscription checkpoints. Confirm colocated
   Alchemy indexed calls still work and trace-derived attribution remains
   consistent. Do not run a historical backfill just for validation.
5. Promote only after the authorized staging assessment. Restart/redeploy
   affected processes because warm secrets and provider caches persist.
6. Later, qualify a replacement such as `rpc1.6529.io` for chain ID, historical
   state/archive depth, log range limits, rate limits, latency, batch behavior,
   standard methods and production load. Archive depth is required: the
   delegations loop reads each registration's expiry with `eth_call` at the
   event block. Change only `ETHEREUM_RPC_URL` for the ordinary mainnet
   boundary; separately manage the exceptions above.
7. Roll back a provider switch by restoring the prior URL and restarting affected
   services. To roll back the code, redeploy the previous service artifacts with
   their old credentials intact. **Do not remove the new URL while migrated
   code is running.**

## Acceptance evidence and remaining operational work

Implementation coverage exercises provider URL/chain selection, missing/invalid
configuration, network mismatch, retry limits, nulls/bigints/log shape,
ENS fallback, bounded CMS resolution, contract signatures, marketplace
preflight and mixed indexing. Subscription tests cover pagination, deduplication,
checkpoint timestamps and failure without checkpoint advancement. Transaction
tests cover ordinary/trace isolation and trace fallback.

Live endpoint qualification and staging/production service verification remain
operational work; mocked tests do not prove deployment or provider capabilities.
No public API schema, database entity, queue, workflow or dependency changes
are required. `ALCHEMY_API_KEY`, `NFT_INDEXER_RPC` and the legacy proxy remain
explicitly outside the single ordinary-mainnet-URL replacement promise.
