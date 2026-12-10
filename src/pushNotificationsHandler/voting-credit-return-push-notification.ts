import type { VotingCreditsReturnedNotificationData } from '@/notifications/user-notification.types';

/** How each reason reads after the submission title, ending in "Y". */
function describeReturn(data: VotingCreditsReturnedNotificationData): string {
  const competition = `“${data.competition_title}”`;
  switch (data.reason) {
    case 'WIN':
      return `won ${competition}`;
    case 'AUTHOR_DELETED':
      return `was deleted by its author from ${competition}`;
    case 'AUTHOR_EDITED':
      return `in ${competition} was edited by its author, so your vote was reset`;
    default:
      // An unknown reason (a newer build's) still reads as a returned credit.
      return `had a vote change in ${competition}`;
  }
}

export function buildVotingCreditReturnPushNotification(
  data: VotingCreditsReturnedNotificationData
) {
  const amount = new Intl.NumberFormat('en-US').format(data.amount);
  const credits =
    data.amount === 1 ? 'voting credit was' : 'voting credits were';
  // Only a win or an edit keeps the entry to link to; a deletion, or a
  // reason this build doesn't know, links the decision.
  const keepsEntry = data.reason === 'WIN' || data.reason === 'AUTHOR_EDITED';
  return {
    title: 'Voting credits returned',
    body: `Submission “${data.submission_title}” ${describeReturn(data)}. ${amount} ${credits} returned to you.`,
    data: {
      redirect: 'waves',
      wave_id: data.wave_id,
      competition_id: data.competition_id,
      ...(keepsEntry ? { competition_entry_id: data.entry_id } : {})
    },
    imageUrl: null
  };
}
