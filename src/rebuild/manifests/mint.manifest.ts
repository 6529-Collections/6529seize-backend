import {
  PROBE_COLLAB_DROP,
  PROBE_MAIN_STAGE_WAVE,
  PROBE_PHASE_WALLETS
} from '@/mint-log/mint-log-rebuild.ids';
import { AreaManifest, Probe, RebuildStep } from '@/rebuild/manifest.types';
import {
  PROBE_CALLER,
  PROBE_MEME_IDS,
  PROBE_MEMES_CONTRACT,
  PROBE_WALLETS
} from '@/rebuild/manifests/probe-fixture';

/**
 * The team list's source is team.csv in this repository; the table is a
 * copy that the team loop writes. Before the drop the same loop wrote it.
 */
const saveTeamFromFile = (id: string): RebuildStep => ({
  id,
  run: { module: 'src/teamLoop/index', exportName: 'saveTeam' },
  writes: ['team'],
  sources: ['repo'],
  timeoutMinutes: 5
});

/**
 * The minting data: distributions, claims, merkle trees, NextGen
 * allowlists, collaborations, rememes and royalty uploads, and the
 * distribution loop's cursor, which goes with distribution_normalized's
 * minted counts. They stay MySQL-owned until the 6529 chain carries
 * minting data; mint.chain, planned, will rebuild them from it. The two
 * upload tables, royalties_upload and uploads_rememes, are receipts of
 * 6529.io's Arweave uploads: the chain's types decide whether they come
 * back from the chain or from the published files. (The mint log's own
 * heads, mint_log_head and mint_log_card_heads, are EXEMPT: the log is off
 * in production.)
 */
const MINTING_TABLES = [
  'distribution',
  'distribution_normalized',
  'distribution_photo',
  'meme_card_drop_mappings',
  'meme_collaboration_invitations',
  'meme_collaborations',
  'minting_claim_actions',
  'minting_claims',
  'minting_merkle_proofs',
  'minting_merkle_roots',
  'nextgen_allowlist',
  'nextgen_allowlist_burn',
  'nextgen_allowlist_collection',
  'nextgen_burn_collection',
  'rememes',
  'royalties_upload',
  'uploads_rememes',
  'transactions_processed_distribution_blocks'
];

/**
 * The rows the mint probes read, reached as production reaches them
 * (src/mint-log/mint-log-rebuild.seed.ts): through the minting writers with
 * the mint log off, as in production (card 1, its photos and claim
 * actions, card 2, rememes, an upload of each kind, NextGen collections 1
 * and 2, a Main Stage collaboration); then mint stats, on the chain's
 * clock, and the minted counts from the NFT and transactions loops.
 */
const MINT_PROBES_SEED: RebuildStep = {
  id: 'mint.probes.seed',
  run: {
    module: 'src/mint-log/mint-log-rebuild.seed',
    exportName: 'seedMintProbes'
  },
  writes: [
    ...MINTING_TABLES,
    'memes_mint_stats',
    // The Main Stage wave and the collaboration's artwork, with what
    // creating them writes (follows, the creator's group, the drop metrics;
    // not the subscriber count a follow adds); and the collaboration's
    // notifications.
    'waves',
    'drops',
    'drops_parts',
    'wave_metrics',
    'wave_dropper_metrics',
    'identity_subscriptions',
    'wave_group_notification_subscriptions',
    'identity_notifications'
  ],
  reads: [
    'nfts',
    'transactions',
    'subscriptions_redeemed',
    'drops_metadatas',
    'subscriptions_nfts_final',
    // The phase split's phaseTargets() reads the subscriptions switch on
    // every call and, after the switch, the identity final rows.
    'subscriptions_id_state',
    'subscriptions_id_nfts_final'
  ],
  // The holdings fixture's mints first: the mint stats and the minted
  // counts count them. And the world's actors, proven held: the seed reads
  // the probes by their fixed ids.
  after: ['holdings.seed', 'identity.actors-check'],
  sources: ['ethereum'],
  timeoutMinutes: 10
};

/**
 * The minting data's rebuild from the 6529 chain, to come: minting data moves
 * to the chain itself, and until the chain carries it these tables stay
 * MySQL-owned (no interim mint log; the mint-log module stays deployed
 * with its flags off). Planned: its module comes with the chain's minting
 * types, so a run keeps the tables and a final run fails on the step.
 */
const MINT_CHAIN_REBUILD: RebuildStep = {
  id: 'mint.chain',
  run: {
    module: 'src/mint-chain/mint-chain.rebuild',
    exportName: 'rebuildMintFromChain'
  },
  writes: MINTING_TABLES,
  // The minted counts and their cursor come from the transactions, card
  // names and mint dates from the NFT index: the holdings rebuild's.
  reads: ['transactions', 'nfts', 'nfts_meme_lab'],
  after: ['holdings.ethereum'],
  sources: ['gateway'],
  timeoutMinutes: 30,
  origin: 'planned'
};

/**
 * The merkle roots of cards 1 and 2's Phase 1, from the seed's allowlists
 * (PROBE_PHASE_WALLETS: 0x..b1 with as many spots as the card id, 0x..b2
 * with 3). No seed subscribes those wallets, so the roots are the same in
 * every run.
 */
const CARD_1_PHASE_1_ROOT =
  '0x7870e7e8fb1967594b80549011e3e19033d8789b750bbc4921ac91f0cfcce613';
const CARD_2_PHASE_1_ROOT =
  '0xd45c4af100eb6308c9a9e22033efe872f0cac5d4a12a1b9d24279118a6db1580';

/**
 * Mint stats, as the NFT loop writes them once a card's mint closes: for
 * each closed mint in the NFT index, from its paid mints, its redeemed
 * subscriptions and its claim's payment details. In the check a mint closes
 * on the chain's clock, the ethereum source's head block time, as in the
 * seed; production's rebuild (rebuildMemesMintStats) uses the wall clock.
 */
const MINT_STATS_REBUILD: RebuildStep = {
  id: 'mint.stats',
  run: {
    module: 'src/mint-log/mint-log-rebuild-check.steps',
    exportName: 'rebuildMemesMintStatsInCheck'
  },
  writes: ['memes_mint_stats'],
  reads: [
    'nfts',
    'transactions',
    'subscriptions_redeemed',
    'minting_claims',
    'drops_metadatas'
  ],
  // The NFTs and transactions are the holdings rebuild's. The claims are
  // kept (mint.chain is planned), so this proves the arithmetic over kept
  // claims, not the claims. The redeemed subscriptions (subs) and the drop
  // metadata (waves) have no rebuilder yet; the registry asks for theirs
  // here once they do.
  after: ['holdings.ethereum'],
  sources: ['ethereum'],
  timeoutMinutes: 10
};

/**
 * The announcement loop's done markers, one row per card and announcement:
 * written in the same transaction as the deployer's announcement drop, so
 * they follow from the announcement drops. A loss would repeat a public
 * announcement. Planned until the waves drop index is rebuilt; the step then
 * derives the rows from the deployer's drops in the announcement waves.
 */
const MINT_ANNOUNCEMENTS_REBUILD: RebuildStep = {
  id: 'mint.announcements',
  run: {
    module: 'src/mintAnnouncementsLoop/announcements-done.rebuild',
    exportName: 'rebuildAnnouncementsDone'
  },
  writes: [
    'mint_announcements_done_meme_tokens',
    'mint_end_announcements_done_meme_tokens',
    'public_phase_ending_soon_announcements_done_meme_tokens'
  ],
  reads: ['drops', 'drops_parts', 'nfts'],
  after: ['holdings.ethereum'],
  sources: ['repo'],
  timeoutMinutes: 10,
  origin: 'planned'
};

/** The mint answers: stats, distributions, claims and rememes. */
const PROBES: Probe[] = [
  { id: 'mint.stats', path: '/api/memes-mint-stats?page_size=20' },
  // Held until the artists entity is in the tree: the total joins artists.
  {
    id: 'mint.stats-total',
    path: '/api/memes-mint-stats/total',
    origin: 'planned',
    needs: ['artists']
  },
  { id: 'mint.stats-yearly', path: '/api/memes-mint-stats/yearly' },
  {
    id: 'mint.stats-card',
    path: '/api/memes-mint-stats/{id}',
    each: { id: PROBE_MEME_IDS }
  },
  {
    id: 'mint.distributions',
    path: `/api/distributions?contract=${PROBE_MEMES_CONTRACT}&card_id={id}`,
    each: { id: PROBE_MEME_IDS }
  },
  {
    id: 'mint.distribution-overview',
    path: `/api/distributions/${PROBE_MEMES_CONTRACT}/{id}/overview`,
    each: { id: PROBE_MEME_IDS },
    as: PROBE_CALLER
  },
  {
    id: 'mint.distribution-phases',
    path: `/api/distribution_phases/${PROBE_MEMES_CONTRACT}/{id}`,
    each: { id: PROBE_MEME_IDS }
  },
  {
    id: 'mint.distribution-photos',
    path: `/api/distribution_photos/${PROBE_MEMES_CONTRACT}/{id}`,
    each: { id: PROBE_MEME_IDS }
  },
  {
    id: 'mint.claims',
    path: `/api/minting-claims/${PROBE_MEMES_CONTRACT}/claims`,
    as: PROBE_CALLER
  },
  {
    id: 'mint.claim',
    path: `/api/minting-claims/${PROBE_MEMES_CONTRACT}/claims/{id}`,
    each: { id: PROBE_MEME_IDS },
    as: PROBE_CALLER
  },
  {
    id: 'mint.claim-actions',
    path: `/api/minting-claims/actions/${PROBE_MEMES_CONTRACT}/{id}`,
    each: { id: PROBE_MEME_IDS },
    as: PROBE_CALLER
  },
  {
    id: 'mint.claim-roots',
    path: `/api/minting-claims/${PROBE_MEMES_CONTRACT}/{id}/roots`,
    each: { id: PROBE_MEME_IDS }
  },
  {
    id: 'mint.claim-airdrops',
    path: `/api/minting-claims/${PROBE_MEMES_CONTRACT}/{id}/airdrops`,
    each: { id: PROBE_MEME_IDS }
  },
  // Sorted: the default order is random.
  {
    id: 'mint.rememes',
    path: '/api/rememes?page_size=20&sort=created_at',
    ignore: [
      {
        path: '$.data[*].updated_at',
        reason:
          'Moves with every provider refresh, which the chain does not carry.'
      }
    ]
  },
  {
    id: 'mint.claim-allowlists',
    path: `/api/minting-claims/${PROBE_MEMES_CONTRACT}/{id}/allowlists`,
    each: { id: PROBE_MEME_IDS }
  },
  // Each card's Phase 1 root, as the seed's allowlists make it.
  ...[
    { id: '1', root: CARD_1_PHASE_1_ROOT },
    { id: '2', root: CARD_2_PHASE_1_ROOT }
  ].map(
    (card): Probe => ({
      id: `mint.claim-proofs-${card.id}`,
      path: `/api/minting-claims/${PROBE_MEMES_CONTRACT}/${card.id}/${card.root}/proofs/{wallet}`,
      each: { wallet: PROBE_PHASE_WALLETS }
    })
  ),
  {
    id: 'mint.claim-action-types',
    path: `/api/minting-claims/actions/${PROBE_MEMES_CONTRACT}/types`,
    as: PROBE_CALLER
  },
  {
    id: 'mint.wallet-allocations',
    path: `/api/distributions/${PROBE_MEMES_CONTRACT}/{id}/wallet-allocations?wallet={wallet}`,
    // The Phase 1 wallets: the allocations are a phase's spots.
    each: { id: PROBE_MEME_IDS, wallet: PROBE_PHASE_WALLETS }
  },
  {
    id: 'mint.artist-airdrops',
    path: `/api/distributions/${PROBE_MEMES_CONTRACT}/{id}/artist-airdrops`,
    each: { id: PROBE_MEME_IDS },
    as: PROBE_CALLER
  },
  {
    id: 'mint.team-airdrops',
    path: `/api/distributions/${PROBE_MEMES_CONTRACT}/{id}/team-airdrops`,
    each: { id: PROBE_MEME_IDS },
    as: PROBE_CALLER
  },
  {
    id: 'mint.collaboration',
    path: `/api/drops/${PROBE_COLLAB_DROP}/collaborations`,
    as: PROBE_CALLER
  },
  { id: 'mint.rememes-uploads', path: '/api/rememes_uploads' },
  { id: 'mint.royalties-uploads', path: '/api/royalties/uploads' },
  { id: 'mint.nextgen-phases', path: '/api/nextgen/allowlist_phases' },
  {
    id: 'mint.nextgen-proofs',
    path: `/api/nextgen/proofs/0x${'1'.repeat(64)}/{wallet}`,
    each: { wallet: PROBE_WALLETS }
  },
  {
    id: 'mint.nextgen-burn-proofs',
    path: `/api/nextgen/burn_proofs/0x${'2'.repeat(64)}/{token}`,
    each: { token: ['1', '2'] }
  },
  // The burn phase's collection with its burn registration.
  {
    id: 'mint.nextgen-burn-root',
    path: `/api/nextgen/merkle_roots/0x${'2'.repeat(64)}`
  }
];

/** Why a card's winning drop is neither seeded nor probed yet. */
const NO_MAIN_STAGE_WINNER =
  'Needs a Main Stage winner drop; the waves fixture has none yet.';

/**
 * Distributions, claims, NextGen allowlists, team, collaborations,
 * announcements, royalty uploads and rememes. Artists and the Meme Lab
 * royalties are in the holdings manifest.
 */
export const mintManifest: AreaManifest = {
  area: 'mint',
  // The mint area's flags. As in production, the mint log is off (no
  // FEATURE_MINT_LOG_*) and so is FEATURE_REMEMES_KEEP_ADDED.
  // MAIN_STAGE_DECISION_IDS waits for the chain's decision ids.
  flags: {
    // The seed's Main Stage wave, where collaborations are invited.
    MAIN_STAGE_WAVE_ID: PROBE_MAIN_STAGE_WAVE,
    // These two change nothing in the check: the first is read only by the
    // NextGen allowlist upload route (the seed calls persistAllowlist), the
    // second only by the team loop's handler (the team steps call saveTeam).
    FEATURE_NEXTGEN_ALLOWLIST_SIGNED_FILE: 'true',
    FEATURE_MINT_HAND_LISTS: 'true',
    // Not a behaviour flag: the claims and distribution routes answer only
    // their admins, so the probe caller is one in the check's API.
    DISTRIBUTION_ADMIN_WALLETS: PROBE_WALLETS[0],
    CLAIMS_ADMIN_WALLETS: PROBE_WALLETS[0]
  },
  tables: {
    distribution: { class: 'INDEX' },
    distribution_github_publications: {
      class: 'EXEMPT',
      why: 'Successful GitHub publishes retain the ordered photo-list hash in MySQL backups. The published PDF does not contain that list.'
    },
    distribution_normalized: { class: 'INDEX' },
    distribution_photo: { class: 'INDEX' },
    minting_merkle_proofs: { class: 'INDEX' },
    minting_merkle_roots: { class: 'INDEX' },
    // The distribution loop's cursor. Not ephemeral: lost, the loop would
    // add every mint to the minted counts again. mint.chain will set it
    // when it lands; until then it is kept.
    transactions_processed_distribution_blocks: {
      class: 'INDEX',
      volatileColumns: [
        { column: 'created_at', reason: 'Set when the row is written.' }
      ]
    },
    meme_card_drop_mappings: { class: 'INDEX' },
    memes_mint_stats: { class: 'INDEX' },
    // Drop Forge's worker also writes these: claim actions when it completes
    // a launch's work (drop-forge.completion.ts), and the distribution
    // tables in background preparation (drop-forge.preparation.ts). Its
    // automatic artist payment reads the PAY_ARTIST action as its guard
    // against paying twice (drop-forge.payment.ts), so a rebuilder must
    // bring back actions set by hand too.
    minting_claim_actions: { class: 'INDEX' },
    minting_claims: { class: 'INDEX' },
    // Drop Forge (src/drop-forge): the automated launch of a claim's mint.
    // Its tables hold its operators' settings and records, its launches'
    // state, and markers that keep a report, a payment or an action from
    // happening twice. None is derived from a public source.
    drop_forge_settings: {
      class: 'EXEMPT',
      why: "Operator switches per chain and contract (automation, artist payment and its cap), set through the API by a claims admin or the creator contract's owner; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_launches: {
      class: 'EXEMPT',
      why: "Each launch's state machine: the frozen calendar and phase times, its actions and their transactions, and the reports still to post; the worker's own record, no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_memes_runs: {
      class: 'EXEMPT',
      why: 'Private release inputs and worker revisions exist only in the database. Restore them from the same backup as holds and operations.'
    },
    drop_forge_memes_holds: {
      class: 'EXEMPT',
      why: 'Pending subscription reservations have no public record. Recover them alongside the subscription ledger to avoid spending reserved funds twice.'
    },
    drop_forge_memes_operations: {
      class: 'EXEMPT',
      why: 'Receipts cannot reconstruct in-flight sends or unacknowledged claims. Restore the action journal from backup and reconcile before resuming.'
    },
    drop_forge_signers: {
      class: 'EXEMPT',
      why: "The operational wallet's coordination row: which launch and action hold it while a transaction is outstanding; losing it could let a second transaction go out; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_preparations: {
      class: 'EXEMPT',
      why: "Each claim's preparation results, and whether its operator ran the preparation by hand or in the background; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_jobs: {
      class: 'EXEMPT',
      why: "Distribution jobs: their checkpoints, results, the encrypted credential until the input snapshot commits, and report acknowledgements, kept to prevent duplicate processing; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_airdrops: {
      class: 'EXEMPT',
      why: 'MySQL backups preserve manual batch reservations and transaction hashes that prevent duplicate airdrops. Public chain data cannot reconstruct reservations made before the wallet sends a transaction.'
    },
    drop_forge_evidence: {
      class: 'EXEMPT',
      why: "Transactions an operator sent by hand for a claim's actions, registered so a launch counts them and never repeats them; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_funding: {
      class: 'EXEMPT',
      why: "Gas top-ups an admin sent to the operational wallet and registered, with their replacement attempts and report acknowledgements, so each is reported once and a replacement is matched to its top-up; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    drop_forge_readiness_checks: {
      class: 'EXEMPT',
      why: "Once-only markers, per claim and phase, that a readiness report was posted to the operations wave, kept so it is never posted twice; no public source holds it; kept by the database's backups, not by the rebuild"
    },
    nextgen_allowlist: { class: 'INDEX' },
    nextgen_allowlist_burn: { class: 'INDEX' },
    nextgen_allowlist_collection: { class: 'INDEX' },
    nextgen_burn_collection: { class: 'INDEX' },
    team: {
      class: 'INDEX',
      volatileColumns: [
        { column: 'created_at', reason: 'Set when the loop writes the row.' }
      ]
    },
    meme_collaboration_invitations: { class: 'INDEX' },
    meme_collaborations: { class: 'INDEX' },
    mint_announcements_done_meme_tokens: { class: 'INDEX' },
    mint_end_announcements_done_meme_tokens: { class: 'INDEX' },
    public_phase_ending_soon_announcements_done_meme_tokens: {
      class: 'INDEX'
    },
    memes_prevote_artist_profiles: { class: 'INDEX' },
    royalties_upload: { class: 'INDEX' },
    rememes: {
      class: 'INDEX',
      volatileColumns: [
        {
          column: 'updated_at',
          reason:
            'Moves with every provider refresh, which the chain does not carry.'
        },
        {
          column: 's3_image_original',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_scaled',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_thumbnail',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_icon',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_processing_status',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_processing_error',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_last_attempt_at',
          reason: 'The S3 loop makes it again from the image.'
        },
        {
          column: 's3_image_processing_attempts',
          reason: 'The S3 loop makes it again from the image.'
        }
      ]
    },
    uploads_rememes: { class: 'INDEX' },
    // The mint log's own heads. The log is off in production (no
    // FEATURE_MINT_LOG_* flag), so nothing writes them; RETIRED if the
    // mint-log module is removed.
    mint_log_head: {
      class: 'EXEMPT',
      why: "The mint log's sequence heads; the mint log is off in production and its module stays deployed with its flags off, so no write reaches this table; kept by the database's backups, not by the rebuild"
    },
    mint_log_card_heads: {
      class: 'EXEMPT',
      why: "Each collaboration's mint log sequence head; the mint log is off in production and its module stays deployed with its flags off, so no write reaches this table; kept by the database's backups, not by the rebuild"
    }
  },
  seeds: [saveTeamFromFile('mint.team.seed'), MINT_PROBES_SEED],
  rebuilders: [
    saveTeamFromFile('mint.team'),
    MINT_CHAIN_REBUILD,
    MINT_STATS_REBUILD,
    MINT_ANNOUNCEMENTS_REBUILD
  ],
  probes: PROBES,
  waivers: {
    routes: [
      {
        target: 'GET /api/meme-cards/{meme_card_id}/drop',
        reason: NO_MAIN_STAGE_WINNER
      }
    ],
    unseededTables: [
      { target: 'meme_card_drop_mappings', reason: NO_MAIN_STAGE_WINNER }
    ],
    unprobedTables: [
      { target: 'meme_card_drop_mappings', reason: NO_MAIN_STAGE_WINNER },
      {
        target: 'team',
        reason:
          'No GET route reads it; minting claims read it when an admin sets an edition size.'
      },
      {
        target: 'transactions_processed_distribution_blocks',
        reason:
          "No GET route reads it: the distribution loop's cursor, kept with distribution_normalized's minted counts until mint.chain rebuilds both."
      }
    ]
  }
};
