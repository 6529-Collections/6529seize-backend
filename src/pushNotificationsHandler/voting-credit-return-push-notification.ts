import type { VotingCreditsReturnedNotificationData } from '@/notifications/user-notification.types';

export function buildVotingCreditReturnPushNotification(
  data: VotingCreditsReturnedNotificationData
) {
  const amount = new Intl.NumberFormat('en-US').format(data.amount);
  const actions: Record<
    VotingCreditsReturnedNotificationData['reason'],
    string
  > = {
    WIN: 'won',
    AUTHOR_DELETED: 'was deleted by its author from',
    AUTHOR_EDITED: 'was edited by its author, resetting its votes, in'
  };
  // An unknown reason (a newer build's) still reads as a returned credit.
  const action = actions[data.reason] ?? 'had a vote change in';
  const credits =
    data.amount === 1 ? 'voting credit was' : 'voting credits were';
  return {
    title: 'Voting credits returned',
    body: `Submission “${data.submission_title}” ${action} “${data.competition_title}”. ${amount} ${credits} returned to you.`,
    data: {
      redirect: 'waves',
      wave_id: data.wave_id,
      competition_id: data.competition_id,
      // The entry still exists after a win or an edit.
      ...(data.reason === 'AUTHOR_DELETED'
        ? {}
        : { competition_entry_id: data.entry_id })
    },
    imageUrl: null
  };
}
