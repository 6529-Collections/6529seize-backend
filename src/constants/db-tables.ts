export const TDH_BLOCKS_TABLE = 'tdh_blocks';
export const TRANSACTIONS_TABLE = 'transactions';
export const WALLET_TRANSFER_PAIR_DAYS_TABLE = 'wallet_transfer_pair_days';
export const WALLET_TRANSFER_WALLET_DAYS_TABLE = 'wallet_transfer_wallet_days';
export const WALLET_TRANSFER_ANALYSIS_STATES_TABLE =
  'wallet_transfer_analysis_states';
export const TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE =
  'transactions_processed_distribution_blocks';
export const TRANSACTIONS_PROCESSED_SUBSCRIPTIONS_BLOCKS_TABLE =
  'transactions_processed_subscriptions_blocks';
export const NFTS_TABLE = 'nfts';
export const NFTS_MEME_LAB_TABLE = 'nfts_meme_lab';
export const MEME_LAB_ROYALTIES_TABLE = 'meme_lab_royalties';
export const ARTISTS_TABLE = 'artists';
export const NFT_OWNERS_TABLE = 'nft_owners';
export const NFT_OWNERS_CONSOLIDATION_TABLE = 'nft_owners_consolidation';
export const NFT_OWNERS_SYNC_STATE_TABLE = 'nft_owners_sync_state';
export const MEMES_EXTENDED_DATA_TABLE = 'memes_extended_data';
export const NFT_LINKS_TABLE = 'nft_links';
export const ART_CURATION_TOKEN_WATCHES_TABLE = 'art_curation_token_watches';
export const ART_CURATION_TOKEN_WATCH_DROPS_TABLE =
  'art_curation_token_watch_drops';
export const LAB_EXTENDED_DATA_TABLE = 'lab_extended_data';
export const WALLETS_TDH_TABLE = 'tdh';
export const CONSOLIDATED_WALLETS_TDH_TABLE = 'tdh_consolidation';
export const HISTORIC_CONSOLIDATED_WALLETS_TDH_TABLE =
  'historic_tdh_consolidation';
export const WALLETS_TDH_MEMES_TABLE = 'tdh_memes';
export const CONSOLIDATED_WALLETS_TDH_MEMES_TABLE = 'tdh_memes_consolidation';
export const TDH_NFT_TABLE = 'tdh_nft';
export const TDH_EDITIONS_TABLE = 'tdh_editions';
export const CONSOLIDATED_TDH_EDITIONS_TABLE = 'tdh_editions_consolidation';
export const UPLOADS_TABLE = 'uploads';
export const CONSOLIDATED_UPLOADS_TABLE = 'uploads_consolidation';
export const ENS_TABLE = 'ens';
export const ABUSIVENESS_DETECTION_RESULTS_TABLE =
  'abusiveness_detection_results';
export const CIC_STATEMENTS_TABLE = 'cic_statements';
export const RATINGS_SNAPSHOTS_TABLE = 'ratings_snapshots';
export const USER_GROUPS_TABLE = 'community_groups';
export const USER_GROUP_VISIBILITY_REQUESTS_TABLE =
  'community_group_visibility_requests';
export const PROFILE_GROUPS_TABLE = 'profile_groups';
export const PROFILES_TABLE = 'profiles';
export const PROFILES_ACTIVITY_LOGS_TABLE = 'profile_activity_logs';
export const PROFILE_LATEST_LOG_TABLE = 'profile_latest_logs';
export const PROFILES_ARCHIVE_TABLE = 'profiles_archive';
export const REFRESH_TOKENS_TABLE = 'refresh_tokens';
export const WALLET_AUTH_SESSIONS_TABLE = 'wallet_auth_sessions';
export const DEVICE_GRANTS_TABLE = 'device_grants';
export const DEVICE_SIGNED_EVENTS_TABLE = 'device_signed_events';
export const WAVE_RELAY_CURSORS_TABLE = 'wave_relay_cursors';
export const WAVE_RELAY_EVENTS_TABLE = 'wave_relay_events';
export const WAVE_RELAY_REJECTS_TABLE = 'wave_relay_rejects';
export const WAVE_RELAY_SUBSCRIPTIONS_TABLE = 'wave_relay_subscriptions';
export const DROP_AUTHOR_SIGNATURES_TABLE = 'drop_author_signatures';
export const SIGNED_RECORD_HEADS_TABLE = 'signed_record_heads';
export const SIGNED_RECORD_LOG_ENTRIES_TABLE = 'signed_record_log_entries';
export const SIGNED_RECORD_LOG_SEGMENTS_TABLE = 'signed_record_log_segments';
export const WALLET_CONNECTION_SHARES_TABLE = 'wallet_connection_shares';
export const IDENTITIES_TABLE = 'identities';
export const ADDRESS_CONSOLIDATION_KEY = 'address_consolidation_keys';
/** 6529 chain operations waiting for more signatures (a join's two wallets). */
export const CHAIN_PENDING_OPERATIONS_TABLE = 'chain_pending_operations';
export const CHAIN_PENDING_OPERATION_SIGNERS_TABLE =
  'chain_pending_operation_signers';
/** 6529 chain principal id -> the 6529.io profile id it is mirrored as. */
export const IDENTITY_CHAIN_PRINCIPALS_TABLE = 'identity_chain_principals';
/** Where the identity mirror is in the chain gateway's change feed. */
export const IDENTITY_CHAIN_MIRROR_STATE_TABLE = 'identity_chain_mirror_state';
/** Each REP and NIC rating change on the chain (notifications). */
export const IDENTITY_CHAIN_RATING_EVENTS_TABLE =
  'identity_chain_rating_events';
/** Each chain rating's value and height, as the rating events follower saw it. */
export const IDENTITY_CHAIN_RATING_LEDGER_TABLE =
  'identity_chain_rating_ledger';
/** The chain's REP category names, as the rating events follower read them. */
export const IDENTITY_CHAIN_RATING_CATEGORIES_TABLE =
  'identity_chain_rating_categories';
/** Each bound wallet's principal and the height it has been bound since. */
export const IDENTITY_CHAIN_WALLETS_TABLE = 'identity_chain_wallets';
/** 6529.io's placeholder profiles as the identity mirror first found them. */
export const IDENTITY_CHAIN_PLACEHOLDERS_TABLE = 'identity_chain_placeholders';
/** Each wallet's first principal, when the mirror followed it from the import. */
export const IDENTITY_CHAIN_FIRST_BINDINGS_TABLE =
  'identity_chain_first_bindings';
/** Wallets the identity mirror regrouped, until their tables are re-keyed. */
export const IDENTITY_CHAIN_REGROUPS_TABLE = 'identity_chain_regroups';
/** Identities whose founder no history could tell yet, and since when. */
export const IDENTITY_CHAIN_FOUNDER_WAITS_TABLE =
  'identity_chain_founder_waits';
export const TEAM_TABLE = 'team';
export const DISTRIBUTION_TABLE = 'distribution';
export const DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE =
  'distribution_github_publications';
export const DISTRIBUTION_PHOTO_TABLE = 'distribution_photo';
export const DISTRIBUTION_NORMALIZED_TABLE = 'distribution_normalized';
export const MINTING_MERKLE_ROOTS_TABLE = 'minting_merkle_roots';
export const MINTING_MERKLE_PROOFS_TABLE = 'minting_merkle_proofs';
export const TDH_GLOBAL_HISTORY_TABLE = 'tdh_global_history';
export const TDH_HISTORY_TABLE = 'tdh_history';
export const LATEST_TDH_GLOBAL_HISTORY_TABLE = 'latest_tdh_global_history';
export const LATEST_TDH_HISTORY_TABLE = 'latest_tdh_history';
export const RECENT_TDH_HISTORY_TABLE = 'recent_tdh_history';
export const NFTDELEGATION_BLOCKS_TABLE = 'nftdelegation_blocks';
/** NFTDelegation logs after the identity freeze block: recorded, never applied. */
export const NFTDELEGATION_LOGS_AFTER_FREEZE_TABLE =
  'nftdelegation_logs_after_freeze';
export const CONSOLIDATIONS_TABLE = 'consolidations';
export const DELEGATIONS_TABLE = 'delegations';
export const DROP_RELATIONS_TABLE = 'drop_relations';
export const NFTS_HISTORY_TABLE = 'nfts_history';
export const NFTS_HISTORY_EVENTS_TABLE = 'nfts_history_events';
export const NFTS_HISTORY_REPLAY_JOBS_TABLE = 'nfts_history_replay_jobs';
export const NFTS_HISTORY_BLOCKS_TABLE = 'nfts_history_blocks';
export const NFTS_HISTORY_CLAIMS_TABLE = 'nfts_history_claims';
export const REMEMES_TABLE = 'rememes';
export const REMEMES_UPLOADS = 'uploads_rememes';
export const RATINGS_TABLE = 'ratings';
export const RATING_CREDIT_LOCKS_TABLE = 'rating_credit_locks';
export const REP_RATING_REMOVALS_TABLE = 'rep_rating_removals';
export const DROPS_VOTES_CREDIT_SPENDINGS_TABLE =
  'drops_votes_credit_spendings';
export const DROP_VOTER_STATE_TABLE = 'drop_voter_states';
export const DROP_REACTIONS_TABLE = 'drop_reactions';
export const HELP_BOT_INTERACTIONS_TABLE = 'help_bot_interactions';
export const HELP_BOT_CREDIT_EVENTS_TABLE = 'help_bot_credit_events';
export const HELP_BOT_DAILY_ACTIVITY_CREDIT_REQUESTS_TABLE =
  'help_bot_daily_activity_credit_requests';
export const DROP_REAL_VOTER_VOTE_IN_TIME_TABLE =
  'drop_real_voter_vote_in_time';
export const EXTERNAL_INDEXED_CONTRACTS_TABLE = 'external_indexed_contracts';
export const EXTERNAL_INDEXED_OWNERSHIP_721_TABLE =
  'external_indexed_ownership_721s';
export const EXTERNAL_INDEXED_OWNERSHIP_721_HISTORY_TABLE =
  'external_indexed_ownership_721_histories';
export const EXTERNAL_INDEXED_TRANSFERS_TABLE = 'external_indexed_transfers';
export const WINNER_DROP_VOTER_VOTES_TABLE = 'winner_drop_voter_votes';
export const DROP_RANK_TABLE = 'drop_ranks';
export const DROP_REAL_VOTE_IN_TIME_TABLE = 'drop_real_vote_in_time';
export const WAVE_LEADERBOARD_ENTRIES_TABLE = 'wave_leaderboard_entries';
export const ROYALTIES_UPLOADS_TABLE = 'royalties_upload';
export const EVENTS_TABLE = 'events';
export const LISTENER_PROCESSED_EVENTS_TABLE = 'listener_processed_events';
export const CIC_SCORE_AGGREGATIONS_TABLE = 'cic_score_aggregations';
export const PROFILE_TOTAL_REP_SCORE_AGGREGATIONS_TABLE =
  'profile_total_rep_score_aggregations';
export const MEMES_SEASONS_TABLE = 'memes_seasons';
export const MEMES_PREVOTE_ARTIST_PROFILES_TABLE =
  'memes_prevote_artist_profiles';
export const AGGREGATED_ACTIVITY_TABLE = 'aggregated_activity';
export const AGGREGATED_ACTIVITY_MEMES_TABLE = 'aggregated_activity_memes';
export const CONSOLIDATED_AGGREGATED_ACTIVITY_TABLE =
  'aggregated_activity_consolidation';
export const CONSOLIDATED_AGGREGATED_ACTIVITY_MEMES_TABLE =
  'aggregated_activity_memes_consolidation';
export const OWNERS_BALANCES_TABLE = 'owners_balances';
export const OWNERS_BALANCES_MEMES_TABLE = 'owners_balances_memes';
export const CONSOLIDATED_OWNERS_BALANCES_TABLE =
  'owners_balances_consolidation';
export const CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE =
  'owners_balances_memes_consolidation';
export const SUBSCRIPTIONS_TOP_UP_TABLE = 'subscriptions_top_up';
export const SUBSCRIPTIONS_TOP_UP_LATEST_BLOCK_TABLE =
  'subscriptions_top_up_latest_block';
export const SUBSCRIPTIONS_BALANCES_TABLE = 'subscriptions_balances';
export const SUBSCRIPTIONS_MODE_TABLE = 'subscriptions_mode';
export const SUBSCRIPTIONS_NFTS_TABLE = 'subscriptions_nfts';
export const SUBSCRIPTIONS_NFTS_FINAL_TABLE = 'subscriptions_nfts_final';
export const SUBSCRIPTIONS_NFTS_FINAL_UPLOAD_TABLE =
  'subscriptions_nfts_final_upload';
export const SUBSCRIPTIONS_LOGS_TABLE = 'subscriptions_logs';
export const SUBSCRIPTIONS_REDEEMED_TABLE = 'subscriptions_redeemed';
export const SUBSCRIPTION_DEFERRED_WRITES_TABLE =
  'subscription_deferred_writes';
export const SUBSCRIPTION_REKEY_FALLBACK_STATE_TABLE =
  'subscription_rekey_fallback_state';
/** The identity-keyed subscription tables (src/subscriptions-identity). */
export const SUBSCRIPTIONS_ID_TOP_UP_TABLE = 'subscriptions_id_top_up';
export const SUBSCRIPTIONS_ID_BALANCES_TABLE = 'subscriptions_id_balances';
export const SUBSCRIPTIONS_ID_MODE_TABLE = 'subscriptions_id_mode';
export const SUBSCRIPTIONS_ID_NFTS_TABLE = 'subscriptions_id_nfts';
export const SUBSCRIPTIONS_ID_NFTS_FINAL_TABLE = 'subscriptions_id_nfts_final';
export const SUBSCRIPTIONS_ID_NFTS_FINAL_UPLOAD_TABLE =
  'subscriptions_id_nfts_final_upload';
export const SUBSCRIPTIONS_ID_LOGS_TABLE = 'subscriptions_id_logs';
export const SUBSCRIPTIONS_ID_REDEEMED_TABLE = 'subscriptions_id_redeemed';
export const SUBSCRIPTIONS_ID_KEY_MAP_TABLE = 'subscriptions_id_key_map';
export const SUBSCRIPTIONS_ID_STATE_TABLE = 'subscriptions_id_state';
export const SUBSCRIPTIONS_ID_CURSORS_TABLE = 'subscriptions_id_cursors';
export const SUBSCRIPTIONS_ID_REPORTS_TABLE = 'subscriptions_id_reports';
export const SUBSCRIPTION_COVERAGE_ALERT_STATES_TABLE =
  'subscription_coverage_alert_states';
export const SUBSCRIPTION_COVERAGE_REFRESH_REQUESTS_TABLE =
  'subscription_coverage_refresh_requests';
export const XTDH_GRANTS_TABLE = 'xtdh_grants';
export const XTDH_GRANT_TOKENS_TABLE = 'xtdh_grant_tokens';
export const DELETED_DROPS_TABLE = 'deleted_drops';
export const DROPS_TABLE = 'drops';
export const DROPS_PARTS_TABLE = 'drops_parts';
export const ATTACHMENTS_TABLE = 'attachments';
export const DROP_ATTACHMENTS_TABLE = 'drop_attachments';
export const PROFILE_PROXIES_TABLE = 'profile_proxies';
export const PROFILE_PROXY_ACTIONS_TABLE = 'profile_proxy_actions';
export const PROFILE_PROXY_RATING_CREDIT_BALANCES_TABLE =
  'profile_proxy_rating_credit_balances';
export const PROFILE_CMS_PACKAGES_TABLE = 'profile_cms_packages';
export const PROFILE_CMS_UPLOADS_TABLE = 'profile_cms_uploads';
export const PROFILE_CMS_POINTER_EVENTS_TABLE = 'profile_cms_pointer_events';
export const PROFILE_CMS_PUBLISH_SIGNATURES_TABLE =
  'profile_cms_publish_signatures';
export const PROFILE_CMS_CHAIN_HEADS_TABLE = 'profile_cms_chain_heads';
export const PROFILE_CMS_CHAIN_PARKED_TABLE = 'profile_cms_chain_parked';
export const IDENTITY_CONTENT_PINS_TABLE = 'identity_content_pins';
export const IDENTITY_CONTENT_WATCH_STATE_TABLE =
  'identity_content_watch_state';
export const IDENTITY_CONTENT_UPLOADS_TABLE = 'identity_content_uploads';
export const IDENTITY_CONTENT_BLOCKS_TABLE = 'identity_content_blocks';
export const WAVES_TABLE = 'waves';
export const WAVES_METADATA_TABLE = 'waves_metadatas';
export const OFFICIAL_WAVES_TABLE = 'official_waves';
// The 6529 chain's waves, groups and decisions, as 6529.io indexes them
// (src/waves-chain-index).
export const WAVES_CHAIN_INDEX_STATE_TABLE = 'waves_chain_index_state';
export const CHAIN_WAVES_TABLE = 'chain_waves';
export const CHAIN_GROUPS_TABLE = 'chain_groups';
export const CHAIN_WAVE_ROLES_TABLE = 'chain_wave_roles';
export const CHAIN_DECISIONS_TABLE = 'chain_decisions';
export const CHAIN_ENTRIES_TABLE = 'chain_entries';
export const CHAIN_VOTES_TABLE = 'chain_votes';
export const CHAIN_RESULTS_TABLE = 'chain_results';
export const CHAIN_POLLS_TABLE = 'chain_polls';
export const CHAIN_WAVE_REP_TABLE = 'chain_wave_rep';
export const CHAIN_DECISION_LEADERBOARDS_TABLE = 'chain_decision_leaderboards';
export const CHAIN_LEADERBOARD_ROWS_TABLE = 'chain_leaderboard_rows';
export const CHAIN_EVENTS_TABLE = 'chain_events';
export const CHAIN_CLAIM_BUILDS_TABLE = 'chain_claim_builds';
// 6529.io's copy of the chain's waves and decisions in its own tables
// (src/waves-chain-mirror).
export const WAVES_CHAIN_MIRROR_STATE_TABLE = 'waves_chain_mirror_state';
export const CHAIN_DOCS_TABLE = 'chain_docs';
export const CHAIN_ENTRY_HOLDS_TABLE = 'chain_entry_holds';
export const WAVES_CHAIN_MIRROR_EVENTS_TABLE = 'waves_chain_mirror_events';
export const WAVES_CHAIN_MIRROR_GROUPS_TABLE = 'waves_chain_mirror_groups';
export const WAVES_CHAIN_MIRROR_WAVES_TABLE = 'waves_chain_mirror_waves';
export const WAVES_CHAIN_MIRROR_DECISIONS_TABLE =
  'waves_chain_mirror_decisions';
export const WAVE_OUTCOMES_TABLE = 'wave_outcomes';
export const WAVE_OUTCOME_DISTRIBUTION_ITEMS_TABLE =
  'wave_outcome_distribution_items';
export const WAVE_VOTING_CREDIT_NFTS_TABLE = 'wave_voting_credit_nfts';
export const WAVE_VOTING_CREDIT_NFTS_ARCHIVE_TABLE =
  'wave_voting_credit_nfts_archive';
export const WAVES_DECISION_PAUSES_TABLE = 'waves_decision_pauses';
export const WAVES_ARCHIVE_TABLE = 'waves_archive';
export const WAVES_DECISIONS_TABLE = 'wave_decisions';
export const WAVES_DECISION_WINNER_DROPS_TABLE = 'wave_decision_winner_drops';
/** Last SETTLEMENT_REQUEST sent per chain decision (src/waves-settlement). */
export const WAVES_SETTLEMENT_SENDS_TABLE = 'waves_settlement_sends';
export const MEME_CARD_DROP_MAPPINGS_TABLE = 'meme_card_drop_mappings';
export const MINTING_CLAIMS_TABLE = 'minting_claims';
export const MINTING_CLAIM_ACTIONS_TABLE = 'minting_claim_actions';
export const MINT_LOG_HEAD_TABLE = 'mint_log_head';
export const MINT_LOG_CARD_HEADS_TABLE = 'mint_log_card_heads';
export const WAVE_METRICS_TABLE = 'wave_metrics';
export const WAVE_SCORE_REFRESH_REQUESTS_TABLE = 'wave_score_refresh_requests';
export const WAVE_DROP_METRICS_REFRESH_REQUESTS_TABLE =
  'wave_drop_metrics_refresh_requests';
export const WAVE_DROPPER_METRICS_TABLE = 'wave_dropper_metrics';
export const WAVE_CHAT_DROP_COOLDOWNS_TABLE = 'wave_chat_drop_cooldowns';
export const WAVE_READER_METRICS_TABLE = 'wave_reader_metrics';
export const WAVE_CURATIONS_TABLE = 'wave_curation_groups';
export const METRIC_ROLLUP_HOUR_TABLE = 'metric_rollup_hour';
export const MINT_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE =
  'mint_announcements_done_meme_tokens';
export const MINT_END_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE =
  'mint_end_announcements_done_meme_tokens';
export const PUBLIC_PHASE_ENDING_SOON_ANNOUNCEMENTS_DONE_MEME_TOKENS_TABLE =
  'public_phase_ending_soon_announcements_done_meme_tokens';
export const MEMES_MINT_STATS_TABLE = 'memes_mint_stats';
export const S3_UPLOADER_OUTBOX_TABLE = 's3_uploader_outbox';
export const DROPS_MENTIONS_TABLE = 'drops_mentions';
export const DROP_MENTIONED_WAVES_TABLE = 'drop_mentioned_waves';
export const DROP_REFERENCED_NFTS_TABLE = 'drops_referenced_nfts';
export const DROP_METADATA_TABLE = 'drops_metadatas';
export const DROP_MEDIA_TABLE = 'drop_medias';
export const DROP_MEDIA_UPLOADS_TABLE = 'drop_media_uploads';
export const MEDIA_UPLOAD_BUDGET_ENTRIES_TABLE = 'media_upload_budget_entries';
export const DROP_BOOSTS_TABLE = 'drop_boosts';
export const DROP_CURATIONS_TABLE = 'drop_curations';
export const DROP_BOOKMARKS_TABLE = 'drop_bookmarks';
export const DROP_QUICKVOTE_SKIPS_TABLE = 'drop_quickvote_skips';
export const DROP_NFT_LINKS_TABLE = 'drop_nft_links';
export const DROP_MENTIONED_GROUPS_TABLE = 'drop_mentioned_groups';
export const DROP_POLLS_TABLE = 'drop_polls';
export const DROP_POLL_OPTIONS_TABLE = 'drop_poll_options';
export const DROP_POLL_VOTES_TABLE = 'drop_poll_votes';
export const DROP_WRITE_OUTBOX_TABLE = 'drop_write_outbox';
export const DROP_CLIENT_IDS_TABLE = 'drop_client_ids';
export const PINNED_WAVES_TABLE = 'pinned_waves';
export const PROFILE_WAVES_TABLE = 'profile_waves';
export const COOKIES_CONSENT_TABLE = 'cookies_consent';
export const PROFILE_GROUP_CHANGES = 'profile_group_changes';
export const EULA_CONSENT_TABLE = 'eula_consent';
export const CMS_SITES_TABLE = 'cms_sites';
export const CMS_PUBLISHED_PACKAGES_TABLE = 'cms_published_packages';
export const ETH_PRICE_TABLE = 'eth_price';
export const PUSH_NOTIFICATION_DEVICES_TABLE = 'push_notification_devices';
export const PUSH_NOTIFICATION_SETTINGS_TABLE = 'push_notification_settings';
export const IDENTITY_SUBSCRIPTIONS_TABLE = 'identity_subscriptions';
export const IDENTITY_MUTES_TABLE = 'identity_mutes';
export const CONTENT_MODERATION_PROFILE_BLOCKS_TABLE =
  'content_moderation_profile_blocks';
export const CONTENT_MODERATION_HIDDEN_DROPS_TABLE =
  'content_moderation_hidden_drops';
export const CONTENT_MODERATION_REPORTS_TABLE = 'content_moderation_reports';
export const CONTENT_MODERATION_DROP_STATES_TABLE =
  'content_moderation_drop_states';
export const CONTENT_MODERATION_ROLES_TABLE = 'content_moderation_roles';
export const CONTENT_MODERATION_AUDIT_LOG_TABLE =
  'content_moderation_audit_log';
export const CONTENT_MODERATION_PROFILE_STATES_TABLE =
  'content_moderation_profile_states';
export const CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE =
  'content_moderation_pre_publication_checks';
export const IDENTITY_NOTIFICATIONS_TABLE = 'identity_notifications';
export const PROFILE_PREFERENCES_TABLE = 'profile_preferences';
export const WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE =
  'wave_group_notification_subscriptions';
export const MENTION_ALIASES_TABLE = 'mention_aliases';
export const MENTION_ALIAS_MEMBERS_TABLE = 'mention_alias_members';
export const COMPETITIONS_TABLE = 'competitions';
export const COMPETITION_CONFIG_VERSIONS_TABLE = 'competition_config_versions';
export const COMPETITION_ENTRIES_TABLE = 'competition_entries';
export const COMPETITION_CAPABILITIES_TABLE = 'competition_capabilities';
export const COMPETITION_LIFECYCLE_EVENTS_TABLE =
  'competition_lifecycle_events';
export const COMPETITION_VOTES_TABLE = 'competition_votes';
export const COMPETITION_LEADERBOARD_ENTRIES_TABLE =
  'competition_leaderboard_entries';
export const COMPETITION_DECISIONS_TABLE = 'competition_decisions';
export const COMPETITION_DECISION_WINNERS_TABLE =
  'competition_decision_winners';
export const COMPETITION_OUTCOMES_TABLE = 'competition_outcomes';
export const COMPETITION_OUTCOME_DISTRIBUTION_ITEMS_TABLE =
  'competition_outcome_distribution_items';
export const COMPETITION_PAUSES_TABLE = 'competition_pauses';
export const COMPETITION_PARITY_OBSERVATIONS_TABLE =
  'competition_parity_observations';
export const ACTIVITY_EVENTS_TABLE = 'activity_events';
export const XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX = 'xtdh_token_grant_stats_';
export const XTDH_TOKEN_STATS_TABLE_PREFIX = 'xtdh_token_stats_';
export const XTDH_STATS_META_TABLE = 'xtdh_stats_meta';
export const WS_CONNECTIONS_TABLE = 'ws_connections';
export const WS_NOTIFICATION_SUBSCRIPTIONS_TABLE =
  'ws_notification_subscriptions';
export const RELEASE_NOTE_STREAM_STATES_TABLE = 'release_note_stream_states';
export const RELEASE_NOTE_PUBLICATIONS_TABLE = 'release_note_publications';
export const RELEASE_NOTE_RECOVERY_JOBS_TABLE = 'release_note_recovery_jobs';
export const RELEASE_DIGEST_ENTRIES_TABLE = 'release_digest_entries';
export const RELEASE_DIGESTS_TABLE = 'release_digests';
export const MARKET_DEPTH_PUBLICATION_LOCKS_TABLE =
  'market_depth_publication_locks';
export const MARKET_DEPTH_SNAPSHOTS_TABLE = 'market_depth_snapshots';
export const MARKET_DEPTH_COLLECTION_STATE_TABLE =
  'market_depth_collection_state';
export const MARKET_DEPTH_CURRENT_ORDERS_TABLE = 'market_depth_current_orders';
export const MARKET_DEPTH_EVENTS_TABLE = 'market_depth_events';
export const MARKET_DEPTH_CURSORS_TABLE = 'market_depth_cursors';
export const MARKET_DEPTH_RECONCILIATION_QUEUE_TABLE =
  'market_depth_reconciliation_queue';
export const PROFILE_CMS_AGENT_GRANTS_TABLE = 'profile_cms_agent_grants';
export const PROFILE_CMS_AGENT_PROPOSALS_TABLE = 'profile_cms_agent_proposals';
export const PROFILE_CMS_AGENT_EVENTS_TABLE = 'profile_cms_agent_events';

export const CONTENT_MODERATION_ITEMS_TABLE = 'content_moderation_items';
export const CONTENT_MODERATION_EVALUATIONS_TABLE =
  'content_moderation_evaluations';

export const PUSH_NOTIFICATION_DEVICE_INSTALLATIONS_TABLE =
  'push_notification_device_installations';
export const PUSH_NOTIFICATION_DEVICE_LOGOUT_FENCES_TABLE =
  'push_notification_device_logout_fences';

export const PUSH_NOTIFICATION_CANCELLATIONS_TABLE =
  'push_notification_cancellations';

export const WEBSOCKET_OUTBOX_TABLE = 'websocket_outbox';

export const COMPETITION_VOTE_HISTORY_TABLE = 'competition_vote_history';
export const COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE =
  'competition_vote_activity_migration';
export const COMPETITION_SCORE_HISTORY_TABLE = 'competition_score_history';
export const COMPETITION_ENTRY_RUNTIME_TABLE = 'competition_entry_runtime';
export const COMPETITION_WINNER_VOTES_TABLE = 'competition_winner_votes';
export const COMPETITION_OUTCOME_AWARDS_TABLE = 'competition_outcome_awards';
export const COMPETITION_OUTBOX_TABLE = 'competition_outbox';
export const COMPETITION_EVENT_EFFECTS_TABLE = 'competition_event_effects';
export const COMPETITION_CLAIMS_TABLE = 'competition_claims';
export const COMPETITION_WORKER_CURSORS_TABLE = 'competition_worker_cursors';

export const COMPETITION_COMMANDS_TABLE = 'competition_commands';
export const COMPETITION_SIGNATURE_NONCES_TABLE =
  'competition_signature_nonces';
export const COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE =
  'competition_entry_content_versions';

export const COMPETITION_CAPABILITY_AUDITS_TABLE =
  'competition_capability_audits';
export const PUSH_NOTIFICATION_OUTBOX_TABLE =
  'push_notification_outbox_entries';
export const COMPETITION_MIGRATIONS_TABLE = 'competition_migrations';
export const COMPETITION_MIGRATION_CHANGES_TABLE =
  'competition_migration_changes';
export const COMPETITION_MIGRATION_AUDIT_TABLE = 'competition_migration_audits';
export const COMPETITION_MIGRATION_ENVIRONMENTS_TABLE =
  'competition_migration_environments';
export const COMPETITION_LEGACY_MIRROR_PERMITS_TABLE =
  'competition_legacy_mirror_permits';
export const COMPETITION_LEGACY_EXECUTION_EFFECTS_TABLE =
  'competition_legacy_execution_effects';

export const SUBSCRIPTION_CACHE_INVALIDATIONS_TABLE =
  'subscription_cache_invalidations';

export const DROP_FORGE_LAUNCHES_TABLE = 'drop_forge_launches';
export const DROP_FORGE_SIGNERS_TABLE = 'drop_forge_signers';
export const DROP_FORGE_PREPARATIONS_TABLE = 'drop_forge_preparations';
export const DROP_FORGE_JOBS_TABLE = 'drop_forge_jobs';
export const DROP_FORGE_EVIDENCE_TABLE = 'drop_forge_evidence';
export const DROP_FORGE_SETTINGS_TABLE = 'drop_forge_settings';
export const DROP_FORGE_FUNDING_TABLE = 'drop_forge_funding';
export const DROP_FORGE_READINESS_TABLE = 'drop_forge_readiness_checks';
export const TRANSACTION_SCAN_CHECKPOINTS_TABLE =
  'transaction_scan_checkpoints';

// End-to-end encrypted DMs and groups (D109). The server stores ciphertext
// and delivery metadata only; see docs/e2ee-messaging.md.
export const E2EE_DEVICES_TABLE = 'e2ee_devices';
export const E2EE_KEY_PACKAGES_TABLE = 'e2ee_key_packages';
export const E2EE_GROUPS_TABLE = 'e2ee_groups';
export const E2EE_GROUP_EPOCHS_TABLE = 'e2ee_group_epochs';
export const E2EE_GROUP_ROSTER_TABLE = 'e2ee_group_roster';
export const E2EE_LOG_TABLE = 'e2ee_log';
export const E2EE_WELCOMES_TABLE = 'e2ee_welcomes';
export const E2EE_WELCOME_DELIVERIES_TABLE = 'e2ee_welcome_deliveries';
export const E2EE_BLOBS_TABLE = 'e2ee_blobs';
export const E2EE_BLOB_CHUNKS_TABLE = 'e2ee_blob_chunks';
export const E2EE_REPORTS_TABLE = 'e2ee_reports';
export const E2EE_PUSH_THROTTLE_TABLE = 'e2ee_push_throttle';
export const E2EE_RATE_COUNTERS_TABLE = 'e2ee_rate_counters';
// Encrypted message-history backups: generation and chunk metadata, plus the
// MySQL implementation of the E2EE ciphertext object store.
export const E2EE_BACKUPS_TABLE = 'e2ee_backups';
export const E2EE_BACKUP_CHUNKS_TABLE = 'e2ee_backup_chunks';
export const E2EE_CIPHERTEXT_OBJECTS_TABLE = 'e2ee_ciphertext_objects';
// Post-quantum device approval (D258(b)): wallet-signed enrolments and the
// SLH-DSA key grants that approve devices under them.
export const E2EE_PQ_ENROLMENTS_TABLE = 'e2ee_pq_enrolments';
export const E2EE_PQ_GRANTS_TABLE = 'e2ee_pq_grants';
export const E2EE_PQ_REQUESTS_TABLE = 'e2ee_pq_requests';
export const E2EE_PQ_IDENTITY_REVISIONS_TABLE = 'e2ee_pq_identity_revisions';

export const MEME_COLLABORATIONS_TABLE = 'meme_collaborations';
export const MEME_COLLABORATION_INVITATIONS_TABLE =
  'meme_collaboration_invitations';

export const TRANSFER_RECONCILIATIONS_TABLE = 'transfer_reconciliations';

export const VOTING_CREDIT_RELEASES_TABLE = 'voting_credit_releases';
export const VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE =
  'voting_credit_release_recipients';

export const ARTIST_ARTWORK_ALERTS_TABLE = 'artist_artwork_alerts';

// Who read or changed reported encrypted messages (trust and safety audit,
// D109). Kept apart from the E2EE block above.
export const E2EE_REPORT_ACCESS_LOG_TABLE = 'e2ee_report_access_log';

// First-party telemetry (C52): daily counters only, no raw events, no IPs.
export const ANALYTICS_DAILY_TABLE = 'analytics_daily';
export const VITALS_DAILY_TABLE = 'vitals_daily';
export const HEALTH_DAILY_TABLE = 'health_daily';
export const UNIQUES_DAILY_TABLE = 'uniques_daily';
export const TELEMETRY_DIAGNOSTICS_TABLE = 'telemetry_diagnostics';

/** Content-addressed viewer group sets (see waves/viewer-group-sets.ts). */
export const VIEWER_GROUP_SETS_TABLE = 'viewer_group_sets';
export const VIEWER_GROUP_SET_MEMBERS_TABLE = 'viewer_group_set_members';
/** Consolidated-TDH to identities sync progress (see identity-tdh-sync.ts). */
export const IDENTITY_TDH_SYNC_STATE_TABLE = 'identity_tdh_sync_state';
/** What each consolidated-TDH write changed, for the scoped metrics sync. */
export const IDENTITY_TDH_SYNC_SCOPE_TABLE = 'identity_tdh_sync_scope';

export const COMPETITION_SCORE_RESETS_TABLE = 'competition_score_resets';
export const COMPETITION_SCORE_RESET_STATE_TABLE =
  'competition_score_reset_state';

export const UNVERIFIED_MINT_PRICING_ALERTS_TABLE =
  'unverified_mint_pricing_alerts';

/**
 * One row per wallet per 6529 Network roster day, until the job recorded
 * accounts (validator_account_days); no longer written, read only for the
 * renewals of the first run after the switch.
 */
export const VALIDATOR_WALLET_DAYS_TABLE = 'validator_wallet_days';
/**
 * One row per wallet ever on a 6529 Network roster, until the job recorded
 * accounts (validator_accounts); no longer written, copied into
 * validator_accounts at the switch.
 */
export const VALIDATOR_WALLETS_TABLE = 'validator_wallets';
/** One row per account per 6529 Network roster day (see src/validators). */
export const VALIDATOR_ACCOUNT_DAYS_TABLE = 'validator_account_days';
/** One row per account ever on a 6529 Network roster: first and last day. */
export const VALIDATOR_ACCOUNTS_TABLE = 'validator_accounts';
/** One row per 6529 Network roster day the validator roster job recorded. */
export const VALIDATOR_ROSTER_DAYS_TABLE = 'validator_roster_days';

export const DROP_FORGE_AIRDROPS_TABLE = 'drop_forge_airdrops';
