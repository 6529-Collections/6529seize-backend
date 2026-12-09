import type { VotingCreditsReturnedNotificationData } from '@/notifications/user-notification.types';

/** An edit reset the voter's votes on the entry, which stays to vote on. */
function editedNotification(data: VotingCreditsReturnedNotificationData) {
  const amount = new Intl.NumberFormat('en-US').format(data.amount);
  const votes =
    data.amount === 1
      ? `your ${amount} vote on it was reset. You can use it again.`
      : `your ${amount} votes on it were reset. You can use them again.`;
  return {
    title: 'Voting credits returned',
    body: `Submission “${data.submission_title}” in “${data.competition_title}” was edited, so ${votes}`,
    data: {
      redirect: 'waves',
      wave_id: data.wave_id,
      competition_id: data.competition_id,
      competition_entry_id: data.entry_id
    },
    imageUrl: null
  };
}

export function buildVotingCreditReturnPushNotification(
  data: VotingCreditsReturnedNotificationData
) {
  if (data.reason === 'AUTHOR_EDITED') return editedNotification(data);
  const amount = new Intl.NumberFormat('en-US').format(data.amount);
  const action =
    data.reason === 'WIN' ? 'won' : 'was deleted by its author from';
  const credits =
    data.amount === 1 ? 'voting credit was' : 'voting credits were';
  return {
    title: 'Voting credits returned',
    body: `Submission “${data.submission_title}” ${action} “${data.competition_title}”. ${amount} ${credits} returned to you.`,
    data: {
      redirect: 'waves',
      wave_id: data.wave_id,
      competition_id: data.competition_id,
      ...(data.reason === 'WIN' ? { competition_entry_id: data.entry_id } : {})
    },
    imageUrl: null
  };
}
