import * as fs from 'node:fs';
import * as path from 'node:path';
import { AREA_MANIFESTS } from '@/rebuild/manifests';
import { checkRegistry } from '@/rebuild/registry-check';
import { stepCodeIn } from '@/rebuild/step-code';
import { discoverCodeTables } from '@/rebuild/table-discovery';

// The rebuild check's table registry: every table and view code knows sits
// in exactly one area manifest. A new entity or table constant fails here
// until its area classifies it (see docs/rebuild-check.md).
describe('rebuild registry', () => {
  const codeTables = discoverCodeTables();
  // As a run checks it: a planned step whose module isn't in this tree
  // yet is left out of the order checks on its writes.
  const result = checkRegistry({
    manifests: AREA_MANIFESTS,
    codeTables,
    stepCodeHere: stepCodeIn(path.resolve(__dirname, '..', '..'))
  });

  it('classifies every table once, with well-formed steps and probes', () => {
    expect(result.problems).toEqual([]);
  });

  it('names relay checks whose modules are in the tree, unless planned', () => {
    const root = path.resolve(__dirname, '..', '..');
    const missing = AREA_MANIFESTS.flatMap((manifest) =>
      (manifest.relayChecks ?? [])
        .filter(
          (check) =>
            check.origin !== 'planned' &&
            !['.ts', '.js'].some((ext) =>
              fs.existsSync(path.join(root, `${check.run.module}${ext}`))
            )
        )
        .map((check) => `${manifest.area}: ${check.run.module}`)
    );
    expect(missing).toEqual([]);
  });

  it('has the unresolved cross-area order edges listed here', () => {
    // A branch that adds one lists it here: the edge resolves once the
    // other area's step is in the tree.
    expect(result.crossAreaEdges).toEqual([
      {
        step: 'identity.chain-mirror',
        field: 'before',
        id: 'subs.legacy-history'
      },
      { step: 'identity.chain-mirror', field: 'before', id: 'subs.top-ups' },
      {
        step: 'identity.chain-mirror',
        field: 'before',
        id: 'waves.chain-mirror'
      },
      { step: 'identity.chain-mirror', field: 'before', id: 'tdh.chain-days' }
    ]);
  });

  it('leaves out of the order checks only the planned rebuilders listed here', () => {
    // A module that lands, moves or goes changes this list: the order
    // checks then cover its writes.
    expect(result.orderLeftOut).toEqual([
      {
        step: 'waves.moderation-audit.personal',
        tables: ['content_moderation_audit_log']
      },
      {
        step: 'waves.moderation-audit.service',
        tables: ['content_moderation_audit_log']
      },
      {
        step: 'waves.wave-subscriber-count',
        tables: ['wave_metrics']
      },
      {
        step: 'waves.wave-scores',
        tables: ['wave_metrics']
      },
      {
        step: 'holdings.ethereum',
        tables: [
          'transactions',
          'transfer_reconciliations',
          'nft_owners',
          'nft_owners_consolidation',
          'nft_owners_sync_state',
          'nfts',
          'nfts_meme_lab',
          'memes_extended_data',
          'lab_extended_data',
          'memes_seasons',
          'artists',
          'nfts_history',
          'nfts_history_events',
          'nfts_history_claims',
          'nfts_history_blocks',
          'aggregated_activity',
          'aggregated_activity_memes',
          'aggregated_activity_consolidation',
          'aggregated_activity_memes_consolidation',
          'owners_balances',
          'owners_balances_memes',
          'owners_balances_consolidation',
          'owners_balances_memes_consolidation',
          'meme_lab_royalties'
        ]
      },
      {
        step: 'mint.chain',
        tables: [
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
        ]
      },
      {
        step: 'mint.announcements',
        tables: [
          'mint_announcements_done_meme_tokens',
          'mint_end_announcements_done_meme_tokens',
          'public_phase_ending_soon_announcements_done_meme_tokens'
        ]
      }
    ]);
  });

  it('finds the entity, constant, retired and view names', () => {
    const origins = new Set(
      Array.from(codeTables.values()).flatMap((set) => Array.from(set))
    );
    expect(Array.from(origins).sort((a, b) => a.localeCompare(b))).toEqual([
      'constant',
      'entity',
      'retired',
      'view'
    ]);
    expect(codeTables.get('identities')?.has('entity')).toBe(true);
    expect(codeTables.get('drop_ranks')?.has('retired')).toBe(true);
    expect(codeTables.get('legacy_get_drops')?.has('view')).toBe(true);
  });
});
