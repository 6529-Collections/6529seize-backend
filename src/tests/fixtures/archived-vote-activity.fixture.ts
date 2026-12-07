interface HistoricalVoteLog {
  id: string;
  profile_id: string;
  target_id?: string | null;
  proxy_id?: string | null;
  competition_id?: string | null;
  additional_data_1?: string | null;
  additional_data_2?: string | null;
  created_at: Date | string | null;
  contents: Record<string, unknown> | string;
}

export function archivedVoteActivity(log: HistoricalVoteLog) {
  const competitionId = log.competition_id ?? null;
  const contents =
    typeof log.contents === 'string'
      ? log.contents
      : JSON.stringify(log.contents);
  return {
    competition_id: competitionId,
    voter_profile_id: log.profile_id,
    drop_id: log.target_id ?? null,
    submitter_id: log.additional_data_1 ?? null,
    activity_only: true,
    legacy_activity_id: log.id,
    legacy_activity: JSON.stringify({
      contents,
      competition_id: competitionId
    }),
    activity_wave_id: log.additional_data_2 ?? null,
    activity_created_at: log.created_at,
    activity_profile_id: log.profile_id,
    activity_target_id: log.target_id ?? null,
    activity_proxy_id: log.proxy_id ?? null,
    activity_author_id: log.additional_data_1 ?? null
  };
}
