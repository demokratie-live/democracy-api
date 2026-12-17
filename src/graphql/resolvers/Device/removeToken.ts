import { Resolvers } from '../../../generated/graphql';
import { logger } from '../../../services/logger';
import { clearPushTokens } from './pushTokens';

/**
 * Deletes the push tokens of this installation and everything queued for them. The app calls it when
 * the user switches push off or the system permission is gone. The switches stay as they are, so
 * push comes back as it was when the user grants permission again.
 */
export const removeToken: Resolvers['Mutation']['removeToken'] = async (
  parent,
  args,
  { device, PushNotificationModel },
) => {
  logger.graphql('Device.mutation.removeToken', {}, {});
  await clearPushTokens(device, PushNotificationModel);
  return { succeeded: true };
};
