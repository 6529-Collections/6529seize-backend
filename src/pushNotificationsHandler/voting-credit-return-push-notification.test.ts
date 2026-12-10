import { buildVotingCreditReturnPushNotification } from './voting-credit-return-push-notification';
import { isNotificationEnabledForDevice } from './identity-push-notification-settings';
import { IdentityNotificationCause } from '@/entities/IIdentityNotification';
import { DEFAULT_PUSH_NOTIFICATION_SETTINGS } from '@/entities/IPushNotificationSettings';
import type { VotingCreditsReturnedNotificationData } from '@/notifications/user-notification.types';

const data: VotingCreditsReturnedNotificationData = {
  event_id: 'release',
  reason: 'WIN',
  wave_id: 'wave',
  competition_id: 'competition',
  competition_title: 'The Memes - Main Stage',
  entry_id: 'entry',
  drop_id: 'drop',
  submission_title: 'Freedom To Transcend',
  credit_type: 'TDH',
  amount: 500,
  released_at: 1000
};

it('renders the released allocation and links directly to a winning entry', () => {
  expect(buildVotingCreditReturnPushNotification(data)).toMatchObject({
    body: 'Submission “Freedom To Transcend” won “The Memes - Main Stage”. 500 voting credits were returned to you.',
    data: { competition_entry_id: 'entry', competition_id: 'competition' }
  });
});
it('links author deletion to the competition without the missing entry and handles singular credits', () => {
  const message = buildVotingCreditReturnPushNotification({
    ...data,
    reason: 'AUTHOR_DELETED',
    amount: 1
  });
  expect(message.body).toContain('1 voting credit was returned to you.');
  expect(message.data).not.toHaveProperty('competition_entry_id');
});
it("tells voters an author's edit reset their vote and links to the edited entry", () => {
  const message = buildVotingCreditReturnPushNotification({
    ...data,
    reason: 'AUTHOR_EDITED'
  });
  expect(message.body).toBe(
    'Submission “Freedom To Transcend” in “The Memes - Main Stage” was edited by its author, so your vote was reset. 500 voting credits were returned to you.'
  );
  expect(message.data).toMatchObject({ competition_entry_id: 'entry' });
});
it('still reads as a returned credit for a reason this build does not know', () => {
  const message = buildVotingCreditReturnPushNotification({
    ...data,
    reason: 'A_FUTURE_REASON' as never
  });
  expect(message.body).not.toContain('undefined');
  expect(message.body).toContain('500 voting credits were returned to you.');
  // It might not keep the entry, so it links the decision.
  expect(message.data).not.toHaveProperty('competition_entry_id');
});
it('respects vote settings and requires native-competition support on the device', () => {
  expect(
    isNotificationEnabledForDevice(
      IdentityNotificationCause.VOTING_CREDITS_RETURNED,
      DEFAULT_PUSH_NOTIFICATION_SETTINGS,
      true
    )
  ).toBe(true);
  expect(
    isNotificationEnabledForDevice(
      IdentityNotificationCause.VOTING_CREDITS_RETURNED,
      { ...DEFAULT_PUSH_NOTIFICATION_SETTINGS, drop_voted: false },
      true
    )
  ).toBe(false);
  expect(
    isNotificationEnabledForDevice(
      IdentityNotificationCause.VOTING_CREDITS_RETURNED,
      DEFAULT_PUSH_NOTIFICATION_SETTINGS,
      false
    )
  ).toBe(false);
});
it('gives each voter of an edited entry their own number of credits back and links the entry', () => {
  const many = buildVotingCreditReturnPushNotification({
    ...data,
    reason: 'AUTHOR_EDITED',
    amount: 100
  });
  expect(many.body).toBe(
    'Submission “Freedom To Transcend” in “The Memes - Main Stage” was edited by its author, so your vote was reset. 100 voting credits were returned to you.'
  );
  expect(many.data).toMatchObject({
    competition_entry_id: 'entry',
    competition_id: 'competition'
  });
  const one = buildVotingCreditReturnPushNotification({
    ...data,
    reason: 'AUTHOR_EDITED',
    amount: 1
  });
  expect(one.body).toBe(
    'Submission “Freedom To Transcend” in “The Memes - Main Stage” was edited by its author, so your vote was reset. 1 voting credit was returned to you.'
  );
});
