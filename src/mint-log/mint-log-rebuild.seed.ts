import {
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { saveDistributionPhotos } from '@/api/distribution-photos/api.distribution_photos.db';
import {
  insertAutomaticAirdropsForPhase,
  populateDistribution,
  populateDistributionNormalized
} from '@/api/distributions/api.distributions.service';
import { upsertMintingClaimActionAndGetResponse } from '@/api/minting-claims/minting-claim-actions.api.service';
import {
  persistAllowlist,
  persistCollectionBurn
} from '@/api/nextgen/nextgen.routes';
import { splitAllowlistResults } from '@/api/subscriptions/api.subscriptions.allowlist';
import {
  MEMES_CONTRACT,
  REMEMES_UPLOADS,
  ROYALTIES_UPLOADS_TABLE
} from '@/constants';
import {
  fetchMaxTransactionByBlockNumber,
  persistRememesUpload,
  persistRoyaltiesUpload
} from '@/db';
import { addRememe } from '@/db-api';
import { writeClosedMemesMintStats } from '@/memes-mint-stats/memes-mint-stats.rebuild';
import { mintingClaimsDb } from '@/minting-claims/minting-claims.db';
import { sqlExecutor } from '@/sql-executor';
import { updateDistributionMints } from '@/transactionsProcessingLoop/distribution';
import { distributionCursorBlock } from './mint-log-inputs';
import { mintCard } from './mint-log-parts';
import { logPublicationReceipt } from './mint-log-receipts';
import {
  PROBE_MAIN_STAGE_WAVE,
  PROBE_PHASE_WALLETS
} from './mint-log-rebuild.ids';
import { chainHeadTime } from './mint-log-rebuild.chain-clock';
import { seedCollaboration } from './mint-log-rebuild.seed-collab';
import { assertLatestDropTimes } from './mint-log-rebuild.seed-rows';
import { mintLogRecorder, MintWriteSpec } from './mint-log-recorder';
import {
  MintCardRef,
  MintLogKind,
  NEXTGEN_CARD_CONTRACT,
  REMEMES_CARD_CONTRACT
} from './mint-log.types';

/**
 * The rebuild check's seed for the mint area: the probe fixture
 * (`src/rebuild/manifests/probe-fixture.ts`: wallets 0x..01 and 0x..02, meme
 * cards 1 and 2), reached the way production reaches it, through the
 * minting writers with the mint log off:
 * 1. card 1, a rememe on contract 0x..04 and a royalties upload, then card
 *    1's photos and a second claim action, card 2 whole, a rememe on
 *    0x..03, an upload of each kind, NextGen collection 1's phase and
 *    collection 2's burn phase and burn registration, and a Main Stage
 *    artwork's collaboration invitation and its acceptance
 *    (mint-log-rebuild.seed-collab.ts), each through the mint log's
 *    recorder, which runs it unlogged while neither FEATURE_MINT_LOG_SHADOW
 *    nor FEATURE_MINT_LOG_PRIMARY is on;
 * 2. what other writers keep: mint stats (the NFT loop's writer, for every
 *    mint in the NFT index that has closed on the chain's clock) and the
 *    minted counts (the transactions loop's distribution pass, which also
 *    sets its cursor).
 * The minting tables are not rebuilt (mint.chain, planned, will rebuild
 * them from the 6529 chain), so a run keeps these rows and both probe
 * passes read the same ones.
 *
 * No seed turns the subscriptions' identity switch on yet. Once one does,
 * the phase split here journals `subs` record log entries: this seed
 * doesn't close them and the publish seed stops on them, so a step after
 * this seed has to close them.
 *
 * It needs the TypeORM data source started (the upload, mint stats and
 * transactions loop writers use it), as the rebuild check's step runner does.
 */

const W1 = '0x0000000000000000000000000000000000000001';
const W2 = '0x0000000000000000000000000000000000000002';
const CONTRACT = MEMES_CONTRACT.toLowerCase();
const REMEME_CONTRACT = '0x0000000000000000000000000000000000000003';
/** A second rememe contract, written before card 1's changes. */
const EARLY_REMEME_CONTRACT = '0x0000000000000000000000000000000000000004';
const NEXTGEN_COLLECTION = 1;
/** A NextGen collection whose phase takes burns of another collection's tokens. */
const NEXTGEN_BURN_COLLECTION = 2;
const NEXTGEN_BURN_ROOT = `0x${'2'.repeat(64)}`;

/** Runs a minting writer through the mint log's recorder, as production does. */
function seedWrite<T>(
  kind: MintLogKind,
  card: MintCardRef,
  run: () => Promise<T>,
  inputs?: MintWriteSpec<T>['inputs']
): Promise<T> {
  return mintLogRecorder.write(
    {
      kind,
      card,
      actor: { type: 'service', wallet: null, authority: 'rebuild probe seed' },
      intent: {
        route: 'seed rebuild:probes',
        params: { card: `${card.contract}#${card.key ?? card.card_id}` },
        body: null
      },
      inputs
    },
    run
  );
}

async function seedCard(cardId: number): Promise<void> {
  const card = mintCard(CONTRACT, cardId);
  await seedWrite('dist.airdrops', card, () =>
    insertAutomaticAirdropsForPhase(
      CONTRACT,
      cardId,
      DISTRIBUTION_PHASE_AIRDROP_ARTIST,
      [{ address: W1, count: 1 }]
    )
  );
  await seedWrite('dist.airdrops', card, () =>
    insertAutomaticAirdropsForPhase(
      CONTRACT,
      cardId,
      DISTRIBUTION_PHASE_AIRDROP_TEAM,
      [{ address: W2, count: 1 }]
    )
  );
  await seedWrite('dist.phase', card, async () => {
    const split = await splitAllowlistResults(CONTRACT, cardId, 'Phase 1', [
      {
        id: `probe-${cardId}-1`,
        wallet: PROBE_PHASE_WALLETS[0],
        phaseId: 'phase-1',
        allowlistId: 'allowlist-1',
        phaseComponentId: 'component-1',
        // Different spots per card: two cards with the same allowlist would
        // have the same merkle root, and a root's proofs are stored once.
        amount: cardId
      },
      {
        id: `probe-${cardId}-2`,
        wallet: PROBE_PHASE_WALLETS[1],
        phaseId: 'phase-1',
        allowlistId: 'allowlist-1',
        phaseComponentId: 'component-1',
        amount: 3
      }
    ]);
    await populateDistribution(CONTRACT, cardId, 'Phase 1', split);
  });
  await seedWrite(
    'dist.normalize',
    card,
    () => populateDistributionNormalized(CONTRACT, cardId),
    async (connection) => ({
      distribution_cursor_block: await distributionCursorBlock(connection)
    })
  );
  await seedWrite('dist.photos', card, () =>
    saveDistributionPhotos(CONTRACT, cardId, [
      `https://media.example/rebuild-probe/card-${cardId}.jpg`
    ])
  );
  await seedWrite('claim.built', card, () =>
    sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      mintingClaimsDb.createMintingClaim(
        [
          {
            drop_id: `rebuild-probe-drop-${cardId}`,
            contract: CONTRACT,
            claim_id: cardId,
            image_location: null,
            animation_location: null,
            metadata_location: null,
            description: `Probe card ${cardId}`,
            name: `Probe card ${cardId}`,
            image_url: `https://media.example/rebuild-probe/card-${cardId}.png`,
            external_url: null,
            attributes: [{ trait_type: 'Type', value: 'Probe' }],
            image_details: null,
            animation_url: null,
            animation_details: null,
            animation_kind: null
          }
        ],
        { connection }
      )
    )
  );
  await seedWrite('claim.action', card, () =>
    upsertMintingClaimActionAndGetResponse(
      CONTRACT,
      cardId,
      { action: 'ARTIST_AIRDROP', completed: true },
      W1,
      {}
    )
  );
}

async function seedRememe(
  contract: string,
  collectionName: string
): Promise<void> {
  const card = mintCard(REMEMES_CARD_CONTRACT, 0, contract);
  await seedWrite('rememe.add', card, () =>
    addRememe(W1, {
      contract: {
        address: contract,
        contractDeployer: W2,
        openSeaMetadata: { collectionName },
        tokenType: 'ERC721'
      },
      nfts: [
        {
          tokenId: '1',
          tokenType: 'ERC721',
          tokenUri: `ipfs://rebuild-probe/rememe/${contract}/1`,
          image: {
            originalUrl: `ipfs://rebuild-probe/rememe/${contract}/1.png`
          },
          raw: {
            metadata: {
              name: `${collectionName} 1`,
              image: `ipfs://rebuild-probe/rememe/${contract}/1.png`
            }
          }
        }
      ],
      references: [1]
    })
  );
}

async function seedUploads(): Promise<void> {
  await logPublicationReceipt(
    REMEMES_UPLOADS,
    'rememes',
    { url: 'https://arweave.net/rebuild-probe-rememes' },
    () => persistRememesUpload('https://arweave.net/rebuild-probe-rememes')
  );
  await seedRoyaltiesUpload(
    '2026-01-03',
    'https://arweave.net/rebuild-probe-royalties'
  );
}

/** A royalties upload's row, kept as the royalties loop keeps it. */
function seedRoyaltiesUpload(date: string, url: string): Promise<void> {
  return logPublicationReceipt(
    ROYALTIES_UPLOADS_TABLE,
    'royalties',
    { date, url },
    () => persistRoyaltiesUpload(new Date(`${date}T00:00:00Z`), url)
  );
}

async function seedNextgen(): Promise<void> {
  const leaf = (n: number) => n.toString(16).padStart(64, '0');
  await seedWrite(
    'nextgen.allowlist',
    mintCard(NEXTGEN_CARD_CONTRACT, NEXTGEN_COLLECTION),
    () =>
      persistAllowlist({
        collection_id: NEXTGEN_COLLECTION,
        added_by: W1,
        al_type: 'allowlist',
        phase: 'Phase 1',
        start_time: 1767225600,
        end_time: 1767830400,
        mint_price: 0.05,
        merkle: {
          merkle_root: `0x${'1'.repeat(64)}`,
          // As merkletreejs serializes its leaves.
          merkle_tree: {
            leaves: [1, 2].map((n) => ({
              type: 'Buffer',
              data: Array.from(Buffer.from(leaf(n), 'hex'))
            }))
          },
          allowlist: [W1, W2].map((address, index) => ({
            address,
            spots: index + 1,
            info: `probe-${index + 1}`,
            keccak: `0x${leaf(index + 1)}`
          }))
        }
      })
  );
  const burnCard = mintCard(NEXTGEN_CARD_CONTRACT, NEXTGEN_BURN_COLLECTION);
  await seedWrite('nextgen.allowlist', burnCard, () =>
    persistAllowlist({
      collection_id: NEXTGEN_BURN_COLLECTION,
      added_by: W1,
      al_type: 'external_burn',
      phase: 'Burn phase',
      start_time: 1767225600,
      end_time: 1767830400,
      mint_price: 0,
      merkle: {
        merkle_root: NEXTGEN_BURN_ROOT,
        merkle_tree: {
          leaves: [11, 12].map((n) => ({
            type: 'Buffer',
            data: Array.from(Buffer.from(leaf(n), 'hex'))
          }))
        },
        allowlist: [1, 2].map((tokenId) => ({
          token_id: tokenId,
          info: `probe-burn-${tokenId}`,
          keccak: `0x${leaf(10 + tokenId)}`
        }))
      }
    })
  );
  await seedWrite('nextgen.burn', burnCard, () =>
    persistCollectionBurn({
      collection_id: NEXTGEN_BURN_COLLECTION,
      burn_collection: '0x0000000000000000000000000000000000000005',
      burn_collection_id: 1,
      min_token_index: 0,
      max_token_index: 99,
      burn_address: '0x0000000000000000000000000000000000000006',
      status: true
    })
  );
}

/** Card 1's later writes: new photos, a second claim action. */
async function seedCardChanges(cardId: number): Promise<void> {
  const card = mintCard(CONTRACT, cardId);
  await seedWrite('dist.photos', card, () =>
    saveDistributionPhotos(CONTRACT, cardId, [
      `https://media.example/rebuild-probe/card-${cardId}.jpg`,
      `https://media.example/rebuild-probe/card-${cardId}-detail.jpg`
    ])
  );
  await seedWrite('claim.action', card, () =>
    upsertMintingClaimActionAndGetResponse(
      CONTRACT,
      cardId,
      { action: 'TEAM_AIRDROP', completed: true },
      W2,
      {}
    )
  );
}

/** What the seed step receives from the rebuild check's runner. */
interface SeedContext {
  readonly sources: { readonly ethereum: string | null };
  readonly mark?: { readonly ethBlock: number | null };
}

/**
 * The seed step: the minting rows through the production writers with the
 * mint log off, as production writes them (no FEATURE_MINT_LOG_* flag is
 * on, so the recorder runs every write unlogged), then mint stats and the
 * minted counts. No genesis and no record log: the minting tables stay
 * MySQL-owned until the 6529 chain carries them (mint.chain, planned).
 */
export async function seedMintProbes(ctx: SeedContext): Promise<void> {
  await seedCard(1);
  await seedRememe(EARLY_REMEME_CONTRACT, 'Early probe rememes');
  await seedRoyaltiesUpload(
    '2026-01-02',
    'https://arweave.net/rebuild-probe-royalties-early'
  );

  await seedCardChanges(1);
  await seedCard(2);
  await seedRememe(REMEME_CONTRACT, 'Probe rememes');
  await seedUploads();
  await seedNextgen();
  await seedCollaboration();

  await assertLatestDropTimes([PROBE_MAIN_STAGE_WAVE]);

  // Mints close on the chain's clock (see mint-log-rebuild.chain-clock.ts).
  if (ctx.sources.ethereum) {
    await writeClosedMemesMintStats(
      await chainHeadTime(ctx.sources.ethereum, ctx.mark?.ethBlock ?? null)
    );
  }
  // The loop needs a transaction to count up to; without the holdings
  // seed's there are no mints to count.
  if (await fetchMaxTransactionByBlockNumber()) {
    await updateDistributionMints();
  }
}
